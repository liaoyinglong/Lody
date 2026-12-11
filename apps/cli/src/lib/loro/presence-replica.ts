import { EphemeralStore, type Value } from 'loro-crdt';
import {
  LODY_PRESENCE_TTL_MS,
  MinimalLodyPresenceStateSchema,
  encodeSessionPresenceOutputAgeSec,
  getLodyMachinePresenceKey,
  getLodySessionKeepalivePresenceKey,
  getLodySessionPresenceKey,
  parseLodyPresenceStates,
  type LodyMachinePresenceResources,
  type LodyPresenceInstanceId,
  type LodyPresenceState,
  type LodyPresenceStateMap,
  type LodySessionKeepalivePresenceState,
  type LodySessionPresenceState,
  type MachineId,
  type SessionId,
  type SessionStatus,
} from '@lody/shared';

/** Synchronous CRDT state. Only the workspace owner destroys these stores. */
export class PresenceReplica {
  readonly store = new EphemeralStore(LODY_PRESENCE_TTL_MS);
  private readonly local = new EphemeralStore(LODY_PRESENCE_TTL_MS);
  private readonly listeners = new Set<() => void>();
  private readonly sessions = new Map<SessionId, { key: string; lastOutputAt?: number }>();
  private readonly keepalives = new Map<SessionId, { key: string; expiresAt: number }>();
  private machineId: MachineId | undefined;
  private machineKey: string | undefined;
  private closed = false;
  private destroyed = false;

  constructor(
    readonly instanceId: LodyPresenceInstanceId,
    private readonly options: {
      minimal?: boolean;
      machineResources?: () => LodyMachinePresenceResources | undefined;
    } = {}
  ) {}

  private write(key: string, state: LodyPresenceState): void {
    if (this.closed) return;
    const parsed = this.options.minimal
      ? MinimalLodyPresenceStateSchema.safeParse(state)
      : undefined;
    if (parsed && !parsed.success) return;
    const published = parsed?.data ?? state;
    this.store.set(key, published as unknown as Value);
    this.local.set(key, published as unknown as Value);
    for (const listener of this.listeners) listener();
  }
  private remove(key: string): void {
    this.store.delete(key);
    this.local.delete(key);
    for (const listener of this.listeners) listener();
  }
  setMachineOnline(machineId: MachineId, now: number): void {
    if (this.closed) return;
    if (
      this.options.minimal &&
      !MinimalLodyPresenceStateSchema.safeParse({
        kind: 'machine',
        machineId,
        instanceId: this.instanceId,
        updatedAt: now,
      }).success
    )
      return;
    this.machineId = machineId;
    this.machineKey = getLodyMachinePresenceKey(machineId, this.instanceId);
    this.heartbeat(now);
  }
  heartbeat(now: number): boolean {
    if (this.closed || !this.machineId || !this.machineKey) return false;
    const resources = this.options.minimal ? undefined : this.options.machineResources?.();
    this.write(this.machineKey, {
      kind: 'machine',
      machineId: this.machineId,
      instanceId: this.instanceId,
      updatedAt: now,
      ...(resources ? { r: resources } : {}),
    });
    return true;
  }
  setSessionPresence(
    args: {
      sessionId: SessionId;
      machineId: MachineId | undefined;
      status: SessionStatus | undefined;
      lastOutputAt?: number;
    },
    now: number
  ): void {
    if (this.closed) return;
    if (!args.status || args.status.type === 'idle')
      return this.clearSessionPresence(args.sessionId);
    const machineId = args.machineId ?? this.machineId;
    if (!machineId) return;
    const lastOutputAt =
      typeof args.lastOutputAt === 'number' && Number.isFinite(args.lastOutputAt)
        ? args.lastOutputAt
        : undefined;
    const state: LodySessionPresenceState = {
      kind: 'session',
      sessionId: args.sessionId,
      machineId,
      instanceId: this.instanceId,
      status: args.status,
      updatedAt: now,
      ...(lastOutputAt !== undefined
        ? { o: encodeSessionPresenceOutputAgeSec(now, lastOutputAt) }
        : {}),
    };
    // Validate before retaining a key: deleting an absent Loro key still emits its bytes.
    if (this.options.minimal && !MinimalLodyPresenceStateSchema.safeParse(state).success) return;
    const key = getLodySessionPresenceKey(args.sessionId, this.instanceId);
    this.sessions.set(args.sessionId, {
      key,
      ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
    });
    this.write(key, state);
  }
  clearSessionPresence(sessionId: SessionId): void {
    if (this.closed) return;
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    this.sessions.delete(sessionId);
    this.remove(entry.key);
  }
  setSessionKeepalivePresence(
    args: {
      sessionId: SessionId;
      machineId: MachineId | undefined;
      expiresAt: number;
      lastPingAt?: number;
      pingCount?: number;
    },
    now: number
  ): void {
    if (this.closed) return;
    if (!Number.isFinite(args.expiresAt) || args.expiresAt <= now) {
      return this.clearSessionKeepalivePresence(args.sessionId);
    }
    const machineId = args.machineId ?? this.machineId;
    if (!machineId) return;
    const lastPingAt =
      typeof args.lastPingAt === 'number' && Number.isFinite(args.lastPingAt)
        ? args.lastPingAt
        : undefined;
    const pingCount =
      typeof args.pingCount === 'number' && Number.isInteger(args.pingCount) && args.pingCount >= 0
        ? args.pingCount
        : undefined;
    const state: LodySessionKeepalivePresenceState = {
      kind: 'session-keepalive',
      sessionId: args.sessionId,
      machineId,
      instanceId: this.instanceId,
      expiresAt: args.expiresAt,
      ...(lastPingAt !== undefined ? { lastPingAt } : {}),
      ...(pingCount !== undefined ? { pingCount } : {}),
      updatedAt: now,
    };
    if (this.options.minimal && !MinimalLodyPresenceStateSchema.safeParse(state).success) return;
    const key = getLodySessionKeepalivePresenceKey(args.sessionId, this.instanceId);
    this.keepalives.set(args.sessionId, { key, expiresAt: args.expiresAt });
    this.write(key, state);
  }
  clearSessionKeepalivePresence(sessionId: SessionId): void {
    if (this.closed) return;
    const entry = this.keepalives.get(sessionId);
    if (!entry) return;
    this.keepalives.delete(sessionId);
    this.remove(entry.key);
  }
  republish(now: number): void {
    this.heartbeat(now);
    for (const { key, lastOutputAt } of this.sessions.values()) {
      const state = this.local.get(key) as LodySessionPresenceState | undefined;
      if (!state) continue;
      this.write(key, {
        ...state,
        updatedAt: now,
        ...(lastOutputAt !== undefined
          ? { o: encodeSessionPresenceOutputAgeSec(now, lastOutputAt) }
          : {}),
      });
    }
    for (const [sessionId, entry] of [...this.keepalives]) {
      if (entry.expiresAt <= now) {
        this.keepalives.delete(sessionId);
        this.remove(entry.key);
        continue;
      }
      const state = this.local.get(entry.key) as LodySessionKeepalivePresenceState | undefined;
      if (!state) continue;
      this.write(entry.key, {
        ...state,
        updatedAt: now,
      });
    }
  }
  getPresenceStates(): LodyPresenceStateMap {
    return parseLodyPresenceStates(
      this.store.getAllStates() as Record<string, unknown>,
      this.options
    );
  }
  encodeLocalOriginPresence(): Uint8Array {
    return this.local.encodeAll();
  }
  subscribeLocalOriginPresence(listener: () => void): () => void {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  subscribe(listener: (states: LodyPresenceStateMap) => void): () => void {
    if (this.closed) return () => {};
    return this.store.subscribe(() => {
      listener(this.getPresenceStates());
    });
  }
  private clearOwned(): void {
    if (this.machineKey) this.remove(this.machineKey);
    this.machineKey = undefined;
    this.machineId = undefined;
    for (const [sessionId, entry] of [...this.sessions]) {
      this.remove(entry.key);
      this.sessions.delete(sessionId);
    }
    for (const [sessionId, entry] of [...this.keepalives]) {
      this.remove(entry.key);
      this.keepalives.delete(sessionId);
    }
  }
  clear(): void {
    if (this.closed) return;
    this.clearOwned();
  }
  retire(): void {
    this.closed = true;
    this.clearOwned();
  }
  destroy(): void {
    if (this.destroyed) return;
    this.closed = true;
    this.listeners.clear();
    this.store.destroy();
    this.local.destroy();
    this.destroyed = true;
  }
}

import type { SessionId } from '@lody/shared';

export const ANTIGRAVITY_KEEPALIVE_INTERVAL_MS = 150_000;
export const ANTIGRAVITY_KEEPALIVE_MAX_IDLE_MS = 30 * 60_000;

export interface AntigravityKeepaliveDeps {
  isEnabled?: () => boolean;
  isSessionEligible: (sessionId: SessionId) => boolean;
  isSessionBusy: (sessionId: SessionId) => boolean;
  sendKeepAlive: (sessionId: SessionId) => Promise<boolean>;
  cancelKeepAlive?: (sessionId: SessionId) => Promise<void> | void;
  publishPresence: (
    sessionId: SessionId,
    expiresAt: number,
    lastPingAt?: number,
    pingCount?: number
  ) => void;
  clearPresence: (sessionId: SessionId) => void;
  now?: () => number;
  intervalMs?: number;
  maxIdleMs?: number;
}

type KeepaliveEntry = {
  generation: number;
  expiresAt: number;
  lastPingAt?: number;
  pingCount: number;
  timer: ReturnType<typeof setTimeout> | null;
};

export function isAntigravityKeepaliveEnabled(
  env: Record<string, string | undefined> = process.env
): boolean {
  return env.LODY_ANTIGRAVITY_KEEPALIVE !== '0';
}

/**
 * Coordinates 2m30s idle keep-alive pings (bounded to 30m after the last user
 * turn) for live Antigravity ACP sessions so short-TTL provider prompt caches
 * stay warm without writing synthetic turns to session history.
 */
export class AntigravityKeepaliveController {
  private readonly entries = new Map<SessionId, KeepaliveEntry>();
  private readonly disabledSessions = new Set<SessionId>();
  private readonly now: () => number;
  private readonly intervalMs: number;
  private readonly maxIdleMs: number;
  private readonly isEnabled: () => boolean;
  private disposed = false;

  constructor(private readonly deps: AntigravityKeepaliveDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.intervalMs = deps.intervalMs ?? ANTIGRAVITY_KEEPALIVE_INTERVAL_MS;
    this.maxIdleMs = deps.maxIdleMs ?? ANTIGRAVITY_KEEPALIVE_MAX_IDLE_MS;
    this.isEnabled = deps.isEnabled ?? (() => isAntigravityKeepaliveEnabled());
  }

  onTurnStarted(sessionId: SessionId): void {
    const entry = this.entries.get(sessionId);
    if (!entry) return;
    entry.generation += 1;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.entries.delete(sessionId);
    this.deps.clearPresence(sessionId);
    void Promise.resolve(this.deps.cancelKeepAlive?.(sessionId)).catch(() => {});
  }

  onSessionEnabledChanged(sessionId: SessionId, enabled: boolean): void {
    if (enabled) {
      this.disabledSessions.delete(sessionId);
      this.onTurnCompleted(sessionId);
      return;
    }
    this.disabledSessions.add(sessionId);
    this.onTurnStarted(sessionId);
  }

  onTurnCompleted(sessionId: SessionId): void {
    if (this.disposed || !this.isEnabled() || this.disabledSessions.has(sessionId)) return;
    if (!this.deps.isSessionEligible(sessionId) || this.deps.isSessionBusy(sessionId)) {
      this.onSessionEnded(sessionId);
      return;
    }

    const nowMs = this.now();
    const expiresAt = nowMs + this.maxIdleMs;
    const prev = this.entries.get(sessionId);
    if (prev?.timer) {
      clearTimeout(prev.timer);
    }

    const entry: KeepaliveEntry = {
      generation: (prev?.generation ?? 0) + 1,
      expiresAt,
      pingCount: 0,
      timer: null,
    };
    this.entries.set(sessionId, entry);
    this.deps.publishPresence(sessionId, expiresAt, undefined, 0);
    this.scheduleNext(sessionId, entry, nowMs);
  }

  onSessionEnded(sessionId: SessionId): void {
    this.disabledSessions.delete(sessionId);
    const entry = this.entries.get(sessionId);
    if (entry) {
      entry.generation += 1;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      this.entries.delete(sessionId);
    }
    this.deps.clearPresence(sessionId);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const [sessionId, entry] of [...this.entries]) {
      entry.generation += 1;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      this.entries.delete(sessionId);
      this.deps.clearPresence(sessionId);
    }
  }

  private scheduleNext(sessionId: SessionId, entry: KeepaliveEntry, nowMs: number): void {
    if (this.disposed) return;
    const remainingMs = entry.expiresAt - nowMs;
    if (remainingMs <= 0) {
      this.onSessionEnded(sessionId);
      return;
    }

    const delayMs = Math.min(this.intervalMs, remainingMs);
    const generation = entry.generation;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.handleTick(sessionId, generation);
    }, delayMs);
    entry.timer.unref?.();
  }

  private async handleTick(sessionId: SessionId, generation: number): Promise<void> {
    if (this.disposed) return;
    const entry = this.entries.get(sessionId);
    if (!entry || entry.generation !== generation) return;

    const nowMs = this.now();
    if (nowMs >= entry.expiresAt || !this.deps.isSessionEligible(sessionId)) {
      this.onSessionEnded(sessionId);
      return;
    }

    if (this.deps.isSessionBusy(sessionId)) {
      return;
    }

    const ok = await this.deps.sendKeepAlive(sessionId).catch(() => false);
    const current = this.entries.get(sessionId);
    if (this.disposed || !current || current.generation !== generation) return;

    const afterMs = this.now();
    if (afterMs >= current.expiresAt || !this.deps.isSessionEligible(sessionId)) {
      this.onSessionEnded(sessionId);
      return;
    }

    if (ok) {
      current.lastPingAt = afterMs;
      current.pingCount += 1;
      this.deps.publishPresence(
        sessionId,
        current.expiresAt,
        current.lastPingAt,
        current.pingCount
      );
    }
    this.scheduleNext(sessionId, current, afterMs);
  }
}

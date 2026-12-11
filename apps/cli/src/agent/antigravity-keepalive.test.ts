import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionId } from '@lody/shared';
import {
  ANTIGRAVITY_KEEPALIVE_INTERVAL_MS,
  ANTIGRAVITY_KEEPALIVE_MAX_IDLE_MS,
  AntigravityKeepaliveController,
} from './antigravity-keepalive';

const SESSION_ID = '00000000-0000-4000-8000-000000000001' as SessionId;

describe('AntigravityKeepaliveController', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends keep-alive pings every 2m30s, tracks pingCount, and stops at 30m idle', async () => {
    const pings: number[] = [];
    const published: Array<{ expiresAt: number; lastPingAt?: number; pingCount?: number }> = [];
    const cleared: SessionId[] = [];
    let eligible = true;

    const controller = new AntigravityKeepaliveController({
      isEnabled: () => true,
      isSessionEligible: () => eligible,
      isSessionBusy: () => false,
      sendKeepAlive: async () => {
        pings.push(Date.now());
        return true;
      },
      publishPresence: (_sessionId, expiresAt, lastPingAt, pingCount) => {
        published.push({ expiresAt, lastPingAt, pingCount });
      },
      clearPresence: (sessionId) => {
        cleared.push(sessionId);
      },
    });

    const startMs = Date.now();
    controller.onTurnCompleted(SESSION_ID);

    expect(published).toEqual([
      {
        expiresAt: startMs + ANTIGRAVITY_KEEPALIVE_MAX_IDLE_MS,
        lastPingAt: undefined,
        pingCount: 0,
      },
    ]);

    // Advance 2m30s -> first ping
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_KEEPALIVE_INTERVAL_MS);
    expect(pings).toHaveLength(1);
    expect(published.at(-1)).toMatchObject({
      lastPingAt: startMs + ANTIGRAVITY_KEEPALIVE_INTERVAL_MS,
      pingCount: 1,
    });

    // Advance to 30m -> 11 total pings (2.5m, 5m, ..., 27.5m), then expiry at 30m clears presence
    await vi.advanceTimersByTimeAsync(
      ANTIGRAVITY_KEEPALIVE_MAX_IDLE_MS - ANTIGRAVITY_KEEPALIVE_INTERVAL_MS
    );
    expect(pings).toHaveLength(11);
    expect(published.at(-1)?.pingCount).toBe(11);
    expect(cleared).toContain(SESSION_ID);

    // Further time does not trigger more pings
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_KEEPALIVE_INTERVAL_MS * 2);
    expect(pings).toHaveLength(11);

    eligible = false;
    controller.dispose();
  });

  it('cancels keep-alive when a new turn starts and re-arms on completion', async () => {
    const cancelCalls: SessionId[] = [];
    const pings: number[] = [];
    const cleared: SessionId[] = [];

    const controller = new AntigravityKeepaliveController({
      isEnabled: () => true,
      isSessionEligible: () => true,
      isSessionBusy: () => false,
      sendKeepAlive: async () => {
        pings.push(Date.now());
        return true;
      },
      cancelKeepAlive: (sessionId) => {
        cancelCalls.push(sessionId);
      },
      publishPresence: () => {},
      clearPresence: (sessionId) => {
        cleared.push(sessionId);
      },
    });

    controller.onTurnCompleted(SESSION_ID);
    await vi.advanceTimersByTimeAsync(60_000);
    controller.onTurnStarted(SESSION_ID);

    expect(cancelCalls).toEqual([SESSION_ID]);
    expect(cleared).toEqual([SESSION_ID]);

    // Original timer must not fire while turn is active
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_KEEPALIVE_INTERVAL_MS);
    expect(pings).toHaveLength(0);

    // Re-arm on next completion
    controller.onTurnCompleted(SESSION_ID);
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_KEEPALIVE_INTERVAL_MS);
    expect(pings).toHaveLength(1);

    controller.dispose();
  });

  it('pauses and resumes when per-session toggle changes', async () => {
    const pings: number[] = [];
    const cleared: SessionId[] = [];

    const controller = new AntigravityKeepaliveController({
      isEnabled: () => true,
      isSessionEligible: () => true,
      isSessionBusy: () => false,
      sendKeepAlive: async () => {
        pings.push(Date.now());
        return true;
      },
      publishPresence: () => {},
      clearPresence: (sessionId) => {
        cleared.push(sessionId);
      },
    });

    controller.onTurnCompleted(SESSION_ID);
    controller.onSessionEnabledChanged(SESSION_ID, false);
    expect(cleared).toEqual([SESSION_ID]);

    // Turn completions while disabled do not arm keep-alive
    controller.onTurnCompleted(SESSION_ID);
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_KEEPALIVE_INTERVAL_MS);
    expect(pings).toHaveLength(0);

    // Re-enabling arms keep-alive immediately
    controller.onSessionEnabledChanged(SESSION_ID, true);
    await vi.advanceTimersByTimeAsync(ANTIGRAVITY_KEEPALIVE_INTERVAL_MS);
    expect(pings).toHaveLength(1);

    controller.dispose();
  });
});

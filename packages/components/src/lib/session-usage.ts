import type { AcpCapabilityCacheEntry } from '@lody/shared';
import {
  CODEX_SPARK_LIMIT_ID,
  isSubscriptionQuotaEligible,
  normalizePersistedRateLimit,
  parseRateLimitEntryKey,
  type AgentConfigCliType,
  type AgentConfigId,
  type AgentConfigMeta,
  type MachineViewMeta,
  type SessionContextWindowUsage,
} from '@lody/shared';
import { readSessionTurnTokenUsage } from '@lody/shared/session-data';
import { clamp } from './clamp';
import { resolveSessionHistoryDurationMs } from './session-history-duration';
import type { TFunction } from 'i18next';

export const FIVE_HOUR_WINDOW_SECONDS = 5 * 60 * 60;
export const SEVEN_DAY_WINDOW_SECONDS = 7 * 24 * 60 * 60;

export type MachineRateLimits = MachineViewMeta['raceLimits'];
export type MachineRateLimitUsage = MachineRateLimits[string];

export type AgentRateLimitEntry = {
  key: string;
  limits: MachineRateLimitUsage;
  agentConfigId: AgentConfigId | null;
  cliType: string;
  limitId: string | null;
};

export type ContextWindowUsageData = {
  usedTokens: number;
  remainingTokens: number;
  contextWindow: number;
  usedPercentage: number;
  remainingPercentage: number;
};

export type AgentRateLimitWindow = {
  label?: string;
  usedPercent: number;
  remainingPercent: number;
  windowDurationSeconds: number | null;
  resetsAtEpochSeconds: number | null;
};

const clampPercentage = (value: number): number => clamp(value, [0, 100]);

export function normalizeRateLimitUsedPercent(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value)) return null;
  return clampPercentage(value);
}

export function getRateLimitRemainingPercent(value: number | null | undefined): number | null {
  const usedPercent = normalizeRateLimitUsedPercent(value);
  return usedPercent == null ? null : clampPercentage(100 - usedPercent);
}

export function getAgentRateLimitWindows(limits: MachineRateLimitUsage): AgentRateLimitWindow[] {
  return limits.windows.flatMap((window) => {
    const usedPercent = normalizeRateLimitUsedPercent(window.usedPercent);
    if (usedPercent === null) return [];
    return [
      {
        ...(window.label?.trim() ? { label: window.label.trim() } : {}),
        usedPercent,
        remainingPercent: clampPercentage(100 - usedPercent),
        windowDurationSeconds:
          window.windowDurationSeconds != null && Number.isFinite(window.windowDurationSeconds)
            ? window.windowDurationSeconds
            : null,
        resetsAtEpochSeconds: window.resetsAtEpochSeconds,
      },
    ];
  });
}

export function formatRateLimitWindowShortLabel(windowDurationSeconds: number | null): string {
  if (windowDurationSeconds == null || !Number.isFinite(windowDurationSeconds)) return 'Usage';
  if (windowDurationSeconds % (24 * 60 * 60) === 0) {
    return `${windowDurationSeconds / (24 * 60 * 60)}d`;
  }
  if (windowDurationSeconds % (60 * 60) === 0) {
    return `${windowDurationSeconds / (60 * 60)}h`;
  }
  return `${windowDurationSeconds / 60}m`;
}

/** "5 hours", "Weekly", or the short `3d` form for any other window the provider reports. */
export function formatRateLimitWindowDurationLabel(
  windowDurationSeconds: number | null,
  t: TFunction
): string {
  if (windowDurationSeconds === SEVEN_DAY_WINDOW_SECONDS) {
    return t('sessions.usage.weekly', 'Weekly');
  }
  if (windowDurationSeconds === FIVE_HOUR_WINDOW_SECONDS) {
    return t('sessions.usage.fiveHour', '5 hours');
  }
  if (windowDurationSeconds === null) {
    return t('sessions.usage.limit', 'Usage');
  }
  return formatRateLimitWindowShortLabel(windowDurationSeconds);
}

export function formatAgentRateLimitWindowLabel(
  window: AgentRateLimitWindow,
  durationLabel: string,
  t: TFunction
): string {
  return window.label
    ? t('machines.rateLimits.namedWindow', '{{duration}} · {{label}}', {
        duration: durationLabel,
        label: window.label,
      })
    : durationLabel;
}

export function getContextWindowUsageData(
  usage: SessionContextWindowUsage | null | undefined
): ContextWindowUsageData | null {
  if (!usage || !Number.isFinite(usage.size) || usage.size <= 0) return null;

  const contextWindow = usage.size;
  const usedTokens = Number.isFinite(usage.used) ? Math.max(0, usage.used) : 0;
  const remainingTokens = Math.max(0, contextWindow - usedTokens);
  const usedPercentage = clampPercentage((usedTokens / contextWindow) * 100);

  return {
    usedTokens,
    remainingTokens,
    contextWindow,
    usedPercentage,
    remainingPercentage: clampPercentage(100 - usedPercentage),
  };
}

export function canShowSubscriptionRateLimits({
  capability,
  cliType,
  agentType,
  config,
}: {
  cliType: AgentConfigCliType;
  agentType: string;
  config?: Pick<
    AgentConfigMeta,
    'brandId' | 'env' | 'codexAuth' | 'accountProfile' | 'magpieGatewayUrl'
  > | null;
  capability?: AcpCapabilityCacheEntry['rateLimits'];
}): boolean {
  return (
    capability?.version === 1 && isSubscriptionQuotaEligible({ ...config, cliType, agentType })
  );
}

const normalizeModelName = (value: string | null | undefined): string =>
  value?.toLowerCase().replace(/[^a-z0-9]+/g, '') ?? '';

const modelNamesMatch = (left: string, right: string): boolean => {
  if (!left || !right) return false;
  return (
    left === right ||
    (left.length >= 4 && right.includes(left)) ||
    (right.length >= 4 && left.includes(right))
  );
};

export function getAgentRateLimitEntries(
  rateLimits: MachineRateLimits | null | undefined,
  agentType: string,
  agentConfigId?: AgentConfigId | null
): AgentRateLimitEntry[] {
  return Object.entries(rateLimits ?? {})
    .flatMap(([key, value]) => {
      const parsed = parseRateLimitEntryKey(key);
      const limits = normalizePersistedRateLimit(parsed.cliType, parsed.limitId, value);
      return limits
        ? [
            {
              key,
              limits,
              agentConfigId: parsed.agentConfigId,
              cliType: parsed.cliType,
              limitId: parsed.limitId,
            },
          ]
        : [];
    })
    .filter(
      (entry) => entry.cliType === agentType && entry.agentConfigId === (agentConfigId ?? null)
    );
}

export function resolveAgentRateLimitForModel({
  rateLimits,
  agentType,
  agentConfigId,
  modelId,
}: {
  rateLimits: MachineRateLimits | null | undefined;
  agentType: string;
  agentConfigId?: AgentConfigId | null;
  modelId: string | null | undefined;
}): AgentRateLimitEntry | null {
  const entries = getAgentRateLimitEntries(rateLimits, agentType, agentConfigId);
  if (entries.length === 0) return null;

  const normalizedModelId = normalizeModelName(modelId);
  if (normalizedModelId) {
    const namedMatch = entries
      .map((entry) => ({ entry, name: normalizeModelName(entry.limits.limitName) }))
      .filter(({ name }) => modelNamesMatch(normalizedModelId, name))
      .sort((left, right) => right.name.length - left.name.length)[0]?.entry;
    if (namedMatch) return namedMatch;

    const exactLimitIdMatch = entries.find(
      (entry) => normalizeModelName(entry.limitId) === normalizedModelId
    );
    if (exactLimitIdMatch) return exactLimitIdMatch;

    const wantsCodexSpark = agentType === 'codex' && normalizedModelId.includes('spark');
    if (wantsCodexSpark) {
      return (
        entries.find(
          (entry) =>
            entry.limitId === CODEX_SPARK_LIMIT_ID ||
            normalizeModelName(entry.limits.limitName).includes('spark')
        ) ?? null
      );
    }
  }

  const genericEntry = entries.find(
    (entry) => entry.limitId === null || entry.limitId === agentType
  );
  if (genericEntry) return genericEntry;

  // With no selected model, a single provider-reported tier is still useful.
  // Once a model is selected, avoid showing a model-specific tier that did not
  // match it (for example, Spark quota beside a standard Codex model).
  return normalizedModelId ? null : (entries[0] ?? null);
}

export type SessionTokenUsageSummary = {
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  latestCacheReadTokens: number;
  latestCacheHitPercent: number | null;
  avgCacheHitPercent: number | null;
  latestOutputTokensPerSec: number | null;
};

export function summarizeSessionTokenUsage(
  rows: Iterable<{
    role?: string;
    tokenUsage?: unknown;
    timestamp?: string;
    startedAt?: number;
    endedAt?: number;
    permissionWaitMs?: number;
  }>,
  extraUsage?: unknown
): SessionTokenUsageSummary | null {
  let turnCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalPromptTokens = 0;
  let latestCacheReadTokens = 0;
  let latestCacheHitPercent: number | null = null;
  let latestOutputTokensPerSec: number | null = null;

  for (const row of rows) {
    if (row.role !== 'assistant') continue;
    const usage = readSessionTurnTokenUsage(row.tokenUsage);
    if (!usage) continue;

    turnCount += 1;
    const turnPromptTokens =
      usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
    const turnOutputTokens = usage.outputTokens + usage.reasoningOutputTokens;

    totalInputTokens += turnPromptTokens;
    totalOutputTokens += turnOutputTokens;
    totalCacheReadTokens += usage.cacheReadInputTokens;
    totalPromptTokens += turnPromptTokens;
    latestCacheReadTokens = usage.cacheReadInputTokens;
    latestCacheHitPercent =
      turnPromptTokens > 0
        ? Math.round((usage.cacheReadInputTokens / turnPromptTokens) * 100)
        : null;

    const durationMs =
      typeof row.timestamp === 'string' && typeof row.endedAt === 'number'
        ? resolveSessionHistoryDurationMs({
            timestamp: row.timestamp,
            endedAt: row.endedAt,
            permissionWaitMs: row.permissionWaitMs,
          })
        : typeof row.startedAt === 'number' &&
            typeof row.endedAt === 'number' &&
            row.endedAt > row.startedAt
          ? Math.max(0, row.endedAt - row.startedAt - (row.permissionWaitMs ?? 0))
          : null;
    if (durationMs !== null && durationMs > 0 && turnOutputTokens > 0) {
      latestOutputTokensPerSec = turnOutputTokens / (Math.max(100, durationMs) / 1000);
    }
  }

  const extra = readSessionTurnTokenUsage(extraUsage);
  if (extra) {
    const extraPromptTokens =
      extra.inputTokens + extra.cacheReadInputTokens + extra.cacheCreationInputTokens;
    const extraOutputTokens = extra.outputTokens + extra.reasoningOutputTokens;
    if (extraPromptTokens > 0 || extraOutputTokens > 0) {
      turnCount += 1;
      totalInputTokens += extraPromptTokens;
      totalOutputTokens += extraOutputTokens;
      totalCacheReadTokens += extra.cacheReadInputTokens;
      totalPromptTokens += extraPromptTokens;
    }
  }

  if (turnCount === 0) return null;

  return {
    totalInputTokens,
    totalOutputTokens,
    totalCacheReadTokens,
    latestCacheReadTokens,
    latestCacheHitPercent,
    avgCacheHitPercent:
      totalPromptTokens > 0 ? Math.round((totalCacheReadTokens / totalPromptTokens) * 100) : null,
    latestOutputTokensPerSec,
  };
}

export function formatResetCountdownCompact(
  resetsAtEpochSeconds: number | null,
  nowMs: number
): string | null {
  if (resetsAtEpochSeconds == null || !Number.isFinite(resetsAtEpochSeconds)) return null;
  const remainingSec = Math.max(0, Math.floor(resetsAtEpochSeconds - nowMs / 1000));
  if (remainingSec <= 0) return '0m';
  const days = Math.floor(remainingSec / 86_400);
  const hours = Math.floor((remainingSec % 86_400) / 3_600);
  const minutes = Math.floor((remainingSec % 3_600) / 60);
  if (days > 0) return `${days}d${hours}h`;
  if (hours > 0) return `${hours}h${minutes}m`;
  return `${Math.max(1, minutes)}m`;
}

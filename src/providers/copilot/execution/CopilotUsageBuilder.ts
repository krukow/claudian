import type { UsageInfo } from '../../../core/types';
import type { CopilotUsageEventData } from './CopilotEventNormalizer';

/**
 * Projects a Copilot usage report onto Claudian's usage contract.
 *
 * Context occupancy is the prompt side of the exchange: fresh input plus what the runtime
 * served from cache. Output tokens are billed but are not resident context, so they are
 * deliberately excluded from the occupancy figure.
 */
export function buildCopilotUsageInfo(
  data: CopilotUsageEventData,
  contextWindow = 0,
): UsageInfo | null {
  const inputTokens = readTokenCount(data.inputTokens);
  const cacheReadInputTokens = readTokenCount(data.cacheReadTokens);
  const cacheCreationInputTokens = readTokenCount(data.cacheWriteTokens);
  if (
    inputTokens === 0
    && cacheReadInputTokens === 0
    && cacheCreationInputTokens === 0
  ) {
    return null;
  }

  const contextTokens = inputTokens + cacheReadInputTokens;

  return {
    cacheCreationInputTokens,
    cacheReadInputTokens,
    contextTokens,
    contextWindow,
    inputTokens,
    ...(typeof data.model === 'string' && data.model ? { model: data.model } : {}),
    percentage: contextWindow > 0
      ? Math.min(100, (contextTokens / contextWindow) * 100)
      : 0,
  };
}

function readTokenCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

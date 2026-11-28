import type { CopilotUsageEventData } from '@/providers/copilot/execution/CopilotEventNormalizer';
import { buildCopilotUsageInfo } from '@/providers/copilot/execution/CopilotUsageBuilder';

function usageData(overrides: Partial<CopilotUsageEventData> = {}): CopilotUsageEventData {
  return { model: 'gpt-5', ...overrides } as CopilotUsageEventData;
}

describe('buildCopilotUsageInfo', () => {
  it('projects prompt tokens onto the Claudian usage contract', () => {
    expect(buildCopilotUsageInfo(usageData({
      cacheReadTokens: 5_000,
      cacheWriteTokens: 1_000,
      inputTokens: 15_000,
      outputTokens: 900,
    }), 200_000)).toEqual({
      cacheCreationInputTokens: 1_000,
      cacheReadInputTokens: 5_000,
      contextTokens: 20_000,
      contextWindow: 200_000,
      inputTokens: 15_000,
      model: 'gpt-5',
      percentage: 10,
    });
  });

  it('excludes output tokens from context occupancy', () => {
    const usage = buildCopilotUsageInfo(usageData({
      inputTokens: 1_000,
      outputTokens: 50_000,
    }), 200_000);

    expect(usage?.contextTokens).toBe(1_000);
  });

  it('uses the discovered context window for the selected model', () => {
    expect(buildCopilotUsageInfo(usageData({ inputTokens: 100 }), 200_000)?.contextWindow).toBe(200_000);
  });

  it('does not present a guessed limit or percentage when no window is known', () => {
    expect(buildCopilotUsageInfo(usageData({ inputTokens: 100 }))).toMatchObject({ contextWindow: 0, percentage: 0, contextTokens: 100 });
  });

  it('caps the reported percentage at 100', () => {
    expect(buildCopilotUsageInfo(usageData({ inputTokens: 500_000 }), 200_000)?.percentage).toBe(100);
  });

  it('returns null when the report carries no prompt tokens', () => {
    expect(buildCopilotUsageInfo(usageData({ outputTokens: 42 }), 200_000)).toBeNull();
  });

  it('ignores negative and non-finite token counts', () => {
    expect(buildCopilotUsageInfo(usageData({
      cacheReadTokens: Number.NaN,
      inputTokens: -5,
    }), 200_000)).toBeNull();
  });

  it('omits the model when the report does not name one', () => {
    expect(buildCopilotUsageInfo({ inputTokens: 10 } as CopilotUsageEventData, 200_000)).not.toHaveProperty('model');
  });
});

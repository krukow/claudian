// @vitest-environment jsdom
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import type { TitleGenerationResult } from '@/core/providers/types';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { copilotProviderRegistration } from '@/providers/copilot/registration';
import { copilotSdkRuntime } from '@/providers/copilot/sdk/CopilotSdkRuntime';
import { updateCopilotProviderSettings } from '@/providers/copilot/settings';

import { FakeCopilotSdkClient } from './sdk/FakeCopilotSdkRuntime';

registerProviderModules([claudeProviderRegistration, copilotProviderRegistration]);

afterEach(async () => {
  await ProviderWorkspaceRegistry.disposeInitialized();
  vi.restoreAllMocks();
});

it.each([
  ['explicit available model', 'copilot/gpt-5', ['gpt-5-mini', 'gpt-5'], 'gpt-5'],
  ['no title model', '', ['gpt-5-mini'], null],
  ['hidden title model', 'copilot/gpt-5', ['gpt-5-mini'], null],
  ['retired title model', 'copilot/retired-model', ['gpt-5'], null],
  ['no enabled model', 'copilot/gpt-5', [], null],
] as const)('routes title generation only to an enabled selection: %s', async (_label, titleGenerationModel, visibleModels, expected) => {
  const { host, settings } = await createProviderHostFixture({
    settings: { titleGenerationModel },
    overrides: { getResolvedProviderCliPath: async () => '/fixture/copilot' },
  });
  updateCopilotProviderSettings(settings, {
    enabled: true,
    discoveredModels: ['gpt-5-mini', 'gpt-5'].map(rawId => ({
      displayName: rawId, rawId, reasoningEfforts: [], supportsReasoning: false, supportsVision: false,
    })),
    visibleModels: [...visibleModels],
  });
  const client = new FakeCopilotSdkClient({
    onSessionCreated: session => {
      session.sendBehavior = async () => session.emit({
        type: 'assistant.message_delta',
        data: { deltaContent: 'Vault cleanup plan', messageId: 'message-1' },
        id: 'event-1', parentId: null, timestamp: new Date().toISOString(), ephemeral: true,
      });
    },
  });
  const start = vi.spyOn(copilotSdkRuntime, 'createClient').mockResolvedValue(client);
  const outcomes: TitleGenerationResult[] = [];
  await ProviderRegistry.createTitleGenerationService(host).generateTitle('chat', 'Tidy up my vault', async (_id, result) => {
    outcomes.push(result);
  });
  const unavailable = { success: false, error: expect.any(String) };
  const expectedOutcome = expected ? { success: true, title: 'Vault cleanup plan' } : unavailable;
  expect(outcomes).toEqual([expectedOutcome]);
  expect(client.createdSessions.map(session => session.config.model)).toEqual(expected ? [expected] : []);
  expect(start).toHaveBeenCalledTimes(expected ? 1 : 0);
});

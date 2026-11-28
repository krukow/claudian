/**
 * @vitest-environment jsdom
 */

import { chmod } from 'node:fs/promises';

import { DesktopVault } from '@test/helpers/core/DesktopVault';
import type { PluginManifest } from 'obsidian';

import { CLAUDIAN_SETTINGS_PATH } from '@/app/settings/ClaudianSettingsStorage';
import type { ProviderExecutionEvent, ProviderInteractionPort } from '@/core/execution';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import ClaudianPlugin from '@/main';
import { CopilotConnectionCoordinator } from '@/providers/copilot/app/CopilotConnectionCoordinator';
import { computeCopilotEnvironmentHash } from '@/providers/copilot/env/CopilotSettingsReconciler';
import { CopilotExecutionBackend } from '@/providers/copilot/execution/CopilotExecutionBackend';
import { updateCopilotProviderSettings } from '@/providers/copilot/settings';

import {
  createDeferred,
  FakeCopilotSdkClient,
  FakeCopilotSdkRuntime,
} from '../../../unit/providers/copilot/sdk/FakeCopilotSdkRuntime';

const manifest: PluginManifest = {
  author: 'Claudian',
  description: 'Copilot connection integration test',
  id: 'claudian',
  minAppVersion: '1.0.0',
  name: 'Claudian',
  version: '0.0.0',
};

const interactionPort: ProviderInteractionPort = {
  askUserQuestion: async () => { throw new Error('Unexpected question.'); },
  dismissInteraction: () => {},
  requestApproval: async () => { throw new Error('Unexpected approval.'); },
};

async function collect(events: AsyncIterable<ProviderExecutionEvent>): Promise<ProviderExecutionEvent[]> {
  const result: ProviderExecutionEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

describe('Copilot connection through the application lifecycle boundary', () => {
  it.each([
    ['same', 'gpt-5-mini', 'copilot/gpt-5-mini'],
    ['different', 'gpt-5', 'copilot/gpt-5'],
  ])('keeps an active chat running when confirming a %s model', async (_label, model, selection) => {
    const vault = await DesktopVault.create();
    const cliPath = vault.resolve('copilot.js');
    await vault.write('copilot.js', 'throw new Error("This test uses the fake SDK.");\n');
    await chmod(cliPath, 0o700);
    const settings: Record<string, unknown> = {
      model: 'copilot/gpt-5-mini',
      settingsProvider: 'copilot',
    };
    updateCopilotProviderSettings(settings, {
      cliPath,
      discoveredModels: [{
        contextWindow: 128_000,
        displayName: 'GPT-5 mini',
        rawId: 'gpt-5-mini',
        reasoningEfforts: [],
        supportsReasoning: false,
        supportsVision: false,
      }],
      enabled: true,
      visibleModels: ['gpt-5-mini'],
    });
    updateCopilotProviderSettings(settings, {
      environmentHash: computeCopilotEnvironmentHash(settings),
    });
    await vault.write(CLAUDIAN_SETTINGS_PATH, JSON.stringify(settings));
    const plugin = new ClaudianPlugin(vault.app, manifest);
    await plugin.onload();
    const started = createDeferred();
    const finish = createDeferred();
    const runtime = new FakeCopilotSdkRuntime(() => new FakeCopilotSdkClient({
      models: [
        {
          capabilities: {
            limits: { max_context_window_tokens: 128_000 },
            supports: { reasoningEffort: false, vision: false },
          },
          id: 'gpt-5-mini',
          name: 'GPT-5 mini',
        },
        {
          capabilities: {
            limits: { max_context_window_tokens: 200_000 },
            supports: { reasoningEffort: false, vision: false },
          },
          id: 'gpt-5',
          name: 'GPT-5',
        },
      ],
      onSessionCreated: session => {
        session.sendBehavior = async () => {
          started.resolve();
          await finish.promise;
        };
        session.abortBehavior = async () => { finish.resolve(); };
      },
    }));
    const connection = new CopilotConnectionCoordinator(plugin.providerHost, {
      login: { signIn: async () => { throw new Error('Already authenticated.'); } },
      runtime,
    });
    try {
      await ProviderWorkspaceRegistry.ensureInitialized(plugin.providerHost, 'copilot', 'connection-test');
      const registry = plugin.executionLifecycleRegistry;
      const lease = registry.acquire(
        new CopilotExecutionBackend(plugin.providerHost.getRuntimeHost('copilot'), { runtime }),
        {
          interactionPort,
          lifecycle: 'persistent',
          nativePersistence: 'provider-default',
          workingDirectory: vault.root,
        },
        'chat',
      );
      const turn = collect(lease.session.execute({
        configuration: {
          model: 'copilot/gpt-5-mini',
          systemInstructions: { instructions: 'Reply concisely.', kind: 'main-agent' },
        },
        input: [{ text: 'Keep working.', type: 'text' }],
        signal: new AbortController().signal,
        toolPolicy: { kind: 'passive' },
      }).events);
      expect(await Promise.race([started.promise.then(() => null), turn])).toBeNull();
      const generation = registry.getProviderGeneration('copilot');
      const environment = computeCopilotEnvironmentHash(plugin.settings);
      expect(lease.isCurrent()).toBe(true);
      expect(lease.session.getStatus()).toBe('executing');

      await connection.connect();
      await connection.confirmModel(model);

      expect(connection.state).toEqual({ model, phase: 'connected' });
      expect(computeCopilotEnvironmentHash(plugin.settings)).toBe(environment);
      expect({
        current: lease.isCurrent(),
        generation: registry.getProviderGeneration('copilot'),
        status: lease.session.getStatus(),
      }).toEqual({ current: true, generation, status: 'executing' });
      expect(plugin.settings.lastSelectedChatModel)
        .toEqual({ model: selection, providerId: 'copilot' });
      finish.resolve();
      expect((await turn).at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
    } finally {
      finish.resolve();
      await connection.dispose();
      plugin.onunload();
      await plugin['applicationShutdownPromise'];
      await vault.dispose();
    }
  });
});

/**
 * @vitest-environment jsdom
 */

import { configureAxe } from '@test/helpers/accessibility';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { waitFor, within } from '@testing-library/dom';

import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { CopilotConnectionCoordinator } from '@/providers/copilot/app/CopilotConnectionCoordinator';
import { copilotProviderRegistration } from '@/providers/copilot/registration';
import { getCopilotProviderSettings } from '@/providers/copilot/settings';
import { CopilotConnectionModal } from '@/providers/copilot/ui/CopilotConnectionModal';

import { createDeferred, FakeCopilotSdkClient, FakeCopilotSdkRuntime } from '../sdk/FakeCopilotSdkRuntime';

const checkAccessibility = configureAxe({ rules: { region: { enabled: false } } });

beforeAll(() => {
  registerProviderModules([claudeProviderRegistration, copilotProviderRegistration]);
});
afterEach(() => { document.body.replaceChildren(); });

it.each([false, true])('publishes a chosen model even if dismissed during save=%s', async dismissDuringSave => {
  const saving = createDeferred();
  const commit = createDeferred();
  const { host, settings } = await createProviderHostFixture({
    settings: { settingsProvider: 'copilot' },
    overrides: { getResolvedProviderCliPath: async () => '/usr/bin/copilot' },
    beforePersist: async () => { saving.resolve(); await commit.promise; },
  });
  const connection = new CopilotConnectionCoordinator(host, {
    login: { signIn: async () => { throw new Error('Already authenticated.'); } },
    runtime: new FakeCopilotSdkRuntime(() => new FakeCopilotSdkClient({
      models: [{
        capabilities: {
          limits: { max_context_window_tokens: 128_000 },
          supports: { reasoningEffort: false, vision: false },
        },
        id: 'gpt-5-mini',
        name: 'GPT-5 mini',
      }],
    })),
  });
  let projectedModel: string | undefined;
  const modal = new CopilotConnectionModal(host.app, connection, () => {
    projectedModel = getCopilotProviderSettings(settings).visibleModels[0];
  });
  modal.open();
  try {
    const dialog = within(document.body).getByRole('dialog', { name: 'Connect Copilot' });
    const useModel = await waitFor(() => within(dialog).getByRole('button', { name: 'Use this model' }));

    expect(within(dialog).getByRole('combobox', { name: 'Copilot model' })).toBeTruthy();
    expect(getCopilotProviderSettings(settings).enabled).toBe(false);
    expect(await checkAccessibility(dialog)).toHaveNoViolations();
    useModel.click();
    await saving.promise;
    if (dismissDuringSave) {
      modal.close();
    }
    commit.resolve();

    await waitFor(() => {
      expect(projectedModel).toBe('gpt-5-mini');
    });
    expect(getCopilotProviderSettings(settings).visibleModels).toEqual(['gpt-5-mini']);
    expect(getCopilotProviderSettings(settings).enabled).toBe(true);
    expect(Boolean(within(dialog).queryByRole('button', { name: 'Done' }))).toBe(!dismissDuringSave);
  } finally {
    commit.resolve();
    if (modal.containerEl.isConnected) modal.close();
    await connection.dispose();
  }
});

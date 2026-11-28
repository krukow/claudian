/**
 * @vitest-environment jsdom
 */

import { configureAxe } from '@test/helpers/accessibility';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { getProviderConfig } from '@/core/providers/providerConfig';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { copilotProviderRegistration } from '@/providers/copilot/registration';
import {
  getCopilotPermissionMode,
} from '@/providers/copilot/settings';
import { renderCopilotPermissionSettings } from '@/providers/copilot/ui/CopilotPermissionSettings';

const checkAccessibility = configureAxe({ rules: { region: { enabled: false } } });

beforeAll(() => { registerProviderModules([claudeProviderRegistration, copilotProviderRegistration]); });

async function render(config: Record<string, unknown> = {}, saveError?: Error) {
  const { host, settings, lifecycle } = await createProviderHostFixture({
    settings: { providerConfigs: { copilot: config } },
    beforePersist: async () => { if (saveError) throw saveError; },
  });
  const container = document.body.createDiv();
  renderCopilotPermissionSettings(container, { plugin: host, notifyProviderModelOptionsChanged() {} });
  return { container, settings, lifecycle };
}

afterEach(() => document.body.replaceChildren());

describe('Copilot permission settings', () => {
  it('defaults to Ask and exposes accessible native controls without granting anything', async () => {
    const { container, settings } = await render();
    const select = screen.getByRole('combobox', { name: 'Copilot permissions' });

    expect((select as HTMLSelectElement).value).toBe('ask');
    expect(within(select).getAllByRole('option').map(option => option.textContent))
      .toEqual(['Ask', 'LLM judge', 'Allow all']);
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Allow all' })).toBeNull();
    expect(getProviderConfig(settings, 'copilot').permissionModesByHost).toBeUndefined();
    expect((await checkAccessibility(container)).violations).toEqual([]);
  });

  it('makes the scope of Allow all explicit before selection', async () => {
    await render();
    const consent = screen.getByText(/Allow all permits available tools/);

    expect(consent.textContent).toContain('paths outside the vault');
    expect(consent.textContent).toContain('unrestricted network destinations and URLs');
  });

  it.each(['ask', 'allow-all', 'judge'] as const)(
    'saves %s for this computer through the runtime transition',
    async (mode) => {
      const { settings, lifecycle } = await render({
        permissionModesByHost: {
          [getInstallationKey()]: mode === 'ask' ? 'allow-all' : 'ask',
          'another-computer': 'judge',
        },
        futureOption: { keep: true },
      });
      const select = screen.getByRole('combobox', { name: 'Copilot permissions' });

      fireEvent.change(select, { target: { value: mode } });

      await waitFor(() => expect(getCopilotPermissionMode(settings)).toBe(mode));
      expect(getProviderConfig(settings, 'copilot')).toMatchObject({
        permissionModesByHost: { 'another-computer': 'judge' },
        futureOption: { keep: true },
      });
      expect(lifecycle.getProviderGeneration('copilot')).toBe(1);
    },
  );

  it('shows Ask for an invalid persisted mode', async () => {
    await render({ permissionModesByHost: { [getInstallationKey()]: 'auto' } });

    expect((screen.getByRole('combobox', { name: 'Copilot permissions' }) as HTMLSelectElement).value)
      .toBe('ask');
  });

  it('reports a failed save and restores the persisted choice', async () => {
    const { settings } = await render({}, new Error('Settings could not be saved.'));
    const select = screen.getByRole('combobox', { name: 'Copilot permissions' });

    fireEvent.change(select, { target: { value: 'allow-all' } });

    await waitFor(() => expect(screen.getByRole('status').textContent)
      .toContain('Settings could not be saved.'));
    expect((select as HTMLSelectElement).value).toBe('ask');
    expect(getCopilotPermissionMode(settings)).toBe('ask');
  });
});

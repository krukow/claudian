/**
 * @vitest-environment jsdom
 */

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof os>(),
  homedir: () => mockHomeDirectory,
}));

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { configureAxe } from '@test/helpers/accessibility';
import { controlChangeSettled } from '@test/helpers/ObsidianHost';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { mountProviderSettings } from '@test/helpers/ProviderSettingsHarness';
import { fireEvent, screen, waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { getProviderConfig } from '@/core/providers/providerConfig';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { createCopilotWorkspaceServices } from '@/providers/copilot/app/CopilotWorkspaceServices';
import { copilotProviderRegistration } from '@/providers/copilot/registration';
import { getCopilotHostResources, updateCopilotHostResources } from '@/providers/copilot/resources/CopilotHostResources';
import { getCopilotProviderSettings, updateCopilotProviderSettings } from '@/providers/copilot/settings';

import { createDeferred, FakeCopilotSdkClient, FakeCopilotSDKRuntime } from '../sdk/FakeCopilotSDKRuntime';

const checkAccessibility = configureAxe({ rules: { region: { enabled: false } } });
let workspace = '';
let mockHomeDirectory = '';
const cleanups: Array<() => Promise<void>> = [];

const accountModel = {
  id: 'gpt-5-mini', name: 'GPT-5 mini',
  capabilities: { supports: { reasoningEffort: false, vision: false }, limits: { max_context_window_tokens: 128_000 } },
};

async function renderSettingsTab(
  settingsOverrides: Record<string, unknown> = {},
  runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({ models: [accountModel] })),
  beforePersist?: () => Promise<void>,
) {
  const { host, settings } = await createProviderHostFixture({
    beforePersist,
    settings: settingsOverrides,
    overrides: { workingDirectory: path.join(workspace, 'vault'), getResolvedProviderCliPath: async () => '/usr/bin/copilot' },
  });
  const services = createCopilotWorkspaceServices(host, { runtime });
  const open = () => mountProviderSettings(services.settingsTabRenderer!, host);
  const surface = open();
  let closed = false;
  const disposeWorkspace = () => { closed = true; return services.dispose?.(); };
  cleanups.push(async () => { surface.dispose(); if (!closed) await disposeWorkspace(); });
  return { ...surface, settings, open, disposeWorkspace };
}

describe('Copilot settings tab', () => {
  beforeAll(() => {
    registerProviderModules([claudeProviderRegistration, copilotProviderRegistration]);
  });

  beforeEach(() => {
    workspace = mkdtempSync(path.join(os.tmpdir(), 'copilot-settings-ui-'));
    mockHomeDirectory = path.join(workspace, 'home');
    mkdirSync(mockHomeDirectory);
    mkdirSync(path.join(workspace, 'vault'));
  });

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    document.body.replaceChildren();
    rmSync(workspace, { recursive: true, force: true });
  });

  it('offers the provider switched off, and turns it on through the shared coordinator', async () => {
    const { container, settings } = await renderSettingsTab();

    const toggle = within(container)
      .getByRole('switch', { name: /Enable Copilot/i }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(getCopilotProviderSettings(settings).enabled).toBe(false);

    toggle.click();
    await controlChangeSettled(toggle);

    expect(getCopilotProviderSettings(settings).enabled).toBe(true);
  });

  /**
   * A configured path is an answer for this computer, so it is written under the host key
   * and the catalog discovered from the previous CLI is dropped with it.
   */
  it('writes the host CLI path and warns when invalidating the catalog leaves a saved selection unavailable', async () => {
    const { container, settings, ui } = await renderSettingsTab({
      providerConfigs: { copilot: { enabled: true, visibleModels: ['gpt-5-mini'] } },
    });
    await waitFor(() => expect(getCopilotProviderSettings(settings).discoveredModels.map(model => model.rawId)).toEqual(['gpt-5-mini']));
    const warning = ui.getByText(/^No Copilot models are enabled/);
    expect(warning.classList.contains('claudian-hidden')).toBe(true);

    const cliPath = within(container).getByRole('textbox', { name: 'CLI path' });
    (cliPath as HTMLInputElement).value = '/opt/copilot/bin/copilot';
    cliPath.dispatchEvent(new Event('input'));
    await controlChangeSettled(cliPath);

    const persisted = getCopilotProviderSettings(settings);
    expect(Object.values(persisted.cliPathsByHost)).toEqual(['/opt/copilot/bin/copilot']);
    expect(persisted.cliPath).toBe('');
    expect(persisted.discoveredModels).toEqual([]);
    expect(persisted.visibleModels).toEqual(['gpt-5-mini']);
    expect(warning.classList.contains('claudian-hidden')).toBe(false);
  });

  /**
   * Locale is the only category a vault may set. Proxy reachability and TLS trust decide
   * where an already signed-in CLI sends its requests, and a vault syncs and can be
   * shared, so the section must not invite either.
   */
  it('names only the locale variables the CLI accepts from the vault', async () => {
    const { container } = await renderSettingsTab();

    const environment = within(container)
      .getByPlaceholderText('LANG=en_US.UTF-8') as HTMLTextAreaElement;
    const description = environment.closest('div')?.parentElement?.textContent ?? '';

    expect(description).toContain('LANG, LC_ALL');
    expect(description).not.toContain('HTTPS_PROXY');
    expect(description).not.toContain('NODE_EXTRA_CA_CERTS');
  });

  it('flushes discovery drafts on close and retains the exact draft when a pending save fails', async () => {
    const entered = createDeferred();
    const release = createDeferred();
    let writes = 0;
    const tab = await renderSettingsTab({}, undefined, async () => {
      if (++writes === 1) {
        entered.resolve();
        await release.promise;
        throw new Error('Disk unavailable');
      }
    });
    const field = 'Additional skill folders';
    const draft = '/work/skills\n/other/skills\n';
    const savedPaths = () => getCopilotHostResources(getProviderConfig(tab.settings, 'copilot'), getInstallationKey()).additionalSkillRoots;
    vi.useFakeTimers();
    try {
      fireEvent.input(tab.ui.getByRole('textbox', { name: field }), { target: { value: draft } });
      tab.dispose();
      await entered.promise;
      const reopened = tab.open();
      expect(reopened.ui.getByRole<HTMLTextAreaElement>('textbox', { name: field }).value).toBe(draft);
      expect(savedPaths()).toEqual([]);
      release.resolve();
      vi.useRealTimers();
      await waitFor(() => expect(Notice).toHaveBeenCalledWith(expect.stringContaining('Disk unavailable')));
      expect(savedPaths()).toEqual([]);
      fireEvent.blur(reopened.ui.getByRole('textbox', { name: field }));
      await waitFor(() => expect(savedPaths()).toEqual(['/work/skills', '/other/skills']));
      expect(writes).toBe(2);
      reopened.dispose();
    } finally { release.resolve(); vi.useRealTimers(); }
  });

  it.each(['pending', 'in-flight'])('waits for the %s resource path write before the workspace is disposed', async phase => {
    const entered = createDeferred();
    const release = createDeferred();
    const tab = await renderSettingsTab({}, undefined, async () => { entered.resolve(); await release.promise; });
    vi.useFakeTimers();
    try {
      const field = tab.ui.getByRole('textbox', { name: 'Additional skill folders' });
      fireEvent.input(field, { target: { value: '/work/skills' } });
      if (phase === 'in-flight') {
        tab.dispose();
        await entered.promise;
      }
      const closed = Promise.resolve(tab.disposeWorkspace()).then(() =>
        getCopilotHostResources(getProviderConfig(tab.settings, 'copilot'), getInstallationKey()).additionalSkillRoots);
      const first = await Promise.race([entered.promise.then(() => 'saving'), closed.then(() => 'closed')]);
      expect(first).toBe('saving');
      release.resolve();
      expect(await closed).toEqual(['/work/skills']);
    } finally {
      release.resolve();
      vi.useRealTimers();
    }
  });

  it.each(['editing', 'blurred'])('reports the original persistence error without retrying a %s draft during workspace disposal', async phase => {
    const failure = new Error('Vault storage unavailable');
    let attempts = 0;
    const tab = await renderSettingsTab({}, undefined, async () => { attempts++; throw failure; });
    vi.useFakeTimers();
    try {
      const field = tab.ui.getByRole('textbox', { name: 'Additional skill folders' });
      fireEvent.input(field, { target: { value: '/work/skills' } });
      if (phase === 'blurred') fireEvent.blur(field);
      await expect(tab.disposeWorkspace()).rejects.toMatchObject({ errors: [failure] });
      expect(attempts).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it('connects from the disabled settings surface only after the user confirms a model', async () => {
    const { ui, settings } = await renderSettingsTab();
    ui.getByRole('button', { name: 'Connect Copilot' }).click();
    const dialog = within(screen.getByRole('dialog', { name: 'Connect Copilot' }));
    const confirm = await dialog.findByRole('button', { name: 'Use this model' });
    expect(getCopilotProviderSettings(settings).enabled).toBe(false);
    confirm.click();
    (await dialog.findByRole('button', { name: 'Done' })).click();
    expect(await ui.findByRole('switch', { name: 'Enable Copilot', checked: true })).toBeDefined();
    expect(getCopilotProviderSettings(settings).visibleModels).toEqual(['gpt-5-mini']);
  });

  it('shows discovery progress and announces empty and failed results without selecting a model', async () => {
    const gate = createDeferred();
    let fail = false;
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      authStatusBehavior: async () => {
        await gate.promise;
        if (fail) throw new Error('Account unavailable');
      },
    }));
    const { ui, settings } = await renderSettingsTab({ providerConfigs: { copilot: { enabled: true } } }, runtime);
    try {
      expect((ui.getByRole('button', { name: 'Loading...' }) as HTMLButtonElement).disabled).toBe(true);
      expect(ui.getAllByRole('status').map(status => status.textContent)).toContain('Loading Copilot models…');
    } finally { gate.resolve(); }
    const empty = await ui.findByText(/No Copilot models discovered yet/);
    expect(empty.getAttribute('role')).toBe('status');
    fail = true;
    ui.getByRole('button', { name: 'Discover' }).click();
    const error = await ui.findByText(/Account unavailable/);
    expect(error.getAttribute('role')).toBe('status');
    expect(getCopilotProviderSettings(settings).visibleModels).toEqual([]);
  });

  it('closes an unfinished account connection with the settings view without enabling Copilot', async () => {
    const entered = createDeferred();
    const gate = createDeferred();
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      authStatusBehavior: async () => { entered.resolve(); await gate.promise; }, models: [accountModel],
    }));
    const { ui, settings, dispose } = await renderSettingsTab({}, runtime);
    ui.getByRole('button', { name: 'Connect Copilot' }).click();
    await entered.promise;
    try {
      expect(screen.getByRole('dialog', { name: 'Connect Copilot' })).toBeDefined();
      dispose();
      expect(screen.queryByRole('dialog', { name: 'Connect Copilot' })).toBeNull();
    } finally { gate.resolve(); }
    await waitFor(() => expect(runtime.clients[0].stopped).toBe(1));
    expect(getCopilotProviderSettings(settings).enabled).toBe(false);
  });

  it('checks selected MCP servers when the first usable model is enabled in the picker', async () => {
    const configDirectory = path.join(mockHomeDirectory, '.copilot');
    mkdirSync(configDirectory);
    const configPath = path.join(configDirectory, 'mcp-config.json');
    writeFileSync(configPath, JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://notes.example.test/mcp' } },
    }));
    const initial: Record<string, unknown> = {};
    updateCopilotProviderSettings(initial, {
      enabled: true,
      visibleModels: [],
      discoveredModels: [{
        rawId: 'gpt-5-mini', displayName: 'GPT-5 mini',
        reasoningEfforts: [], supportsReasoning: false, supportsVision: false,
      }],
      resourcesByHost: updateCopilotHostResources(getProviderConfig(initial, 'copilot'), getInstallationKey(), {
        selectedMcpServers: [{ configPath, name: 'notes' }],
      }),
    });
    const { container } = await renderSettingsTab(initial);
    await waitFor(() => expect(within(container).getByText(
      'Check failed: Connect Copilot and enable a model before checking servers. Retry with Check.',
    )).toBeTruthy());

    within(container).getByRole('checkbox', { name: /^GPT-5 mini/ }).click();

    await waitFor(() => expect(within(container).getByText('Connected (0 tools)')).toBeTruthy());
    expect(await checkAccessibility(container)).toHaveNoViolations();
  });

  it('has no accessibility violations', async () => {
    const { container } = await renderSettingsTab();

    expect(await checkAccessibility(container)).toHaveNoViolations();
    expect(screen.queryAllByRole('checkbox').length).toBeGreaterThan(0);
  });
});

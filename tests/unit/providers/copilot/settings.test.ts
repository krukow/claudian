import {
  getProviderConfig,
  setProviderConfig,
} from '@/core/providers/providerConfig';
import type { CopilotDiscoveredModel } from '@/providers/copilot/models';
import {
  DEFAULT_COPILOT_PROVIDER_SETTINGS,
  getCopilotPermissionMode,
  getCopilotProviderSettings,
  getEnabledCopilotModels,
  setCopilotPermissionMode,
  updateCopilotProviderSettings,
} from '@/providers/copilot/settings';

function settingsWithConfig(config: Record<string, unknown>): Record<string, unknown> {
  return { providerConfigs: { copilot: config } };
}

const discoveredModel: CopilotDiscoveredModel = {
  contextWindow: 200_000,
  defaultReasoningEffort: 'medium',
  displayName: 'Claude Sonnet 4.5',
  rawId: 'claude-sonnet-4.5',
  reasoningEfforts: ['low', 'medium', 'high'],
  supportsReasoning: true,
  supportsVision: true,
};

describe('Copilot host permission modes', () => {
  it.each(['ask', 'allow-all', 'judge'] as const)(
    'uses an explicit %s choice only on the computer that chose it',
    (mode) => {
      const settings = settingsWithConfig({ permissionModesByHost: { laptop: mode } });

      expect(getCopilotPermissionMode(settings, 'laptop')).toBe(mode);
      expect(getCopilotPermissionMode(settings, 'desktop')).toBe('ask');
    },
  );

  it.each([undefined, null, true, 1, 'auto', 'on', 'ALLOW-ALL', {}, ['allow-all']])(
    'fails closed for a malformed persisted mode %j',
    (mode) => {
      const settings = settingsWithConfig({
        permissionMode: 'allow-all',
        permissionModesByHost: { laptop: mode },
      });

      expect(getCopilotPermissionMode(settings, 'laptop')).toBe('ask');
      expect(getCopilotPermissionMode(settings, 'desktop')).toBe('ask');
    },
  );

  it('changes one host without dropping other hosts or unknown provider fields', () => {
    const settings = settingsWithConfig({
      futureOption: { keep: true },
      permissionModesByHost: { laptop: 'judge', desktop: 'ask' },
    });

    setCopilotPermissionMode(settings, 'allow-all', 'desktop');
    updateCopilotProviderSettings(settings, { enabled: true });

    expect(getProviderConfig(settings, 'copilot')).toMatchObject({
      enabled: true,
      futureOption: { keep: true },
      permissionModesByHost: { laptop: 'judge', desktop: 'allow-all' },
    });
  });
});

describe('getCopilotProviderSettings', () => {
  it('defaults to disabled with no models when nothing is persisted', () => {
    expect(getCopilotProviderSettings({})).toEqual(DEFAULT_COPILOT_PROVIDER_SETTINGS);
  });

  it('fails closed on every malformed persisted field', () => {
    const settings = settingsWithConfig({
      cliPath: 7,
      cliPathsByHost: 'not-a-map',
      discoveredModels: 'not-an-array',
      enabled: 'true',
      environmentHash: false,
      environmentVariables: ['SECRET=leaked'],
      modelAliases: ['nope'],
      permissionModesByHost: 'not-a-map',
      preferredReasoningByModel: 42,
      resourcesByHost: 'not-a-map',
      visibleModels: { nope: true },
    });

    expect(getCopilotProviderSettings(settings)).toEqual(DEFAULT_COPILOT_PROVIDER_SETTINGS);
  });

  it('only treats a literal true as enabled', () => {
    expect(getCopilotProviderSettings(settingsWithConfig({ enabled: 1 })).enabled).toBe(false);
    expect(getCopilotProviderSettings(settingsWithConfig({ enabled: 'yes' })).enabled).toBe(false);
    expect(getCopilotProviderSettings(settingsWithConfig({ enabled: true })).enabled).toBe(true);
  });

  it('keeps computer-scoped resource references without copying server configuration', () => {
    const settings = settingsWithConfig({
      resourcesByHost: {
        laptop: {
          additionalMcpConfigPaths: [' /config/tools.json ', '/config/tools.json'],
          additionalSkillRoots: ['/skills'],
          selectedMcpServers: [{
            configPath: '/config/tools.json',
            name: 'notes',
            command: 'not-a-persisted-field',
            env: { TOKEN: 'not-a-persisted-field' },
          }],
          selectedSkillPaths: ['/skills/summary/SKILL.md'],
        },
        desktop: {
          selectedMcpServers: [{ configPath: 'C:\\Tools\\mcp.json', name: 'search' }],
        },
      },
    });

    expect(getCopilotProviderSettings(settings)).toHaveProperty('resourcesByHost', {
      laptop: {
        additionalMcpConfigPaths: ['/config/tools.json'],
        additionalSkillRoots: ['/skills'],
        rememberMcpSignIns: true,
        selectedMcpServers: [{ configPath: '/config/tools.json', name: 'notes' }],
        selectedSkillPaths: ['/skills/summary/SKILL.md'],
      },
      desktop: {
        additionalMcpConfigPaths: [],
        additionalSkillRoots: [],
        rememberMcpSignIns: true,
        selectedMcpServers: [{ configPath: 'C:\\Tools\\mcp.json', name: 'search' }],
        selectedSkillPaths: [],
      },
    });
  });

  it('keeps explicit selections and aliases while unavailable', () => {
    const providerSettings = getCopilotProviderSettings(settingsWithConfig({
      discoveredModels: [discoveredModel],
      modelAliases: { 'claude-sonnet-4.5': 'Sonnet', 'retired-model': 'Ghost' },
      visibleModels: ['claude-sonnet-4.5', 'retired-model'],
    }));

    expect(providerSettings.visibleModels).toEqual(['claude-sonnet-4.5', 'retired-model']);
    expect(providerSettings.modelAliases).toEqual({ 'claude-sonnet-4.5': 'Sonnet', 'retired-model': 'Ghost' });
  });

  it('keeps a model an existing selection still points at', () => {
    const providerSettings = getCopilotProviderSettings({
      model: 'copilot/legacy-model',
      providerConfigs: { copilot: { visibleModels: ['legacy-model'] } },
    });

    expect(providerSettings.visibleModels).toEqual(['legacy-model']);
  });

  it('rejects a stored reasoning effort the model does not advertise', () => {
    const providerSettings = getCopilotProviderSettings(settingsWithConfig({
      discoveredModels: [discoveredModel],
      preferredReasoningByModel: {
        'claude-sonnet-4.5': 'xhigh',
        'unknown-model': 'high',
      },
    }));

    expect(providerSettings.preferredReasoningByModel).toEqual({});
  });

  it('keeps a stored reasoning effort the model advertises', () => {
    const providerSettings = getCopilotProviderSettings(settingsWithConfig({
      discoveredModels: [discoveredModel],
      preferredReasoningByModel: { 'claude-sonnet-4.5': 'high' },
    }));

    expect(providerSettings.preferredReasoningByModel).toEqual({
      'claude-sonnet-4.5': 'high',
    });
  });

  it('accepts model selection ids for enabled models and aliases', () => {
    const providerSettings = getCopilotProviderSettings(settingsWithConfig({
      discoveredModels: [discoveredModel],
      modelAliases: { 'copilot/claude-sonnet-4.5': 'Sonnet' },
      visibleModels: ['copilot/claude-sonnet-4.5'],
    }));

    expect(providerSettings.visibleModels).toEqual(['claude-sonnet-4.5']);
    expect(providerSettings.modelAliases).toEqual({ 'claude-sonnet-4.5': 'Sonnet' });
  });
});

/**
 * Only the runtime and model foundation is written through this module, while the
 * provider's persisted configuration is one object shared with every layer built on it.
 * A write that replaced that object would discard whatever another layer — or a newer
 * Claudian than the one the vault is opened with — had persisted beside these fields.
 */
describe('updateCopilotProviderSettings against configuration it does not own', () => {
  it('keeps a field it does not know about', () => {
    const settings: Record<string, unknown> = {};
    setProviderConfig(settings, 'copilot', { permissionMode: 'ask' });

    updateCopilotProviderSettings(settings, { enabled: true });

    expect(getProviderConfig(settings, 'copilot')).toMatchObject({
      enabled: true,
      permissionMode: 'ask',
    });
  });

  it('preserves other computers resource selections when settings change', () => {
    const settings = settingsWithConfig({
      futureOption: { keep: true },
      resourcesByHost: {
        desktop: {
          selectedMcpServers: [{ configPath: 'C:\\Tools\\mcp.json', name: 'search' }],
        },
      },
    });
    updateCopilotProviderSettings(settings, {
      resourcesByHost: {
        ...getCopilotProviderSettings(settings).resourcesByHost,
        laptop: {
          additionalMcpConfigPaths: [],
          additionalSkillRoots: [],
          rememberMcpSignIns: true,
          selectedMcpServers: [],
          selectedSkillPaths: ['/skills/summary/SKILL.md'],
        },
      },
    });
    updateCopilotProviderSettings(settings, { enabled: true });

    expect(getProviderConfig(settings, 'copilot')).toMatchObject({
      enabled: true,
      futureOption: { keep: true },
      resourcesByHost: {
        desktop: {
          selectedMcpServers: [{ configPath: 'C:\\Tools\\mcp.json', name: 'search' }],
        },
        laptop: {
          selectedSkillPaths: ['/skills/summary/SKILL.md'],
        },
      },
    });
  });

  it('writes its own fields over the persisted ones', () => {
    const settings: Record<string, unknown> = {};
    setProviderConfig(settings, 'copilot', {
      environmentVariables: 'LANG=C',
      permissionMode: 'ask',
    });

    updateCopilotProviderSettings(settings, { environmentVariables: 'LANG=en_US.UTF-8' });

    expect(getProviderConfig(settings, 'copilot')).toMatchObject({
      environmentVariables: 'LANG=en_US.UTF-8',
      permissionMode: 'ask',
    });
  });
});

describe('updateCopilotProviderSettings', () => {
  it('writes a bare cliPath into the current host scope', () => {
    const settings: Record<string, unknown> = {};

    const updated = updateCopilotProviderSettings(settings, { cliPath: '/usr/local/bin/copilot' });

    expect(updated.cliPath).toBe('');
    expect(Object.values(updated.cliPathsByHost)).toEqual(['/usr/local/bin/copilot']);
    expect(getCopilotProviderSettings(settings).cliPathsByHost).toEqual(updated.cliPathsByHost);
  });

  it('clears the host CLI path when an empty value is written', () => {
    const settings: Record<string, unknown> = {};
    updateCopilotProviderSettings(settings, { cliPath: '/usr/local/bin/copilot' });

    const updated = updateCopilotProviderSettings(settings, { cliPath: '  ' });

    expect(updated.cliPathsByHost).toEqual({});
  });

  it('does not re-enable a legacy CLI path when replacing the host-specific map', () => {
    const settings = settingsWithConfig({ cliPath: '/obsolete/copilot' });
    const updated = updateCopilotProviderSettings(settings, { cliPathsByHost: {} });
    expect(updated.cliPath).toBe('');
  });

  it('does not offer an unavailable model or forget its preferences', () => {
    const settings: Record<string, unknown> = {};
    updateCopilotProviderSettings(settings, {
      discoveredModels: [discoveredModel],
      modelAliases: { 'claude-sonnet-4.5': 'sonnet' },
      preferredReasoningByModel: { 'claude-sonnet-4.5': 'high' },
      visibleModels: ['claude-sonnet-4.5'],
    });

    const updated = updateCopilotProviderSettings(settings, {
      discoveredModels: [{ ...discoveredModel, rawId: 'gpt-5' }],
    });

    expect(getEnabledCopilotModels(updated)).toEqual([]);
    expect(updated.visibleModels).toEqual(['claude-sonnet-4.5']);
    expect(updated.modelAliases).toEqual({ 'claude-sonnet-4.5': 'sonnet' });
    expect(updated.preferredReasoningByModel).toEqual({ 'claude-sonnet-4.5': 'high' });
  });

  /**
   * An empty catalog means the fingerprint changed and rediscovery has not run yet.
   * Dropping the selection there would discard work the user did, so it is kept until a
   * catalog exists that can say the model is gone for good.
   */
  it('keeps the selection while the catalog is empty', () => {
    const settings: Record<string, unknown> = {};
    updateCopilotProviderSettings(settings, {
      discoveredModels: [discoveredModel],
      modelAliases: { 'claude-sonnet-4.5': 'sonnet' },
      preferredReasoningByModel: { 'claude-sonnet-4.5': 'high' },
      visibleModels: ['claude-sonnet-4.5'],
    });

    const cleared = updateCopilotProviderSettings(settings, { discoveredModels: [] });

    expect(cleared.visibleModels).toEqual(['claude-sonnet-4.5']);
    expect(cleared.modelAliases).toEqual({ 'claude-sonnet-4.5': 'sonnet' });
    expect(cleared.preferredReasoningByModel).toEqual({ 'claude-sonnet-4.5': 'high' });

    const rediscovered = updateCopilotProviderSettings(settings, {
      discoveredModels: [discoveredModel],
    });

    expect(rediscovered.visibleModels).toEqual(['claude-sonnet-4.5']);
    expect(rediscovered.modelAliases).toEqual({ 'claude-sonnet-4.5': 'sonnet' });
    expect(rediscovered.preferredReasoningByModel).toEqual({ 'claude-sonnet-4.5': 'high' });
  });

  it('contributes no selectable model while the catalog is empty', () => {
    const settings: Record<string, unknown> = {};
    updateCopilotProviderSettings(settings, {
      discoveredModels: [discoveredModel],
      visibleModels: ['claude-sonnet-4.5'],
    });
    updateCopilotProviderSettings(settings, { discoveredModels: [] });

    expect(getEnabledCopilotModels(getCopilotProviderSettings(settings))).toEqual([]);
  });

  it('persists a normalized round trip', () => {
    const settings: Record<string, unknown> = {};

    updateCopilotProviderSettings(settings, {
      discoveredModels: [discoveredModel],
      enabled: true,
      preferredReasoningByModel: { 'claude-sonnet-4.5': 'low' },
      visibleModels: ['claude-sonnet-4.5'],
    });

    expect(getCopilotProviderSettings(settings)).toMatchObject({
      enabled: true,
      preferredReasoningByModel: { 'claude-sonnet-4.5': 'low' },
      visibleModels: ['claude-sonnet-4.5'],
    });
  });
});

describe('getEnabledCopilotModels', () => {
  it('returns only enabled models in the order the user arranged them', () => {
    const settings: Record<string, unknown> = {};
    updateCopilotProviderSettings(settings, {
      discoveredModels: [
        discoveredModel,
        { ...discoveredModel, displayName: 'GPT-5', rawId: 'gpt-5' },
      ],
      visibleModels: ['gpt-5', 'claude-sonnet-4.5'],
    });

    expect(
      getEnabledCopilotModels(getCopilotProviderSettings(settings)).map(model => model.rawId),
    ).toEqual(['gpt-5', 'claude-sonnet-4.5']);
  });

  it('contributes no models when nothing is explicitly enabled', () => {
    const settings: Record<string, unknown> = {};
    updateCopilotProviderSettings(settings, { discoveredModels: [discoveredModel] });

    expect(getEnabledCopilotModels(getCopilotProviderSettings(settings))).toEqual([]);
  });
});

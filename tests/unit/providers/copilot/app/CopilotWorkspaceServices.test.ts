import '@/providers';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { createCopilotWorkspaceServices } from '@/providers/copilot/app/CopilotWorkspaceServices';
import { computeCopilotEnvironmentHash } from '@/providers/copilot/env/CopilotSettingsReconciler';
import type { CopilotDiscoveredModel } from '@/providers/copilot/models';
import type { CopilotModelDiscoveryResult } from '@/providers/copilot/runtime/CopilotModelDiscoveryService';
import { getCopilotProviderSettings, updateCopilotProviderSettings } from '@/providers/copilot/settings';

import { createDeferred } from '../sdk/FakeCopilotSDKRuntime';

const MODEL: CopilotDiscoveredModel = {
  rawId: 'gpt-5', displayName: 'GPT-5', contextWindow: 200_000,
  reasoningEfforts: ['low', 'high'], supportsReasoning: true, supportsVision: false,
};

async function setup(discoverModels: () => Promise<CopilotModelDiscoveryResult>, enabled = true) {
  const { host, lifecycle, settingsStorage } = await createProviderHostFixture();
  await host.mutateSettings(settings => { updateCopilotProviderSettings(settings, { enabled }); });
  const workspace = createCopilotWorkspaceServices(host, { modelDiscoveryService: { discoverModels } });
  onTestFinished(() => workspace.dispose?.());
  return { catalog: workspace.modelCatalog, host, lifecycle, settingsStorage };
}

describe('Copilot workspace model catalog', () => {
  it('does not discover on behalf of a disabled provider', async () => {
    const discover = vi.fn(async () => ({ kind: 'loaded' as const, models: [MODEL] }));
    const { catalog } = await setup(discover, false);
    expect(await catalog.refresh({ force: true })).toEqual({ changed: false });
    expect(discover).not.toHaveBeenCalled();
  });

  it('keeps discovery separate from selection and persists only selected metadata', async () => {
    const other = { ...MODEL, rawId: 'other' };
    const { catalog, host, settingsStorage } = await setup(async () => ({ kind: 'loaded', models: [MODEL, other] }));
    expect(await catalog.refresh()).toMatchObject({ changed: true });
    expect(catalog.getSnapshot()).toMatchObject({
      status: 'ready', discoveredCount: 2, selectedIds: [], defaultModelId: null,
      models: [expect.objectContaining({ description: '200K context | reasoning: low, high' }), expect.anything()],
    });
    expect(getCopilotProviderSettings(host.settings).environmentHash).toBe(computeCopilotEnvironmentHash(host.settings));
    await catalog.changeSelection({ type: 'set', modelId: MODEL.rawId, selected: true });
    await catalog.setAlias(MODEL.rawId, 'My model');
    const reloaded = getCopilotProviderSettings(await settingsStorage.load());
    expect(reloaded).toMatchObject({ visibleModels: ['gpt-5'], discoveredModels: [MODEL], modelAliases: { 'gpt-5': 'My model' } });
    expect(catalog.getSnapshot().discoveredCount).toBe(2);
  });

  it('publishes metadata changes but neither unchanged nor failed discoveries', async () => {
    let result: CopilotModelDiscoveryResult = { kind: 'loaded', models: [MODEL] };
    const { catalog } = await setup(async () => result);
    await catalog.refresh();
    expect(await catalog.refresh({ force: true })).toEqual({ changed: false });
    result = { kind: 'loaded', models: [{ ...MODEL, contextWindow: 400_000 }] };
    expect(await catalog.refresh({ force: true })).toMatchObject({ changed: true });
    result = { kind: 'failed', message: 'Not signed in' };
    await catalog.refresh({ force: true });
    expect(catalog.getSnapshot()).toMatchObject({
      status: 'failed', error: 'Not signed in', models: [{ id: 'gpt-5', description: '400K context | reasoning: low, high' }],
    });
  });

  it.each(['runtime edit', 'runtime generation', 'unrelated edit'] as const)(
    'checks the queued %s at the serialized publication boundary', async change => {
      const read = createDeferred();
      const release = createDeferred();
      const { catalog, host, lifecycle } = await setup(async () => {
        read.resolve();
        await release.promise;
        return { kind: 'loaded', models: [MODEL] };
      });
      const pending = catalog.refresh();
      await read.promise;
      const edit = host.mutateSettings(async settings => {
        if (change === 'runtime edit') updateCopilotProviderSettings(settings, { cliPath: '/another/copilot' });
        if (change === 'runtime generation') await lifecycle.runTransition(['copilot'], async () => {});
        if (change === 'unrelated edit') settings.userName = 'Ada';
      });
      release.resolve();
      await edit;
      expect((await pending).changed).toBe(change === 'unrelated edit');
      expect(getCopilotProviderSettings(host.settings).discoveredModels).toEqual(change === 'unrelated edit' ? [MODEL] : []);
    },
  );

  it('discards a superseded discovery even when the new one finishes first', async () => {
    const release = createDeferred();
    const read = createDeferred();
    let generation = 0;
    const { catalog, host } = await setup(async () => {
      if (++generation === 1) {
        read.resolve();
        await release.promise;
        return { kind: 'loaded', models: [{ ...MODEL, displayName: 'Old' }] };
      }
      return { kind: 'loaded', models: [MODEL] };
    });
    const old = catalog.refresh();
    await read.promise;
    catalog.markStale();
    const current = await catalog.refresh({ force: true });
    release.resolve();
    expect((await old).changed).toBe(false);
    expect(current.changed).toBe(true);
    expect(getCopilotProviderSettings(host.settings).discoveredModels).toEqual([MODEL]);
  });
});

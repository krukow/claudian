import '@/providers';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { createCopilotWorkspaceServices } from '@/providers/copilot/app/CopilotWorkspaceServices';
import { computeCopilotEnvironmentHash } from '@/providers/copilot/env/CopilotSettingsReconciler';
import type { CopilotDiscoveredModel } from '@/providers/copilot/models';
import type { CopilotModelDiscoveryResult } from '@/providers/copilot/runtime/CopilotModelDiscoveryService';
import { getCopilotProviderSettings, updateCopilotProviderSettings } from '@/providers/copilot/settings';

import { createDeferred, FakeCopilotSdkClient, FakeCopilotSDKRuntime } from '../sdk/FakeCopilotSDKRuntime';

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
  it.each(['missing CLI', 'signed out', 'forced release', 'failed release'] as const)(
    'lets only an unreleased client veto a runtime fix after %s', async mode => {
      const entered = createDeferred();
      const finish = createDeferred();
      const stale = createDeferred();
      const stopError = new Error('Could not disconnect');
      const forceError = new Error('Could not terminate CLI');
      const client = new FakeCopilotSdkClient({
        authStatusBehavior: async () => { entered.resolve(); await finish.promise; },
        authStatus: { isAuthenticated: false, statusMessage: 'Signed out' },
        stopBehavior: async () => { if (mode !== 'signed out') throw stopError; },
        forceStopBehavior: async () => { if (mode === 'failed release') throw forceError; },
      });
      const runtime = new FakeCopilotSDKRuntime(async () => {
        if (mode === 'missing CLI') { entered.resolve(); await finish.promise; throw new Error('ENOENT: copilot'); }
        return client;
      });
      const { host } = await createProviderHostFixture({
        settings: { providerConfigs: { copilot: { enabled: true } } },
        overrides: { getResolvedProviderCliPath: async () => '/test/copilot' },
      });
      const workspace = createCopilotWorkspaceServices(host, { runtime });
      onTestFinished(() => workspace.dispose?.());
      const catalog = workspace.modelCatalog;
      catalog.observe(() => { if (catalog.getSnapshot().stale) stale.resolve(); });
      const read = catalog.refresh();
      await entered.promise;
      const change = Promise.allSettled([host.applyProviderRuntimeSettings(['copilot'], settings => {
        updateCopilotProviderSettings(settings, { enabled: false });
      })]);
      await stale.promise;
      finish.resolve();
      const releaseFailure = { cause: { errors: [
        expect.objectContaining({ message: expect.stringContaining('Signed out') }), stopError, forceError,
      ] } };
      expect(await change).toMatchObject([mode === 'failed release'
        ? { status: 'rejected', reason: { errors: [releaseFailure] } }
        : { status: 'fulfilled' }]);
      expect(getCopilotProviderSettings(host.settings).enabled).toBe(mode === 'failed release');
      expect(await read).toEqual({ changed: false });
    });

  it('drains native authentication and shutdown before disabling, without admitting another listing', async () => {
    const authenticating = createDeferred();
    const authenticated = createDeferred();
    const fenced = createDeferred();
    const events: string[] = [];
    const client = new FakeCopilotSdkClient({
      authStatusBehavior: async () => { authenticating.resolve(); await authenticated.promise; },
      stopBehavior: async () => { events.push('released'); },
    });
    client.listModels = async () => { events.push('listed'); return []; };
    const { host } = await createProviderHostFixture({
      settings: { providerConfigs: { copilot: { enabled: true } } },
      overrides: { getResolvedProviderCliPath: async () => '/test/copilot' },
    });
    const workspace = createCopilotWorkspaceServices(host, { runtime: new FakeCopilotSDKRuntime(() => client) });
    onTestFinished(() => workspace.dispose?.());
    const catalog = workspace.modelCatalog;
    catalog.observe(() => { if (catalog.getSnapshot().stale) fenced.resolve(); });
    const discovering = catalog.refresh();
    await authenticating.promise;
    const disable = host.runProviderExecutionTransition(['copilot'], () => host.mutateSettings(settings => {
      events.push('disabled');
      updateCopilotProviderSettings(settings, { enabled: false });
    }));
    await fenced.promise;
    const queued = catalog.refresh({ force: true });
    authenticated.resolve();
    await disable;
    expect(await Promise.all([discovering, queued])).toEqual([{ changed: false }, { changed: false }]);
    expect(events).toEqual(['released', 'disabled']);
  });

  it('does not discover on behalf of a disabled provider', async () => {
    const discover = vi.fn(async () => ({ kind: 'loaded' as const, models: [MODEL] }));
    const { catalog } = await setup(discover, false);
    expect(await catalog.refresh({ force: true })).toEqual({ changed: false });
    expect(discover).not.toHaveBeenCalled();
  });

  it.each(['first connection', 'older refresh', 'new runtime'] as const)('reports confirmed catalog freshness for %s', async scenario => {
    const priorRefresh = scenario === 'older refresh';
    const { host } = await createProviderHostFixture({
      settings: { providerConfigs: { copilot: { enabled: priorRefresh } } },
      overrides: { getResolvedProviderCliPath: async () => '/test/copilot' },
    });
    const savingSeed = createDeferred();
    const releaseSeed = createDeferred();
    const begin = host.beginFutureChatModelSelection;
    vi.spyOn(host, 'beginFutureChatModelSelection').mockImplementation(selection => {
      const commit = begin(selection);
      return async stillValid => {
        savingSeed.resolve();
        await releaseSeed.promise;
        const selected = await commit(stillValid);
        if (scenario === 'new runtime') await host.runProviderExecutionTransition(['copilot'], async () => {});
        return selected;
      };
    });
    const earlier = createDeferred<CopilotModelDiscoveryResult>();
    const discoverModels = vi.fn(() => earlier.promise);
    const workspace = createCopilotWorkspaceServices(host, {
      modelDiscoveryService: { discoverModels },
      runtime: new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({ models: [{
        id: 'confirmed', name: 'Confirmed', capabilities: { supports: { vision: false, reasoningEffort: false } },
      }] })),
    });
    onTestFinished(() => workspace.dispose?.());
    const catalog = workspace.modelCatalog;
    const pending = priorRefresh ? catalog.refresh() : undefined;
    await workspace.connection.connect();
    const confirmation = workspace.connection.confirmModel('confirmed');
    await savingSeed.promise;
    try {
      // The confirmed catalog is committed, but the separate future-tab write has not finished.
      earlier.resolve({ kind: 'loaded', models: [MODEL] });
      await pending;
    } finally {
      releaseSeed.resolve();
    }
    await confirmation;
    expect(workspace.connection.state.phase).toBe('connected');
    const expectedState = scenario === 'new runtime' ? { status: 'idle', stale: true } : { status: 'ready', stale: false };
    expect(catalog.getSnapshot()).toMatchObject({ ...expectedState, defaultModelId: 'confirmed', models: [{ id: 'confirmed' }] });
    if (scenario !== 'new runtime') await catalog.refresh();
    expect(discoverModels).toHaveBeenCalledTimes(priorRefresh ? 1 : 0);
  });

  it('refuses the transition if a cancelled native listing cannot release its client', async () => {
    const listing = createDeferred();
    const answer = createDeferred<[]>();
    const stop = new Error('stop failed');
    const force = new Error('force failed');
    const client = new FakeCopilotSdkClient({
      stopBehavior: async () => { throw stop; }, forceStopBehavior: async () => { throw force; },
    });
    client.listModels = () => { listing.resolve(); return answer.promise; };
    const { host } = await createProviderHostFixture({
      settings: { providerConfigs: { copilot: { enabled: true } } },
      overrides: { getResolvedProviderCliPath: async () => '/test/copilot' },
    });
    const workspace = createCopilotWorkspaceServices(host, { runtime: new FakeCopilotSDKRuntime(() => client) });
    onTestFinished(() => workspace.dispose?.());
    const refresh = workspace.modelCatalog.refresh();
    await listing.promise;
    const mutation = vi.fn(async () => {});
    try {
      await expect(host.runProviderExecutionTransition(['copilot'], mutation)).rejects.toMatchObject({
        errors: [expect.objectContaining({ errors: [stop, force] })],
      });
    } finally {
      answer.resolve([]);
    }
    expect(await refresh).toEqual({ changed: false });
    expect(mutation).not.toHaveBeenCalled();
    expect(client.stopped).toBe(1);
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
      const queuedWrite = createDeferred();
      const write = host.mutateSettingsConditionally.bind(host);
      vi.spyOn(host, 'mutateSettingsConditionally').mockImplementation(mutate => {
        const commit = write(mutate);
        queuedWrite.resolve();
        return commit;
      });
      const edit = host.mutateSettings(async settings => {
        // This transaction holds the settings queue while the catalog's conditional write waits behind it.
        await queuedWrite.promise;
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

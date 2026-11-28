import '@/providers';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { resolveNewConversationModel } from '@/core/providers/conversationModel';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ClaudianSettings } from '@/core/types';
import {
  CopilotConnectionCoordinator,
  type CopilotConnectionState,
} from '@/providers/copilot/app/CopilotConnectionCoordinator';
import { getCopilotProviderSettings, updateCopilotProviderSettings } from '@/providers/copilot/settings';

import { createDeferred, FakeCopilotSdkClient, FakeCopilotSDKRuntime } from '../sdk/FakeCopilotSDKRuntime';

const MODEL = {
  capabilities: {
    limits: { max_context_window_tokens: 128_000 },
    supports: { reasoningEffort: false, vision: false },
  },
  id: 'gpt-5-mini',
  name: 'GPT-5 mini',
};

async function createHost(onSave: (settings: ClaudianSettings) => void = () => {}): Promise<ProviderHost> {
  const { host } = await createProviderHostFixture({ beforePersist: onSave,
    overrides: { getResolvedProviderCliPath: async () => '/usr/local/bin/copilot' },
  });
  return host;
}

describe('CopilotConnectionCoordinator', () => {
  it('uses existing sign-in, discovers models, and waits for model confirmation', async () => {
    const host = await createHost();
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      models: [
        MODEL,
        {
          ...MODEL, id: 'blocked-model', name: 'Blocked',
          policy: { state: 'disabled', terms: '' },
        },
      ],
    }));
    const connection = new CopilotConnectionCoordinator(host, {
      login: { signIn: async () => { throw new Error('Existing sign-in must not launch OAuth.'); } },
      runtime,
    });
    try {
      await connection.connect();

      expect(connection.state).toMatchObject({
        phase: 'choose-model',
        models: [{ rawId: 'gpt-5-mini', displayName: 'GPT-5 mini' }],
        recommendedModel: 'gpt-5-mini',
      });
      expect(getCopilotProviderSettings(host.settings).enabled).toBe(false);
      expect(getCopilotProviderSettings(host.settings).visibleModels).toEqual([]);

      await connection.confirmModel('gpt-5-mini');

      expect(connection.state).toMatchObject({ phase: 'connected', model: 'gpt-5-mini' });
      expect(getCopilotProviderSettings(host.settings)).toMatchObject({
        enabled: true,
        visibleModels: ['gpt-5-mini'],
      });
      expect(runtime.clients.every(client => client.stopped === 1)).toBe(true);
    } finally {
      await connection.dispose();
    }
  });

  it('makes the confirmed model the durable new-chat choice without replacing Claude settings', async () => {
    let saved = '';
    const host = await createHost(settings => { saved = JSON.stringify(settings); });
    await host.mutateSettings(settings => { settings.settingsProvider = 'claude'; settings.model = 'opus'; });
    const connection = new CopilotConnectionCoordinator(host, {
      login: { signIn: async () => {} },
      runtime: new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({ models: [MODEL] })),
    });
    await connection.connect();
    await connection.confirmModel('gpt-5-mini');

    expect(connection.state.phase).toBe('connected');
    expect(resolveNewConversationModel(host.settings)).toEqual({
      model: 'copilot/gpt-5-mini', providerId: 'copilot', source: 'last-selected',
    });
    expect(resolveNewConversationModel(JSON.parse(saved))).toEqual({
      model: 'copilot/gpt-5-mini', providerId: 'copilot', source: 'last-selected',
    });
    expect(host.settings.settingsProvider).toBe('claude');
    expect(host.settings.model).toBe('opus');
    await connection.dispose();
  });

  it('signs in only when needed and verifies the resulting authentication before discovery', async () => {
    const host = await createHost();
    let authenticated = false;
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      authStatus: { isAuthenticated: authenticated },
      models: [MODEL],
    }));
    let signedInHome: string | undefined;
    const connection = new CopilotConnectionCoordinator(host, {
      login: {
        signIn: async identity => {
          signedInHome = identity.baseDirectory;
          authenticated = true;
        },
      },
      runtime,
    });
    await connection.connect();

    expect(connection.state.phase).toBe('choose-model');
    expect(signedInHome).toBe(runtime.clientOptions[0].environment.COPILOT_HOME);
    expect(runtime.clientOptions.every(options => options.baseDirectory === signedInHome)).toBe(true);
    expect(getCopilotProviderSettings(host.settings).enabled).toBe(false);
    await connection.dispose();
  });

  it('does not treat login process success as authenticated without a fresh SDK check', async () => {
    const connection = new CopilotConnectionCoordinator(await createHost(), {
      login: { signIn: async () => {} },
      runtime: new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
        authStatus: { isAuthenticated: false },
        models: [MODEL],
      })),
    });
    await connection.connect();

    expect(connection.state).toMatchObject({ phase: 'error' });
    await connection.dispose();
  });

  it('cancels browser sign-in and permits a later retry without losing existing settings', async () => {
    const host = await createHost();
    const loginStarted = createDeferred();
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      authStatus: { isAuthenticated: false }, models: [MODEL],
    }));
    const connection = new CopilotConnectionCoordinator(host, {
      login: {
        signIn: async (_identity, signal) => {
          loginStarted.resolve();
          await new Promise<void>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      },
      runtime,
    });
    const connecting = connection.connect();
    await loginStarted.promise;
    await connection.cancel();
    await connecting;

    expect(connection.state.phase).toBe('idle');
    expect(getCopilotProviderSettings(host.settings).visibleModels).toEqual([]);
    expect(runtime.clients.every(client => client.stopped === 1)).toBe(true);
    await connection.dispose();
  });

  it.each(['CLI path', 'runtime generation'])('rejects catalog confirmation after a change to the %s', async change => {
    const host = await createHost();
    const connection = new CopilotConnectionCoordinator(host, {
      login: { signIn: async () => {} },
      runtime: new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({ models: [MODEL] })),
    });

    await connection.connect();
    if (change === 'CLI path') {
      await host.mutateSettings(settings => { updateCopilotProviderSettings(settings, { cliPath: '/another/copilot' }); });
    } else {
      await host.runProviderExecutionTransition(['copilot'], async () => {});
    }
    await connection.confirmModel(MODEL.id);

    expect(connection.state).toMatchObject({
      message: expect.stringContaining('settings changed'),
      phase: 'error',
    });
    expect(getCopilotProviderSettings(host.settings).visibleModels).toEqual([]);
    await connection.dispose();
  });

  it.each(['cancelled', 'superseded', 'superseded before save starts'] as const)('does not seed a %s confirmation', async reason => {
    const entered = createDeferred();
    const release = createDeferred();
    const host = await createHost(async () => { entered.resolve(); await release.promise; });
    const connection = new CopilotConnectionCoordinator(host, {
      login: { signIn: async () => {} },
      runtime: new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({ models: [MODEL] })),
    });
    await connection.connect();
    const confirmation = connection.confirmModel(MODEL.id);
    if (reason !== 'superseded before save starts') await entered.promise;
    const other = { providerId: 'claude', model: 'opus' };
    const replacement = reason === 'cancelled'
      ? connection.cancel() : host.beginFutureChatModelSelection(other)(() => true);
    release.resolve();
    await Promise.all([replacement, confirmation]);
    expect(host.settings.lastSelectedChatModel).toEqual(reason === 'cancelled' ? null : other);
    expect(getCopilotProviderSettings(host.settings).enabled).toBe(true);
    await connection.dispose();
  });

  it('starts a new connection when reopened while cancellation is draining', async () => {
    const entered = createDeferred();
    const release = createDeferred();
    let authenticated = false;
    const connection = new CopilotConnectionCoordinator(await createHost(), {
      login: {
        signIn: async () => {
          entered.resolve();
          await release.promise;
        },
      },
      runtime: new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
        authStatus: { isAuthenticated: authenticated }, models: [MODEL],
      })),
    });
    const first = connection.connect();
    await entered.promise;
    const cancelled = connection.cancel();
    authenticated = true;
    const second = connection.connect();
    release.resolve();
    await Promise.all([first, cancelled, second]);

    expect(connection.state.phase).toBe('choose-model');
    await connection.dispose();
  });

  it('cancels a queued reconnect when its new window is dismissed as well', async () => {
    const entered = createDeferred();
    const release = createDeferred();
    const prompts: string[] = [];
    const connection = new CopilotConnectionCoordinator(await createHost(), {
      login: {
        signIn: async () => {
          prompts.push('browser sign-in');
          entered.resolve();
          await release.promise;
        },
      },
      runtime: new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
        authStatus: { isAuthenticated: false }, models: [MODEL],
      })),
    });
    const first = connection.connect();
    await entered.promise;
    const firstCancellation = connection.cancel();
    const reopened = connection.connect();
    const secondCancellation = connection.cancel();
    release.resolve();
    await Promise.all([first, firstCancellation, reopened, secondCancellation]);

    expect(prompts).toEqual(['browser sign-in']);
    expect(connection.state.phase).toBe('idle');
    await connection.dispose();
  });

  it('reopens during catalog cleanup without exposing the completed browser login URL', async () => {
    const entered = createDeferred();
    const release = createDeferred();
    let authenticated = false;
    let heldCatalog = false;
    const runtime = new FakeCopilotSDKRuntime(() => {
      const client = new FakeCopilotSdkClient({
        authStatus: { isAuthenticated: authenticated }, models: [MODEL],
      });
      client.listModels = async () => {
        if (!heldCatalog) {
          heldCatalog = true;
          entered.resolve();
          await release.promise;
        }
        return [MODEL];
      };
      return client;
    });
    const connection = new CopilotConnectionCoordinator(await createHost(), {
      login: {
        signIn: async (_identity, _signal, onAuthorizationUrl) => {
          onAuthorizationUrl?.('https://github.com/login/oauth/authorize?state=synthetic');
          authenticated = true;
        },
      },
      runtime,
    });
    const first = connection.connect();
    await entered.promise;
    const cancelling = connection.cancel();
    const reopened = connection.connect();
    const states: CopilotConnectionState[] = [];
    const unsubscribe = connection.subscribe(state => { states.push(state); });
    try {
      expect(states).toEqual([{ phase: 'discovering' }]);
      release.resolve();
      await Promise.all([first, cancelling, reopened]);

      expect(states.map(state => state.phase))
        .toEqual(['discovering', 'idle', 'checking', 'discovering', 'choose-model']);
      expect(states.some(state => 'authorizationUrl' in state)).toBe(false);
      expect(connection.state).toMatchObject({ phase: 'choose-model' });
      expect(runtime.clients.every(client => client.stopped === 1)).toBe(true);
    } finally {
      release.resolve();
      unsubscribe();
      await connection.dispose();
    }
  });
});

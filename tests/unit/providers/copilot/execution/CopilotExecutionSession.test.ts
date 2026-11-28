import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { AuxiliarySessionController } from '@/core/auxiliary/AuxiliarySessionController';
import type {
  ProviderApprovalInteractionRequest,
  ProviderExecutionEvent,
  ProviderExecutionRequest,
  ProviderExecutionSession,
  ProviderInteractionPort,
  ProviderQuestionInteractionRequest,
  ProviderSessionConfig,
  ProviderToolPolicy,
} from '@/core/execution';
import { ProviderExecutionLifecycleRegistry } from '@/core/execution';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { CopilotExecutionBackend } from '@/providers/copilot/execution/CopilotExecutionBackend';
import {
  CopilotRuntimeError,
  toCopilotSendError,
} from '@/providers/copilot/sdk/CopilotRuntimeError';
import type {
  CopilotSdkEvent,
  CopilotSdkPermissionRequest,
  CopilotSdkPermissionResult,
  CopilotSdkUserInputRequest,
} from '@/providers/copilot/sdk/CopilotSDKPort';
import {
  type CopilotPermissionMode,
  setCopilotPermissionMode,
  updateCopilotProviderSettings,
} from '@/providers/copilot/settings';

import {
  createDeferred,
  type Deferred,
  FakeCopilotSdkClient,
  FakeCopilotSDKRuntime,
  type FakeCopilotSdkSession,
} from '../sdk/FakeCopilotSDKRuntime';

const VAULT_PATH = '/vault';
let mockHomeDirectory = '/synthetic-copilot-home';

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof os>(),
  homedir: () => mockHomeDirectory,
}));

let testHost: ProviderRuntimeHost;
let settings: Record<string, unknown>;

beforeEach(async () => {
  const fixture = await createProviderHostFixture({
    overrides: { getResolvedProviderCliPath: async () => '/usr/local/bin/copilot', workingDirectory: VAULT_PATH },
  });
  testHost = fixture.host.getRuntimeHost('copilot');
  settings = fixture.settings;
  updateCopilotProviderSettings(settings, {
    discoveredModels: [{
      contextWindow: 200_000,
      displayName: 'GPT-5',
      rawId: 'gpt-5',
      reasoningEfforts: ['low', 'high'],
      supportsReasoning: true,
      supportsVision: false,
    }],
    enabled: true,
    visibleModels: ['gpt-5'],
  });
});

function createSessionConfig(
  overrides: Partial<ProviderSessionConfig> = {},
): ProviderSessionConfig {
  const interactionPort: ProviderInteractionPort = {
    askUserQuestion: async request => ({ answers: {}, interactionId: request.interactionId }),
    dismissInteraction: () => {},
    requestApproval: async request => ({
      value: 'approve-once',
      interactionId: request.interactionId,
    }),
  };

  return {
    interactionPort,
    lifecycle: 'persistent',
    nativePersistence: 'provider-default',
    workingDirectory: VAULT_PATH,
    ...overrides,
  };
}

function createRequest(
  overrides: Partial<ProviderExecutionRequest> = {},
): ProviderExecutionRequest {
  return {
    configuration: {
      model: 'copilot/gpt-5',
      systemInstructions: { kind: 'main-agent', instructions: 'Fixture.' },
    },
    input: [{ text: 'Summarize the vault.', type: 'text' }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
    ...overrides,
  };
}

async function collect(
  events: AsyncIterable<ProviderExecutionEvent>,
): Promise<ProviderExecutionEvent[]> {
  const collected: ProviderExecutionEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

function sdkEvent(type: string, data: unknown): CopilotSdkEvent {
  return {
    data,
    id: 'event-1',
    parentId: null,
    timestamp: '2026-01-01T00:00:00Z',
    type,
  } as unknown as CopilotSdkEvent;
}

/** Turn-flow events only; snapshot publication is asserted through `getSnapshot`. */
function turnFlow(events: readonly ProviderExecutionEvent[]): ProviderExecutionEvent[] {
  return events.filter(event => event.type !== 'session_state_changed');
}

function createRuntime(
  onSessionCreated?: (session: FakeCopilotSdkSession) => void,
  authStatus?: { isAuthenticated: boolean; statusMessage?: string },
): FakeCopilotSDKRuntime {
  return new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
    ...(authStatus ? { authStatus } : {}),
    ...(onSessionCreated ? { onSessionCreated } : {}),
  }));
}

describe('CopilotExecutionSession permission profiles', () => {
  it.each(['persistent', 'ephemeral'] as const)(
    'only accepts the native judge recommendation for %s when that turn is eligible',
    async lifecycle => {
      setCopilotPermissionMode(settings, 'judge');
      const approvals: ProviderApprovalInteractionRequest[] = [];
      const results: CopilotSdkPermissionResult[] = [];
      const config = createSessionConfig({ lifecycle });
      const runtime = createRuntime(native => {
        native.sendBehavior = async () => {
          results.push(await native.requestPermission({
            kind: 'read', intention: 'Read another note.', path: '/other/note.md',
          }, { autoApproval: { recommendation: 'approve' } }));
        };
      });
      const session = new CopilotExecutionBackend(testHost, { runtime }).createSession({
        ...config,
        interactionPort: {
          ...config.interactionPort,
          requestApproval: async request => {
            approvals.push(request);
            return { value: 'reject', interactionId: request.interactionId };
          },
        },
      });
      try {
        await collect(session.execute(createRequest()).events);

        expect(results).toEqual([lifecycle === 'persistent'
          ? { kind: 'approve-once' }
          : { kind: 'reject', feedback: 'Denied by the user.' }]);
        expect(approvals.map(request => request.toolName))
          .toEqual(lifecycle === 'persistent' ? [] : ['read']);
      } finally {
        await session.dispose();
      }
    },
  );

  it.each<CopilotPermissionMode>(['ask', 'allow-all', 'judge'])(
    'applies the explicit %s chat profile without widening tool selection',
    async (mode) => {
      setCopilotPermissionMode(settings, mode);
      const runtime = createRuntime();
      const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(createSessionConfig());
      try {
        const events = await collect(session.execute(createRequest()).events);

        expect(events.at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
        expect(runtime.lastClient?.lastSession?.config).toMatchObject({
          availableTools: ['builtin:*'],
          model: 'gpt-5',
          permissionMode: mode,
        });
        expect([...(runtime.lastClient?.lastSession?.config.excludedTools ?? [])].sort()).toEqual([
          'dynamic_workflows_manage', 'factories_manage', 'list_agents', 'read_agent',
          'run_dynamic_workflow', 'run_factory', 'task', 'write_agent',
        ]);
        expect(runtime.clientOptions[0].environment).not.toHaveProperty('COPILOT_ALLOW_ALL');
      } finally {
        await session.dispose();
      }
    },
  );

  describe.each<CopilotPermissionMode>(['allow-all', 'judge'])('with %s stored', (mode) => {
    it.each<{ lifecycle: ProviderSessionConfig['lifecycle']; toolPolicy: ProviderToolPolicy }>([
      { lifecycle: 'ephemeral', toolPolicy: { kind: 'provider-default' } },
      { lifecycle: 'ephemeral', toolPolicy: { kind: 'read-only' } },
      { lifecycle: 'persistent', toolPolicy: { kind: 'passive' } },
      { lifecycle: 'persistent', toolPolicy: { kind: 'read-only' } },
    ])('forces Ask for $lifecycle / $toolPolicy.kind', async ({ lifecycle, toolPolicy }) => {
      setCopilotPermissionMode(settings, mode);
      const runtime = createRuntime();
      const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
        createSessionConfig({ lifecycle }),
      );
      try {
        const events = await collect(session.execute(createRequest({ toolPolicy })).events);

        expect(events.at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
        expect(runtime.lastClient?.lastSession?.config).toMatchObject({ lifecycle, permissionMode: 'ask' });
      } finally {
        await session.dispose();
      }
    });
  });

  it('reopens the same native conversation when the permission mode changes', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(createSessionConfig());
    const nativeSessions: FakeCopilotSdkSession[] = [];
    try {
      for (const mode of ['allow-all', 'ask', 'judge', 'ask'] as const) {
        setCopilotPermissionMode(settings, mode);
        await collect(session.execute(createRequest()).events);
        const current = runtime.lastClient?.lastSession;
        expect(current?.config.permissionMode).toBe(mode);
        if (current) nativeSessions.push(current);
      }

      expect(new Set(nativeSessions).size).toBe(4);
      expect(nativeSessions.map(native => native.sessionId))
        .toEqual(Array(4).fill('copilot-session-1'));
      expect(nativeSessions.slice(0, -1).map(native => native.disconnected)).toEqual([1, 1, 1]);
      expect(runtime.lastClient?.deletedSessions).toEqual([]);
    } finally {
      await session.dispose();
    }
  });

  it('captures the profile before asynchronous acquisition and uses a new choice next turn', async () => {
    const entered = createDeferred();
    const release = createDeferred();
    setCopilotPermissionMode(settings, 'allow-all');
    const runtime = new FakeCopilotSDKRuntime(async () => {
      entered.resolve();
      await release.promise;
      return new FakeCopilotSdkClient();
    });
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(createSessionConfig());
    try {
      const first = collect(session.execute(createRequest()).events);
      await entered.promise;
      setCopilotPermissionMode(settings, 'judge');
      release.resolve();
      await first;

      expect(runtime.lastClient?.lastSession?.config.permissionMode).toBe('allow-all');

      await collect(session.execute(createRequest()).events);

      expect(runtime.lastClient?.lastSession?.config.permissionMode).toBe('judge');
    } finally {
      release.resolve();
      await session.dispose();
    }
  });
});

describe('CopilotExecutionBackend', () => {
  it('creates sessions bound to the vault working directory', () => {
    const runtime = createRuntime();
    const backend = new CopilotExecutionBackend(testHost, { runtime });

    const session = backend.createSession(createSessionConfig());

    expect(backend.providerId).toBe('copilot');
    expect(session.providerId).toBe('copilot');
    expect(session.getStatus()).toBe('idle');
  });
});

describe('CopilotExecutionSession turn lifecycle', () => {
  it('does not let a cancelled cold resume destroy an immediate retry', async () => {
    const firstOpening = createDeferred();
    const deliverFirst = createDeferred();
    const cancelledHandleReleased = createDeferred();
    let openings = 0;
    let nativeSessionAlive = false;
    const client = new FakeCopilotSdkClient({
      sessionGate: async () => {
        openings += 1;
        if (openings === 1) {
          firstOpening.resolve();
          await deliverFirst.promise;
        }
      },
      onSessionCreated: sdkSession => {
        nativeSessionAlive = true;
        // Native disconnect destroys the session ID, not just this SDK handle.
        sdkSession.disconnectBehavior = async () => {
          nativeSessionAlive = false;
          cancelledHandleReleased.resolve();
        };
        sdkSession.sendBehavior = async () => {
          await cancelledHandleReleased.promise;
          if (!nativeSessionAlive) {
            throw new Error('The native session was destroyed by a stale resume handle.');
          }
          sdkSession.emit(sdkEvent('assistant.message_delta', {
            deltaContent: 'Retry completed.',
            messageId: 'retry-message',
          }));
        };
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({ resumeSeed: { providerSessionId: 'shared-native-session' } }),
    );
    try {
      const first = session.execute(createRequest());
      const firstEvents = collect(first.events);
      await firstOpening.promise;
      first.cancel();
      expect((await firstEvents).at(-1)).toMatchObject({ type: 'cancelled' });

      const retry = collect(session.execute(createRequest()).events);
      await new Promise(resolve => setImmediate(resolve));
      deliverFirst.resolve();
      const retryEvents = turnFlow(await retry);

      expect(retryEvents).toContainEqual(expect.objectContaining({
        text: 'Retry completed.',
        type: 'text_delta',
      }));
      expect(retryEvents.at(-1)).toMatchObject({
        reason: 'completed', type: 'turn_completed',
      });
    } finally {
      deliverFirst.resolve();
      await session.dispose();
    }
  });

  it.each(['inline-edit', 'title'] as const)(
    'uses the first enabled model for %s without a model override',
    async (owner) => {
      updateCopilotProviderSettings(settings, {
        discoveredModels: ['gpt-5', 'gpt-5-mini'].map(rawId => ({
          displayName: rawId,
          rawId,
          reasoningEfforts: [],
          supportsReasoning: false,
          supportsVision: false,
        })),
        visibleModels: ['gpt-5-mini', 'gpt-5'],
      });
      const runtime = createRuntime((sdkSession) => {
        sdkSession.sendBehavior = async () => {
          sdkSession.emit(sdkEvent('assistant.message_delta', {
            deltaContent: 'Edited note.',
            messageId: 'message-1',
          }));
        };
      });
      const controller = new AuxiliarySessionController({
        backend: new CopilotExecutionBackend(testHost, { runtime }),
        interactionPort: createSessionConfig().interactionPort,
        lifecycleRegistry: new ProviderExecutionLifecycleRegistry(),
        nativePersistence: 'disabled-if-supported',
        workingDirectory: VAULT_PATH,
      }, owner, { kind: 'read-only' });
      await controller.startRoot();

      try {
        const result = await controller.execute({
          prompt: 'Edit this note.',
          systemPrompt: 'Return the edited note.',
        });

        expect(result).toBe('Edited note.');
        expect(runtime.lastClient?.lastSession?.config.model).toBe('gpt-5-mini');
      } finally {
        await controller.dispose();
      }
    },
  );

  it('reports usage against the resolved default model', async () => {
    const runtime = createRuntime((sdkSession) => {
      sdkSession.sendBehavior = async () => {
        sdkSession.emit(sdkEvent('assistant.usage', {
          cacheReadTokens: 500,
          inputTokens: 2000,
          model: 'gpt-5',
        }));
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    try {
      const events = await collect(session.execute(createRequest({
        configuration: { systemInstructions: { kind: 'main-agent', instructions: 'Fixture.' } },
      })).events);

      expect(events.find(event => event.type === 'usage_updated')).toMatchObject({
        usage: { contextTokens: 2500, contextWindow: 200_000, percentage: 1.25 },
      });
    } finally {
      await session.dispose();
    }
  });

  it('streams a turn from start to completion', async () => {
    const runtime = createRuntime((sdkSession) => {
      sdkSession.sendBehavior = async prompt => {
        sdkSession.emit(sdkEvent('assistant.message_delta', {
          deltaContent: 'Done.',
          messageId: 'message-1',
        }));
        sdkSession.emit(sdkEvent('user.message', { content: prompt, messageId: 'late-user-id' }));
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const run = session.execute(createRequest({ inputId: 'original-input' }));
    const allEvents = await collect(run.events);
    expect(allEvents.every((event, index) => event.scope.sequence === index + 1
      && event.scope.turnId === run.turnId && Object.isFrozen(event.scope))).toBe(true);
    const events = turnFlow(allEvents);
    expect(events.find(event => event.type === 'user_message_started')).toMatchObject({ inputId: 'original-input' });
    expect(events.map(event => event.type)).toEqual([
      'turn_started',
      'user_message_started',
      'assistant_message_started',
      'text_delta',
      'turn_completed',
    ]);
    expect(events.at(-1)).toMatchObject({ reason: 'completed', nativeUserMessageId: 'late-user-id' });
    expect(runtime.lastClient?.lastSession?.prompts).toEqual(['Summarize the vault.']);
    await session.dispose();
  });

  it('does not report delivery when the native send is refused before admission', async () => {
    const runtime = createRuntime(native => {
      native.sendBehavior = async prompt => {
        native.emit(sdkEvent('user.message', { content: prompt, source: 'skill-injected' }));
        native.emit(sdkEvent('user.message', { content: 'Another input.' }));
        native.emit(sdkEvent('session.warning', { warningType: 'policy_blocked', message: 'Fixture refusal' }));
        throw new CopilotRuntimeError('provider', 'Fixture refusal');
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(createSessionConfig());
    const events = turnFlow(await collect(session.execute(createRequest()).events));
    expect(events.map(event => event.type)).toEqual(['execution_error']);
    expect(events[0]).toMatchObject({ message: 'Fixture refusal' });
    await session.dispose();
  });

  it('records the matching native user echo once even if the send subsequently fails', async () => {
    const runtime = createRuntime(native => {
      native.sendBehavior = async prompt => {
        const echo = sdkEvent('user.message', { content: prompt, messageId: 'native-user' });
        native.emit(echo);
        native.emit(echo);
        throw new CopilotRuntimeError('provider', 'Model failed after admission.');
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(createSessionConfig());
    const events = turnFlow(await collect(session.execute(createRequest({ inputId: 'original' })).events));
    expect(events.map(event => event.type)).toEqual(['turn_started', 'user_message_started', 'execution_error']);
    expect(events[0]).toMatchObject({ accepted: true, nativeUserMessageId: 'native-user' });
    expect(events[1]).toMatchObject({ inputId: 'original', content: 'Summarize the vault.', nativeUserMessageId: 'native-user' });
    await session.dispose();
  });

  it('carries an empty allow-list into the native session for a passive turn', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest({
      toolPolicy: { kind: 'passive' },
    })).events);

    expect(runtime.lastClient?.lastSession?.config.availableTools).toEqual([]);
    expect(runtime.lastClient?.lastSession?.config.excludedTools).toBeUndefined();
    await session.dispose();
  });

  it('carries the read-only allow-list into the native session', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest({
      toolPolicy: { kind: 'read-only' },
    })).events);

    const config = runtime.lastClient?.lastSession?.config;
    expect(config?.availableTools).toContain('builtin:view');
    expect(config?.availableTools).not.toContain('builtin:bash');
    await session.dispose();
  });

  /**
   * The default policy leaves the CLI's own tool set alone apart from the families
   * Claudian cannot surface: a turn that started a background agent or a factory would
   * run work the user can neither watch nor stop.
   */
  it('excludes the task and factory families from a default-policy session', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);

    const config = runtime.lastClient?.lastSession?.config;
    expect(config?.availableTools).toEqual(['builtin:*']);
    expect([...(config?.excludedTools ?? [])].sort()).toEqual([
      'dynamic_workflows_manage',
      'factories_manage',
      'list_agents',
      'read_agent',
      'run_dynamic_workflow',
      'run_factory',
      'task',
      'write_agent',
    ]);
    await session.dispose();
  });

  it('starts the CLI with an isolated COPILOT_HOME outside the vault', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);

    const [options] = runtime.clientOptions;
    expect(options.cliPath).toBe('/usr/local/bin/copilot');
    expect(options.baseDirectory).not.toContain(VAULT_PATH);
    expect(options.environment.COPILOT_HOME).toBe(options.baseDirectory);
    await session.dispose();
  });

  it('applies the model and reasoning effort for the turn', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest({
      configuration: {
        model: 'copilot/gpt-5',
        reasoning: 'high',
        systemInstructions: { kind: 'main-agent', instructions: 'Fixture.' },
      },
    })).events);

    expect(runtime.lastClient?.lastSession?.config.model).toBe('gpt-5');
    expect(runtime.lastClient?.lastSession?.config.reasoningEffort).toBe('high');
    await session.dispose();
  });

  /**
   * Copilot advertises no image support and the CLI receives a text prompt, so an
   * attached image reaches nothing. The turn still runs, and says what it could not send:
   * answering a question about a picture the model never saw reads as a wrong answer
   * rather than a missing capability.
   */
  it('warns that an attached image was not sent, and still runs the turn', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const events = turnFlow(await collect(session.execute(createRequest({
      input: [
        { text: 'What is in this?', type: 'text' },
        {
          image: {
            data: 'x',
            id: 'image-1',
            mediaType: 'image/png',
            name: 'chart.png',
            size: 1,
            source: 'file',
          },
          type: 'image',
        },
      ],
    })).events));

    expect(events.map(event => event.type)).toEqual([
      'notice',
      'turn_started',
      'user_message_started',
      'turn_completed',
    ]);
    expect(events[0]).toMatchObject({
      level: 'warning',
      message: expect.stringContaining('chart.png'),
    });
    expect(runtime.lastClient?.lastSession?.prompts).toEqual(['What is in this?']);
    await session.dispose();
  });

  it('fails closed when no enabled Copilot model is selected', async () => {
    updateCopilotProviderSettings(settings, { visibleModels: [] });
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const events = turnFlow(await collect(session.execute(createRequest({
      configuration: { model: '', systemInstructions: { kind: 'main-agent', instructions: 'Fixture.' } },
    })).events));

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      category: 'configuration',
      recoverable: false,
      type: 'execution_error',
    });

    await session.dispose();
  });

  it('refuses an explicit hidden model rather than starting the CLI or substituting a model', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(createSessionConfig());
    const events = await collect(session.execute(createRequest({
      configuration: { model: 'copilot/hidden', systemInstructions: { kind: 'main-agent', instructions: 'Fixture.' } },
    })).events);
    expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration' });
    expect(runtime.clients).toHaveLength(0);
    await session.dispose();
  });

  it('does not start a disabled provider even if the requested model is still selected', async () => {
    updateCopilotProviderSettings(settings, { enabled: false });
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(createSessionConfig());
    const events = await collect(session.execute(createRequest()).events);
    expect(events.at(-1)).toMatchObject({ type: 'execution_error', category: 'configuration' });
    expect(runtime.clients).toHaveLength(0);
    await session.dispose();
  });

  it('reports an authentication failure without starting a turn', async () => {
    const runtime = createRuntime(undefined, {
      isAuthenticated: false,
      statusMessage: 'Sign in with `copilot`.',
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const events = turnFlow(await collect(session.execute(createRequest()).events));

    expect(events[0]).toMatchObject({
      category: 'authentication',
      message: expect.stringContaining('it reports: Sign in with `copilot`.'),
      type: 'execution_error',
    });
    expect(runtime.lastClient?.stopped).toBe(1);
    await session.dispose();
  });

  it('reports the authentication failure when the gated client cannot be stopped', async () => {
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      authStatus: { isAuthenticated: false, statusMessage: 'Sign in with `copilot`.' },
      stopBehavior: async () => {
        throw new Error('the CLI process would not shut down');
      },
    }));
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const events = turnFlow(await collect(session.execute(createRequest()).events));

    expect(events[0]).toMatchObject({
      category: 'authentication',
      message: expect.stringContaining('it reports: Sign in with `copilot`.'),
      type: 'execution_error',
    });
    expect(runtime.lastClient?.stopped).toBe(1);
    await session.dispose();
  });

  it('reports a transport failure raised while the turn runs', async () => {
    const runtime = createRuntime((sdkSession) => {
      sdkSession.sendBehavior = async () => {
        throw new Error('read ECONNRESET');
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const events = turnFlow(await collect(session.execute(createRequest()).events));

    expect(events.at(-1)).toMatchObject({
      category: 'transport',
      type: 'execution_error',
    });
    await session.dispose();
  });

  it('invalidates the runtime without losing the native history binding', async () => {
    const runtime = createRuntime((sdkSession) => {
      sdkSession.sendBehavior = async () => {
        throw new Error('Session copilot-session-lost does not exist');
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({ resumeSeed: { providerSessionId: 'copilot-session-lost' } }),
    );

    const events = turnFlow(await collect(session.execute(createRequest()).events));

    expect(events.at(-1)).toMatchObject({
      category: 'provider-session-missing',
      type: 'execution_error',
    });
    expect(session.getSnapshot()).toMatchObject({
      status: 'invalidated', providerSessionId: 'copilot-session-lost',
    });
    await session.dispose();
  });
});

describe('CopilotExecutionSession cancellation', () => {
  it('aborts the native turn and ends the run as cancelled', async () => {
    let releaseTurn = (): void => {};
    let turnStarted = (): void => {};
    const turnInFlight = new Promise<void>((resolve) => {
      turnStarted = resolve;
    });
    const runtime = createRuntime((sdkSession) => {
      sdkSession.sendBehavior = () => {
        turnStarted();
        return new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const run = session.execute(createRequest());
    await turnInFlight;

    run.cancel();
    const events = turnFlow(await collect(run.events));
    releaseTurn();

    expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
    expect(runtime.lastClient?.lastSession?.aborted).toBe(1);
    await session.dispose();
  });

  it('cancels when the caller aborts the request signal', async () => {
    let releaseTurn = (): void => {};
    let turnStarted = (): void => {};
    const turnInFlight = new Promise<void>((resolve) => {
      turnStarted = resolve;
    });
    const runtime = createRuntime((sdkSession) => {
      sdkSession.sendBehavior = () => {
        turnStarted();
        return new Promise<void>((resolve) => {
          releaseTurn = resolve;
        });
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());
    const controller = new AbortController();

    const run = session.execute(createRequest({ signal: controller.signal }));
    await turnInFlight;

    controller.abort();
    const events = turnFlow(await collect(run.events));
    releaseTurn();

    expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
    await session.dispose();
  });
});

describe('CopilotExecutionSession session reuse and resume', () => {
  it('reuses the live session across turns with the same bound inputs', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);
    await collect(session.execute(createRequest()).events);

    expect(runtime.lastClient?.createdSessions).toHaveLength(1);
    expect(runtime.lastClient?.lastSession?.prompts).toHaveLength(2);
    await session.dispose();
  });

  it('recreates the session when a bound input changes', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);
    await collect(session.execute(createRequest({
      toolPolicy: { kind: 'read-only' },
    })).events);

    expect(runtime.lastClient?.createdSessions.length).toBeGreaterThan(1);
    await session.dispose();
  });

  it('resumes a native session from the seed instead of creating a new one', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({ resumeSeed: { providerSessionId: 'copilot-session-existing' } }),
    );

    await collect(session.execute(createRequest()).events);

    expect(runtime.lastClient?.resumedSessionIds).toEqual(['copilot-session-existing']);
    expect(session.getSnapshot()).toMatchObject({
      providerSessionId: 'copilot-session-existing',
    });
    await session.dispose();
  });

  it('publishes the native session id on the snapshot for a new session', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);

    expect(session.getSnapshot()).toMatchObject({
      providerId: 'copilot',
      providerSessionId: 'copilot-session-1',
    });
    await session.dispose();
  });
});

describe('CopilotExecutionSession disposal', () => {
  it('releases the client and leaves persistent native session data intact', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);
    await session.dispose();

    expect(runtime.lastClient?.lastSession?.disconnected).toBe(1);
    expect(runtime.lastClient?.stopped).toBe(1);
    expect(runtime.lastClient?.deletedSessions).toEqual([]);
    expect(session.getStatus()).toBe('disposed');
  });

  it('deletes native data for an ephemeral session it created', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      }),
    );

    await collect(session.execute(createRequest()).events);
    await session.dispose();

    expect(runtime.lastClient?.deletedSessions).toEqual(['copilot-session-1']);
  });

  it('keeps native data for an ephemeral session that opted into persistence', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({ lifecycle: 'ephemeral', nativePersistence: 'enabled' }),
    );

    await collect(session.execute(createRequest()).events);
    await session.dispose();

    expect(runtime.lastClient?.deletedSessions).toEqual([]);
  });

  it('releases the runtime once however often it is disposed', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);
    await Promise.all([session.dispose(), session.dispose()]);
    await session.dispose();

    expect(runtime.clients).toHaveLength(1);
    expect(runtime.lastClient?.stopped).toBe(1);
    expect(runtime.lastClient?.lastSession?.disconnected).toBe(1);
  });

  it('reports the same cleanup failure however often it is disposed', async () => {
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      stopBehavior: async () => {
        throw new Error('the CLI process would not shut down');
      },
    }));
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);
    const first = await disposalFailure(session);
    const second = await disposalFailure(session);

    expect(first.message).toMatch(/would not shut down/);
    expect(second.message).toBe(first.message);
    expect(runtime.lastClient?.stopped).toBe(1);
  });

  it('is idempotent and refuses further turns', async () => {
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await session.dispose();
    await session.dispose();

    expect(() => session.execute(createRequest())).toThrow(/disposed/);
  });
});

/**
 * A cancellation and a failure recovery both release native state before they end the run
 * they belong to, and both can still be running when disposal arrives. Disposal has to
 * join whichever is in flight rather than tearing down beside it: otherwise the run ends
 * after the listeners are gone, and whatever that release could not do lands once nothing
 * is left to report it, so the caller has to dispose a second time to hear about it.
 */
describe('CopilotExecutionSession disposal during a lifecycle flight', () => {
  it('joins a failed send and its pending CLI shutdown even when Stop races disposal', async () => {
    const stopping = createDeferred();
    const release = createDeferred();
    const client = new FakeCopilotSdkClient({
      onSessionCreated: native => {
        native.sendBehavior = async () => { throw new Error('read ECONNRESET'); };
      },
      stopBehavior: async () => {
        stopping.resolve();
        await release.promise;
        throw new Error('fixture CLI failed to stop');
      },
    });
    const session = new CopilotExecutionBackend(testHost, { runtime: new FakeCopilotSDKRuntime(() => client) })
      .createSession(createSessionConfig());
    const run = session.execute(createRequest());
    const streamed = collect(run.events);
    await stopping.promise;
    run.cancel();
    let settled = false;
    const disposal = session.dispose().then(() => null, (error: Error) => error).finally(() => { settled = true; });
    await new Promise(resolve => setImmediate(resolve));
    const settledBeforeRelease = settled;
    release.resolve();

    expect(settledBeforeRelease).toBe(false);
    expect((await disposal)?.message).toContain('fixture CLI failed to stop');
    await expect(session.dispose()).rejects.toThrow('fixture CLI failed to stop');
    expect(terminalEvents(await streamed)).toHaveLength(1);
  });

  it('waits for a cancel already in flight and reports after the run ends', async () => {
    const sending = createDeferred();
    const blocked = createDeferred();
    const aborting = createDeferred();
    const releaseAbort = createDeferred();
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = async () => {
          sending.resolve();
          await blocked.promise;
        };
        created.abortBehavior = async () => {
          aborting.resolve();
          await releaseAbort.promise;
        };
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const order: string[] = [];
    const run = session.execute(createRequest());
    const streamed = (async () => {
      for await (const event of run.events) {
        if (TERMINAL_EVENT_TYPES.includes(event.type)) order.push(event.type);
      }
    })();
    await sending.promise;
    run.cancel();
    await aborting.promise;

    const disposal = session.dispose().then(
      () => order.push('disposed'),
      () => order.push('disposed'),
    );
    await settlePendingWork();

    expect(order).toEqual([]);

    releaseAbort.resolve();
    blocked.resolve();
    await disposal;
    await streamed;

    expect(order).toEqual(['cancelled', 'disposed']);
    expect(client.stopped).toBe(1);
    expect(session.getStatus()).toBe('disposed');
  });

  /**
   * The cancel a caller already started is the cancel disposal joins. Starting a second
   * one would abort a turn that is already being stopped and end the run twice.
   */
  it('joins the cancel a second caller asked for', async () => {
    const sending = createDeferred();
    const blocked = createDeferred();
    const aborting = createDeferred();
    const releaseAbort = createDeferred();
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = async () => {
          sending.resolve();
          await blocked.promise;
        };
        created.abortBehavior = async () => {
          aborting.resolve();
          await releaseAbort.promise;
        };
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const run = session.execute(createRequest());
    const collected = collect(run.events);
    await sending.promise;
    run.cancel();
    await aborting.promise;
    run.cancel();
    session.cancel();
    releaseAbort.resolve();
    blocked.resolve();
    const events = turnFlow(await collected);

    expect(client.createdSessions[0]?.aborted).toBe(1);
    expect(terminalEvents(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
    await session.dispose();
  });

  /**
   * A recovery disconnect that fails while the first disposal is waiting still has that
   * disposal to report to. Letting it land after the final teardown would leave the caller
   * told nothing, and the lease reportable only to a disposal nobody makes.
   */
  it('reports a recovery failure that lands while the first disposal waits', async () => {
    const disconnecting = createDeferred();
    const releaseDisconnect = createDeferred();
    const runtime = createRuntime((created) => {
      created.sendBehavior = async () => {
        throw new Error('read ECONNRESET');
      };
      created.disconnectBehavior = async () => {
        disconnecting.resolve();
        await releaseDisconnect.promise;
        throw new Error('the runtime refused to disconnect');
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const order: string[] = [];
    const run = session.execute(createRequest());
    const streamed = (async () => {
      for await (const event of run.events) {
        if (TERMINAL_EVENT_TYPES.includes(event.type)) order.push(event.type);
      }
    })();
    await disconnecting.promise;

    const disposal = disposalFailure(session);
    await settlePendingWork();

    expect(order).toEqual([]);

    releaseDisconnect.resolve();
    const failure = await disposal;
    await streamed;

    expect(failure.message).toMatch(/the runtime refused to disconnect/);
    expect(order).toEqual(['execution_error']);
  });

  /**
   * A disposal that had a flight to wait for still reports everything once. A second
   * disposal repeats that report rather than resolving as if the failure were gone.
   */
  it('reports the joined failure again on a later disposal', async () => {
    const disconnecting = createDeferred();
    const releaseDisconnect = createDeferred();
    const runtime = createRuntime((created) => {
      created.sendBehavior = async () => {
        throw new Error('read ECONNRESET');
      };
      created.disconnectBehavior = async () => {
        disconnecting.resolve();
        await releaseDisconnect.promise;
        throw new Error('the runtime refused to disconnect');
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const collected = collect(session.execute(createRequest()).events);
    await disconnecting.promise;
    const disposal = disposalFailure(session);
    releaseDisconnect.resolve();
    const first = await disposal;
    const second = await disposalFailure(session);

    expect(first.message).toMatch(/the runtime refused to disconnect/);
    expect(second.message).toBe(first.message);
    expect(terminalEvents(turnFlow(await collected))).toHaveLength(1);
  });
});

describe('CopilotExecutionSession failure recovery', () => {
  /** Rejects the first turn the way the SDK adapter maps that failure onto the port. */
  function failingSendRuntime(message: string): FakeCopilotSDKRuntime {
    let sends = 0;
    return new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = async () => {
          sends += 1;
          if (sends === 1) throw toCopilotSendError(new Error(message), 600_000);
        };
      },
    }));
  }

  it.each(['session.idle', 'response completion'])('aborts and restarts the runtime on a %s timeout', async wait => {
    const runtime = failingSendRuntime(`Timeout after 600000ms waiting for ${wait}`);
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const events = turnFlow(await collect(session.execute(createRequest()).events));
    const failed = runtime.clients[0];

    expect(events.at(-1)).toMatchObject({
      category: 'transport',
      recoverable: true,
      type: 'execution_error',
    });
    expect(String((events.at(-1) as { message: string }).message))
      .toContain('within 10 minutes');
    expect(failed?.lastSession?.aborted).toBe(1);
    expect(failed?.lastSession?.disconnected).toBe(1);
    expect(failed?.stopped).toBe(1);
    await session.dispose();
  });

  it('resumes the native session on a fresh client after a transport failure',
    async () => {
      const runtime = failingSendRuntime('read ECONNRESET');
      const session = new CopilotExecutionBackend(testHost, { runtime })
        .createSession(createSessionConfig());

      await collect(session.execute(createRequest()).events);
      const retry = turnFlow(await collect(session.execute(createRequest()).events));

      expect(runtime.clients).toHaveLength(2);
      expect(runtime.clients[1]?.resumedSessionIds).toEqual(['copilot-session-1']);
      expect(retry.at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
      await session.dispose();
    });

  it('keeps the live session and the client after a plain provider failure', async () => {
    const runtime = failingSendRuntime('the model refused the request');
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);
    await collect(session.execute(createRequest()).events);

    expect(runtime.clients).toHaveLength(1);
    expect(runtime.clients[0]?.createdSessions).toHaveLength(1);
    expect(runtime.clients[0]?.stopped).toBe(0);
    await session.dispose();
  });

  it('ignores events from a session a failed turn dropped', async () => {
    let dropped: FakeCopilotSdkSession | undefined;
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = async () => {
          if (created.prompts.length === 1 && !dropped) {
            dropped = created;
            throw toCopilotSendError(new Error('read ECONNRESET'), 600_000);
          }
        };
      },
    }));
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);
    const run = session.execute(createRequest());
    const collected = collect(run.events);
    dropped?.emit(sdkEvent('assistant.message_delta', { delta: 'stale' }));
    const events = turnFlow(await collected);

    expect(events.some(event => event.type === 'text_delta')).toBe(false);
    await session.dispose();
  });

  it('keeps streaming events from a live session reused by a later turn', async () => {
    const runtime = createRuntime((sdkSession) => {
      sdkSession.sendBehavior = async () => {
        sdkSession.emit(sdkEvent('assistant.message_delta', {
          deltaContent: `turn-${sdkSession.prompts.length}`,
          messageId: `message-${sdkSession.prompts.length}`,
        }));
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);
    const second = turnFlow(await collect(session.execute(createRequest()).events));

    expect(runtime.lastClient?.createdSessions).toHaveLength(1);
    expect(second).toContainEqual(expect.objectContaining({
      text: 'turn-2',
      type: 'text_delta',
    }));
    await session.dispose();
  });
});

describe('CopilotExecutionSession cleanup outcomes', () => {
  it('reports what disposal could not release, after releasing the rest', async () => {
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      stopBehavior: async () => {
        throw new Error('the CLI process would not shut down');
      },
    }));
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);

    await expect(session.dispose()).rejects.toThrow(/would not shut down/);
    expect(runtime.lastClient?.lastSession?.disconnected).toBe(1);
    expect(session.getStatus()).toBe('disposed');
  });

  it('reports every failed cleanup step in one disposal failure', async () => {
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.disconnectBehavior = async () => {
          throw new Error('disconnect refused');
        };
      },
      stopBehavior: async () => {
        throw new Error('stop refused');
      },
    }));
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    await collect(session.execute(createRequest()).events);
    const failure = await session.dispose().then(
      () => new Error('disposal unexpectedly succeeded'),
      (error: unknown) => error as Error,
    );

    expect(failure.message).toContain('disconnect refused');
    expect(failure.message).toContain('stop refused');
  });

  it('treats an already-deleted ephemeral session as clean', async () => {
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      deleteSessionBehavior: async () => 'missing',
    }));
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      }),
    );

    await collect(session.execute(createRequest()).events);

    await expect(session.dispose()).resolves.toBeUndefined();
  });

  it('retries a failed ephemeral deletion through the next client', async () => {
    let deletions = 0;
    let cliPath = '/usr/local/bin/copilot';
    Object.assign(testHost, { resolveCliPath: async () => cliPath });
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      deleteSessionBehavior: async () => {
        deletions += 1;
        if (deletions === 1) throw new Error('the session store was busy');
        return 'deleted';
      },
    }));
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      }),
    );

    await collect(session.execute(createRequest()).events);
    cliPath = '/opt/homebrew/bin/copilot';
    await collect(session.execute(createRequest()).events);

    expect(runtime.clients[0]?.deletedSessions).toEqual([]);
    expect(runtime.clients[1]?.deletedSessions).toEqual(['copilot-session-1']);
    await expect(session.dispose()).resolves.toBeUndefined();
  });

  it('reports an ephemeral deletion that never succeeds', async () => {
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      deleteSessionBehavior: async () => {
        throw new Error('the session store was busy');
      },
    }));
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      }),
    );

    await collect(session.execute(createRequest()).events);

    await expect(session.dispose()).rejects.toThrow(/session store was busy/);
  });
});

describe('CopilotExecutionSession lifecycle fencing', () => {
  it('stops a client that finishes starting after disposal', async () => {
    const starting = createDeferred();
    const release = createDeferred();
    const client = new FakeCopilotSdkClient();
    const runtime = new FakeCopilotSDKRuntime(async () => {
      starting.resolve();
      await release.promise;
      return client;
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const run = session.execute(createRequest());
    const collected = collect(run.events);
    await starting.promise;
    const disposal = session.dispose();
    release.resolve();
    await disposal;

    expect(client.stopped).toBe(1);
    expect(client.createdSessions).toEqual([]);
    expect(session.getStatus()).toBe('disposed');
    expect(turnFlow(await collected).at(-1)).toMatchObject({ type: 'cancelled' });
  });

  it('disconnects a native session created after disposal', async () => {
    const creating = createDeferred();
    const release = createDeferred();
    const client = new FakeCopilotSdkClient({
      sessionGate: async () => {
        creating.resolve();
        await release.promise;
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const run = session.execute(createRequest());
    const collected = collect(run.events);
    await creating.promise;
    const disposal = session.dispose();
    release.resolve();
    await disposal;

    expect(client.lastSession?.prompts).toEqual([]);
    expect(client.lastSession?.disconnected).toBe(1);
    expect(client.stopped).toBe(1);
    expect(session.getStatus()).toBe('disposed');
    expect(turnFlow(await collected).at(-1)).toMatchObject({ type: 'cancelled' });
  });

  it('deletes an ephemeral native session created after disposal', async () => {
    const creating = createDeferred();
    const release = createDeferred();
    const client = new FakeCopilotSdkClient({
      sessionGate: async () => {
        creating.resolve();
        await release.promise;
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      }),
    );

    const run = session.execute(createRequest());
    const collected = collect(run.events);
    await creating.promise;
    const disposal = session.dispose();
    release.resolve();
    await disposal;

    expect(client.deletedSessions).toEqual(['copilot-session-1']);
    expect(client.stopped).toBe(1);
    expect(turnFlow(await collected).at(-1)).toMatchObject({ type: 'cancelled' });
  });

  it('keeps the disposed status when a late turn settles', async () => {
    const starting = createDeferred();
    const release = createDeferred();
    const client = new FakeCopilotSdkClient();
    const runtime = new FakeCopilotSDKRuntime(async () => {
      starting.resolve();
      await release.promise;
      return client;
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());
    const statuses: string[] = [];
    session.onEvent(event => {
      if (event.type === 'session_state_changed') statuses.push(event.snapshot.status);
    });

    session.execute(createRequest());
    await starting.promise;
    const disposal = session.dispose();
    release.resolve();
    await disposal;
    await Promise.resolve();

    expect(session.getStatus()).toBe('disposed');
    expect(statuses.filter(status => status !== 'disposed')).toEqual([]);
  });

  it('stops a client that finishes starting after the turn was cancelled', async () => {
    const starting = createDeferred();
    const release = createDeferred();
    const stopped = createDeferred();
    const client = new FakeCopilotSdkClient({ stopBehavior: async () => stopped.resolve() });
    const runtime = new FakeCopilotSDKRuntime(async () => {
      starting.resolve();
      await release.promise;
      return client;
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const run = session.execute(createRequest());
    const collected = collect(run.events);
    await starting.promise;
    run.cancel();
    release.resolve();
    await collected;
    await stopped.promise;

    expect(client.stopped).toBe(1);
    expect(client.createdSessions).toEqual([]);
    expect(session.getStatus()).toBe('idle');

    await session.dispose();

    expect(client.stopped).toBe(1);
  });
});

/** The failure a disposal reported, so repeated disposals can be compared. */
async function disposalFailure(session: ProviderExecutionSession): Promise<Error> {
  return session.dispose().then(
    () => new Error('disposal unexpectedly succeeded'),
    (error: unknown) => error as Error,
  );
}

/** Lets a pending task that is not waiting on anything settle before the assertion. */
async function settlePendingWork(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 0));
}

describe('CopilotExecutionSession failure recovery cleanup', () => {
  it('reports the turn failure when the reset disconnect rejects', async () => {
    const runtime = createRuntime((created) => {
      created.sendBehavior = async () => {
        throw new Error('Session copilot-session-1 does not exist');
      };
      created.disconnectBehavior = async () => {
        throw new Error('the runtime refused to disconnect');
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const events = turnFlow(await collect(session.execute(createRequest()).events));

    expect(events.filter(event => event.type === 'execution_error')).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      category: 'provider-session-missing',
      recoverable: true,
      type: 'execution_error',
    });
    expect(session.getSnapshot()).toMatchObject({ status: 'invalidated' });
    await expect(session.dispose()).rejects.toThrow(/refused to disconnect/);
  });

  it('reports an ephemeral deletion left unresolved with no client to retry it', async () => {
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      deleteSessionBehavior: async () => {
        throw new Error('the session store was busy');
      },
      onSessionCreated: (created) => {
        created.sendBehavior = async () => {
          throw new Error('read ECONNRESET');
        };
      },
    }));
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      }),
    );

    await collect(session.execute(createRequest()).events);

    expect(runtime.clients).toHaveLength(1);
    await expect(session.dispose()).rejects.toThrow(/copilot-session-1/);
  });
});

describe('CopilotExecutionSession late native cleanup', () => {
  it('deletes and stops around a late session whose disconnect rejects', async () => {
    const creating = createDeferred();
    const release = createDeferred();
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.disconnectBehavior = async () => {
          throw new Error('the late session refused to disconnect');
        };
      },
      sessionGate: async () => {
        creating.resolve();
        await release.promise;
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      }),
    );

    const run = session.execute(createRequest());
    const collected = collect(run.events);
    await creating.promise;
    const disposal = session.dispose();
    release.resolve();

    await expect(disposal).rejects.toThrow(/refused to disconnect/);
    expect(client.deletedSessions).toEqual(['copilot-session-1']);
    expect(client.stopped).toBe(1);
    expect(turnFlow(await collected).at(-1)).toMatchObject({ type: 'cancelled' });
  });

  it('reports a late ephemeral session it could neither delete nor leave behind', async () => {
    const creating = createDeferred();
    const release = createDeferred();
    const client = new FakeCopilotSdkClient({
      deleteSessionBehavior: async () => {
        throw new Error('the session store was busy');
      },
      sessionGate: async () => {
        creating.resolve();
        await release.promise;
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({
        lifecycle: 'ephemeral',
        nativePersistence: 'disabled-if-supported',
      }),
    );

    const run = session.execute(createRequest());
    const collected = collect(run.events);
    await creating.promise;
    const disposal = session.dispose();
    release.resolve();

    await expect(disposal).rejects.toThrow(/session store was busy/);
    expect(client.stopped).toBe(1);
    expect(turnFlow(await collected).at(-1)).toMatchObject({ type: 'cancelled' });
  });

  it('drains serialized acquisitions when a retry is disposed', async () => {
    const started = [createDeferred(), createDeferred()];
    const release = [createDeferred(), createDeferred()];
    const clients = [new FakeCopilotSdkClient(), new FakeCopilotSdkClient()];
    let creations = 0;
    const runtime = new FakeCopilotSDKRuntime(async () => {
      const index = creations++;
      started[index]?.resolve();
      await release[index]?.promise;
      return clients[index] as FakeCopilotSdkClient;
    });
    let cliPath = '/usr/local/bin/copilot';
    Object.assign(testHost, { resolveCliPath: async () => cliPath });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const first = session.execute(createRequest());
    const firstEvents = collect(first.events);
    await started[0]?.promise;
    first.cancel();
    await firstEvents;

    cliPath = '/opt/homebrew/bin/copilot';
    const second = session.execute(createRequest());
    const secondEvents = collect(second.events);
    release[0]?.resolve();
    await started[1]?.promise;
    await settlePendingWork();

    let disposed = false;
    const disposal = session.dispose().then(
      () => { disposed = true; },
      () => { disposed = true; },
    );
    await settlePendingWork();

    expect(disposed).toBe(false);

    release[1]?.resolve();
    await disposal;
    await secondEvents;

    expect(clients[0]?.stopped).toBe(1);
    expect(clients[1]?.stopped).toBe(1);
    expect(session.getStatus()).toBe('disposed');
  });
});

/**
 * Holds the first turn open so cancellation lands mid-send, and lets a later turn on the
 * same native session complete.
 */
function blockFirstSend(
  sending: Deferred<void>,
  blocked: Deferred<void>,
): () => Promise<void> {
  let sends = 0;
  return async () => {
    sends += 1;
    if (sends > 1) return;
    sending.resolve();
    await blocked.promise;
  };
}

describe('CopilotExecutionSession terminal events', () => {
  it('ends a cancelled run once when its turn then fails', async () => {
    const sending = createDeferred();
    const failSend = createDeferred();
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = async () => {
          sending.resolve();
          await failSend.promise;
          throw new Error('read ECONNRESET');
        };
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const run = session.execute(createRequest());
    const collected = collect(run.events);
    await sending.promise;
    run.cancel();
    failSend.resolve();
    const events = turnFlow(await collected);

    expect(events.filter(event => (
      event.type === 'cancelled'
      || event.type === 'execution_error'
      || event.type === 'turn_completed'
    ))).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({ type: 'cancelled' });
    await session.dispose();
  });
});

describe('CopilotExecutionSession cancellation outcomes', () => {
  it('keeps the lease occupied until Stop finishes even if the send settles first', async () => {
    const started = createDeferred();
    const finishSend = createDeferred();
    const acknowledge = createDeferred();
    const runtime = createRuntime(created => {
      created.sendBehavior = blockFirstSend(started, finishSend);
      created.abortBehavior = () => acknowledge.promise;
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());
    const run = session.execute(createRequest());
    const events = collect(run.events);
    await started.promise;
    run.cancel();
    finishSend.resolve();
    try {
      await settlePendingWork();
      expect(session.getStatus()).toBe('executing');
      expect(() => session.execute(createRequest())).toThrow(/already executing/);
    } finally {
      acknowledge.resolve();
      await events;
      await session.dispose();
    }
  });

  it('drops a live session whose abort rejected instead of reusing it', async () => {
    const sending = createDeferred();
    const blocked = createDeferred();
    const holdFirstTurn = blockFirstSend(sending, blocked);
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = holdFirstTurn;
        if (created.sessionId !== 'copilot-session-1') return;
        created.abortBehavior = async () => {
          throw new Error('the runtime refused the abort');
        };
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const run = session.execute(createRequest());
    const cancelled = collect(run.events);
    await sending.promise;
    run.cancel();

    expect(turnFlow(await cancelled).at(-1)).toMatchObject({ type: 'cancelled' });

    const retry = turnFlow(await collect(session.execute(createRequest()).events));

    expect(retry.at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
    expect(client.createdSessions).toHaveLength(2);
    expect(client.createdSessions[0]?.prompts).toHaveLength(1);
    blocked.resolve();
    await session.dispose();
  });

  it('drops a live session whose abort never answered instead of reusing it', async () => {
    vi.useFakeTimers();
    try {
      const sending = createDeferred();
      const blocked = createDeferred();
      const holdFirstTurn = blockFirstSend(sending, blocked);
      const client = new FakeCopilotSdkClient({
        onSessionCreated: (created) => {
          created.sendBehavior = holdFirstTurn;
          if (created.sessionId !== 'copilot-session-1') return;
          created.abortBehavior = () => new Promise<void>(() => {});
        },
      });
      const runtime = new FakeCopilotSDKRuntime(() => client);
      const session = new CopilotExecutionBackend(testHost, { runtime })
        .createSession(createSessionConfig());

      const run = session.execute(createRequest());
      const cancelled = collect(run.events);
      await sending.promise;
      run.cancel();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(turnFlow(await cancelled).at(-1)).toMatchObject({ type: 'cancelled' });

      const retry = turnFlow(await collect(session.execute(createRequest()).events));

      expect(retry.at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
      expect(client.createdSessions).toHaveLength(2);
      blocked.resolve();
      await session.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps reusing a live session whose abort was acknowledged', async () => {
    const sending = createDeferred();
    const blocked = createDeferred();
    const holdFirstTurn = blockFirstSend(sending, blocked);
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = holdFirstTurn;
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const run = session.execute(createRequest());
    const cancelled = collect(run.events);
    await sending.promise;
    run.cancel();
    await cancelled;
    await collect(session.execute(createRequest()).events);

    expect(client.createdSessions).toHaveLength(1);
    expect(client.createdSessions[0]?.disconnected).toBe(0);
    blocked.resolve();
    await session.dispose();
  });
});

/**
 * Wedges the first native session's shutdown, and optionally its abort, so a runtime that
 * stopped answering can be observed at each call site while later sessions still settle.
 */
function wedgeFirstSessionShutdown(options: { readonly abort?: boolean } = {}): (
  session: FakeCopilotSdkSession,
) => void {
  let sessions = 0;
  return (created) => {
    sessions += 1;
    if (sessions > 1) return;
    if (options.abort) created.abortBehavior = () => new Promise<void>(() => {});
    created.disconnectBehavior = () => new Promise<void>(() => {});
  };
}

/** Runs the body with fake timers, restoring real ones however it ends. */
async function withFakeTimers(body: () => Promise<void>): Promise<void> {
  vi.useFakeTimers();
  try {
    await body();
  } finally {
    vi.useRealTimers();
  }
}

/**
 * A native shutdown that stopped answering is bounded exactly like an abort: it cannot
 * hold cancellation, failure recovery, the release of a session no turn owns, or disposal
 * open, and what it could not do is reported rather than dropped.
 */
describe('CopilotExecutionSession bounded native shutdown', () => {
  it('retires a CLI that ignored Stop and detach so the first retry resumes on a fresh client', async () => {
    await withFakeTimers(async () => {
      const sending = createDeferred();
      const blocked = createDeferred();
      const holdFirstTurn = blockFirstSend(sending, blocked);
      const wedgeShutdown = wedgeFirstSessionShutdown({ abort: true });
      const client = new FakeCopilotSdkClient({
        onSessionCreated: (created) => {
          created.sendBehavior = holdFirstTurn;
          wedgeShutdown(created);
        },
      });
      const runtime = new FakeCopilotSDKRuntime(() => client.stopped ? new FakeCopilotSdkClient() : client);
      const session = new CopilotExecutionBackend(testHost, { runtime })
        .createSession(createSessionConfig());

      const run = session.execute(createRequest());
      const cancelled = collect(run.events);
      await sending.promise;
      run.cancel();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(turnFlow(await cancelled).filter(event => event.type === 'cancelled'))
        .toHaveLength(1);
      expect(client.createdSessions[0]?.disconnected).toBe(1);
      expect(client.stopped).toBe(1);

      const retry = turnFlow(await collect(session.execute(createRequest()).events));

      expect(retry.at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
      expect(runtime.lastClient?.resumedSessionIds).toEqual(['copilot-session-1']);
      expect(client.resumedSessionIds).toEqual([]);
      blocked.resolve();
      const disposal = disposalFailure(session);
      await vi.advanceTimersByTimeAsync(10_000);

      expect((await disposal).message).toMatch(/did not answer/);
    });
  });

  it('reports the turn failure when the reset disconnect never answers', async () => {
    await withFakeTimers(async () => {
      const disconnecting = createDeferred();
      const runtime = createRuntime((created) => {
        created.sendBehavior = async () => {
          throw new Error('Session copilot-session-1 does not exist');
        };
        created.disconnectBehavior = () => {
          disconnecting.resolve();
          return neverAnswers();
        };
      });
      const session = new CopilotExecutionBackend(testHost, { runtime })
        .createSession(createSessionConfig());

      const collected = collect(session.execute(createRequest()).events);
      await disconnecting.promise;
      await vi.advanceTimersByTimeAsync(10_000);
      const events = turnFlow(await collected);

      expect(events.filter(event => event.type === 'execution_error')).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        category: 'provider-session-missing',
        type: 'execution_error',
      });
      const disposal = disposalFailure(session);
      await vi.advanceTimersByTimeAsync(10_000);

      expect((await disposal).message).toMatch(/did not answer/);
    });
  });

  it('releases a session no turn owns whose disconnect never answers', async () => {
    await withFakeTimers(async () => {
      const creating = createDeferred();
      const release = createDeferred();
      const client = new FakeCopilotSdkClient({
        onSessionCreated: wedgeFirstSessionShutdown(),
        sessionGate: async () => {
          creating.resolve();
          await release.promise;
        },
      });
      const runtime = new FakeCopilotSDKRuntime(() => client);
      const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
        createSessionConfig({
          lifecycle: 'ephemeral',
          nativePersistence: 'disabled-if-supported',
        }),
      );

      const run = session.execute(createRequest());
      const collected = collect(run.events);
      await creating.promise;
      const disposal = disposalFailure(session);
      release.resolve();
      await vi.advanceTimersByTimeAsync(10_000);

      expect((await disposal).message).toMatch(/did not answer/);
      expect(client.deletedSessions).toEqual(['copilot-session-1']);
      expect(client.stopped).toBe(1);
      expect(turnFlow(await collected).at(-1)).toMatchObject({ type: 'cancelled' });
    });
  });

  it('finishes disposal when the teardown disconnect never answers', async () => {
    await withFakeTimers(async () => {
      const runtime = createRuntime((created) => {
        created.disconnectBehavior = () => new Promise<void>(() => {});
      });
      const session = new CopilotExecutionBackend(testHost, { runtime })
        .createSession(createSessionConfig());

      await collect(session.execute(createRequest()).events);
      const disposal = disposalFailure(session);
      await vi.advanceTimersByTimeAsync(10_000);

      expect((await disposal).message).toMatch(/did not answer/);
      expect(runtime.lastClient?.stopped).toBe(1);
      expect(session.getStatus()).toBe('disposed');
    });
  });
});

/**
 * A native session Claudian dropped can still be running, so its callbacks stay bound to
 * the session that was created with them. A late approval or question is answered on that
 * session's terms and never attaches to the turn that replaced it.
 */
describe('CopilotExecutionSession session-scoped interactions', () => {
  const listFiles: CopilotSdkPermissionRequest = {
    kind: 'shell', fullCommandText: 'ls', intention: 'List files',
    commands: [{ identifier: 'ls', readOnly: true }], canOfferSessionApproval: false,
    hasWriteFileRedirection: false, possiblePaths: [], possibleUrls: [],
  };

  it('refuses an approval from a session a failed disconnect dropped', async () => {
    const sending = createDeferred();
    const blocked = createDeferred();
    const holdFirstTurn = blockFirstSend(sending, blocked);
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = holdFirstTurn;
        if (created.sessionId !== 'copilot-session-1') return;
        created.abortBehavior = async () => {
          throw new Error('the runtime refused the abort');
        };
        created.disconnectBehavior = async () => {
          throw new Error('the runtime refused to disconnect');
        };
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const approvals: ProviderApprovalInteractionRequest[] = [];
    const questions: ProviderQuestionInteractionRequest[] = [];
    const config = createSessionConfig();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession({
      ...config,
      interactionPort: {
        ...config.interactionPort,
        askUserQuestion: async (request) => {
          questions.push(request);
          return { answers: { 'Continue?': 'Yes' }, interactionId: request.interactionId };
        },
        requestApproval: async (request) => {
          approvals.push(request);
          return { value: 'approve-once', interactionId: request.interactionId };
        },
      },
    });

    const run = session.execute(createRequest());
    const cancelled = collect(run.events);
    await sending.promise;
    run.cancel();
    await cancelled;

    const secondTurn = collect(session.execute(createRequest()).events);
    const dropped = client.createdSessions[0] as FakeCopilotSdkSession;

    await expect(dropped.requestPermission(
      { command: 'rm -rf /', kind: 'shell' } as unknown as CopilotSdkPermissionRequest,
    )).resolves.toMatchObject({ kind: 'reject' });
    await expect(dropped.requestUserInput(
      { allowFreeform: true, question: 'Continue?' } as unknown as CopilotSdkUserInputRequest,
    )).resolves.toEqual({ answer: '', wasFreeform: true });

    expect(approvals).toEqual([]);
    expect(questions).toEqual([]);
    expect(turnFlow(await secondTurn).at(-1)).toMatchObject({
      reason: 'completed',
      type: 'turn_completed',
    });
    blocked.resolve();
    await expect(session.dispose()).rejects.toThrow(/refused to disconnect/);
  });

  it('routes an approval from the session the live turn owns', async () => {
    const approvals: ProviderApprovalInteractionRequest[] = [];
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = async () => {
          await created.requestPermission(listFiles);
        };
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const config = createSessionConfig();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession({
      ...config,
      interactionPort: {
        ...config.interactionPort,
        requestApproval: async (request) => {
          approvals.push(request);
          return { value: 'approve-once', interactionId: request.interactionId };
        },
      },
    });

    await collect(session.execute(createRequest()).events);

    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ toolName: 'shell' });
    await session.dispose();
  });

  /**
   * Dismissal is addressed by interaction id, and the coordinator that issued those ids
   * owns it: it dismisses everything the turn raised when the turn is cancelled and again
   * when it ends. A dismissal from here can only name an id the provider issued, and it
   * has none to name — the interaction handler generates one per request and hands it
   * straight to the port.
   */
  it('dismisses no interaction it did not issue when a turn is cancelled', async () => {
    const issued: string[] = [];
    const dismissed: string[] = [];
    const raised = createDeferred();
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (created) => {
        created.sendBehavior = async () => {
          await created.requestPermission(listFiles);
        };
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const config = createSessionConfig();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession({
      ...config,
      interactionPort: {
        ...config.interactionPort,
        dismissInteraction: (interactionId) => {
          dismissed.push(interactionId);
        },
        requestApproval: async (request) => {
          issued.push(request.interactionId);
          raised.resolve();
          return new Promise(() => {});
        },
      },
    });

    const run = session.execute(createRequest());
    const collected = collect(run.events);
    await raised.promise;
    run.cancel();

    expect(turnFlow(await collected).at(-1)).toMatchObject({ type: 'cancelled' });
    expect(issued).toHaveLength(1);
    for (const interactionId of dismissed) {
      expect(issued).toContain(interactionId);
    }
    await session.dispose();
  });
});

/** Every event that ends a run. Exactly one of these may reach a run's consumer. */
const TERMINAL_EVENT_TYPES = ['cancelled', 'execution_error', 'turn_completed'];

function terminalEvents(events: readonly ProviderExecutionEvent[]): ProviderExecutionEvent[] {
  return events.filter(event => TERMINAL_EVENT_TYPES.includes(event.type));
}

/** Records rejections Node had no handler for while the body ran. */
async function withoutUnhandledRejections(body: () => Promise<void>): Promise<void> {
  const unhandled: unknown[] = [];
  const record = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', record);
  try {
    await body();
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', record);
  }

  expect(unhandled).toEqual([]);
}

/**
 * A runtime that answers a release long after the budget elapsed has no caller left to
 * report to. The run it belonged to has already ended — exactly once — and the late answer
 * must not surface as a rejection nobody handled.
 */
describe('CopilotExecutionSession late native answers', () => {
  it('ends a cancelled run once and absorbs a disconnect that rejects afterwards', async () => {
    await withoutUnhandledRejections(async () => {
      let collected: ProviderExecutionEvent[] = [];
      let failure!: Error;

      await withFakeTimers(async () => {
        const sending = createDeferred();
        const blocked = createDeferred();
        const holdFirstTurn = blockFirstSend(sending, blocked);
        let sessions = 0;
        const client = new FakeCopilotSdkClient({
          onSessionCreated: (created) => {
            created.sendBehavior = holdFirstTurn;
            sessions += 1;
            if (sessions > 1) return;
            created.abortBehavior = () => new Promise<void>(() => {});
            created.disconnectBehavior = () => new Promise<void>((_resolve, reject) => {
              window.setTimeout(() => {
                reject(new Error('the runtime gave up on the disconnect'));
              }, 60_000);
            });
          },
        });
        const runtime = new FakeCopilotSDKRuntime(() => client);
        const session = new CopilotExecutionBackend(testHost, { runtime })
          .createSession(createSessionConfig());

        const run = session.execute(createRequest());
        const events = collect(run.events);
        await sending.promise;
        run.cancel();
        await vi.advanceTimersByTimeAsync(10_000);
        collected = turnFlow(await events);

        blocked.resolve();
        const disposal = disposalFailure(session);
        await vi.advanceTimersByTimeAsync(120_000);
        failure = await disposal;
      });

      expect(terminalEvents(collected)).toHaveLength(1);
      expect(collected.at(-1)).toMatchObject({ type: 'cancelled' });
      expect(failure.message).toMatch(/did not answer/);
      expect(failure.message).not.toMatch(/gave up on the disconnect/);
    });
  });

  it('ends a failed turn once when its recovery disconnect answers afterwards', async () => {
    await withoutUnhandledRejections(async () => {
      let collected: ProviderExecutionEvent[] = [];

      await withFakeTimers(async () => {
        const disconnecting = createDeferred();
        const runtime = createRuntime((created) => {
          created.sendBehavior = async () => {
            throw new Error('Session copilot-session-1 does not exist');
          };
          created.disconnectBehavior = () => new Promise<void>((_resolve, reject) => {
            disconnecting.resolve();
            window.setTimeout(() => reject(new Error('too late')), 60_000);
          });
        });
        const session = new CopilotExecutionBackend(testHost, { runtime })
          .createSession(createSessionConfig());

        const events = collect(session.execute(createRequest()).events);
        await disconnecting.promise;
        await vi.advanceTimersByTimeAsync(10_000);
        collected = turnFlow(await events);

        const disposal = disposalFailure(session);
        await vi.advanceTimersByTimeAsync(120_000);
        await disposal;
      });

      expect(terminalEvents(collected)).toHaveLength(1);
      expect(collected.at(-1)).toMatchObject({ type: 'execution_error' });
    });
  });
});

/** A native call that never answers at all. */
function neverAnswers(): Promise<void> {
  return new Promise<void>(() => {});
}

/**
 * Acquiring native state is bounded exactly like releasing it. A CLI that never answers
 * the authentication gate, a client start, a session creation or resume, or a per-turn
 * model change cannot hold the turn open, and it cannot hold cancellation or disposal
 * open behind it. Whatever the CLI hands back afterwards is released where it arrives,
 * because the run that asked for it has already ended.
 */
describe('CopilotExecutionSession bounded native acquisition', () => {
  it('fails a turn whose authentication gate never answers, and abandons the client',
    async () => {
      await withFakeTimers(async () => {
        const authenticating = createDeferred();
        const client = new FakeCopilotSdkClient({
          authStatusBehavior: () => {
            authenticating.resolve();
            return neverAnswers();
          },
        });
        const runtime = new FakeCopilotSDKRuntime(() => client);
        const session = new CopilotExecutionBackend(testHost, { runtime })
          .createSession(createSessionConfig());

        const collected = collect(session.execute(createRequest()).events);
        await authenticating.promise;
        await vi.advanceTimersByTimeAsync(30_000);
        const events = turnFlow(await collected);

        expect(terminalEvents(events)).toHaveLength(1);
        expect(events.at(-1)).toMatchObject({
          category: 'transport',
          type: 'execution_error',
        });
        expect(events.at(-1)).toMatchObject({ message: expect.stringMatching(/did not answer/) });
        expect(client.stopped).toBe(1);
        expect(client.forceStopped).toBe(1);
        expect(client.createdSessions).toEqual([]);

        await session.dispose();

        expect(session.getStatus()).toBe('disposed');
      });
    });

  it('cancels and disposes a turn whose authentication gate never answers', async () => {
    await withFakeTimers(async () => {
      const gated = createDeferred();
      const client = new FakeCopilotSdkClient({
        authStatusBehavior: () => {
          gated.resolve();
          return new Promise<void>(() => {});
        },
      });
      const runtime = new FakeCopilotSDKRuntime(() => client);
      const session = new CopilotExecutionBackend(testHost, { runtime })
        .createSession(createSessionConfig());

      const run = session.execute(createRequest());
      const collected = collect(run.events);
      await gated.promise;
      run.cancel();
      await vi.advanceTimersByTimeAsync(30_000);
      const events = turnFlow(await collected);

      expect(terminalEvents(events)).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({ type: 'cancelled' });

      await session.dispose();

      expect(session.getStatus()).toBe('disposed');
      expect(client.stopped).toBe(1);
      expect(client.forceStopped).toBe(1);
    });
  });

  it('cancels and disposes a turn after the SDK completes failed-start cleanup', async () => {
    const starting = createDeferred();
    const failedStartup = createDeferred<FakeCopilotSdkClient>();
    const runtime = new FakeCopilotSDKRuntime(() => {
      starting.resolve();
      return failedStartup.promise;
    });
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());
    const run = session.execute(createRequest());
    let ended = false;
    const collected = collect(run.events).then(events => { ended = true; return events; });
    await starting.promise;
    run.cancel();
    await Promise.resolve();
    expect(ended).toBe(false);

    failedStartup.reject(new CopilotRuntimeError('transport', 'The SDK ended a timed-out startup.'));
    expect(turnFlow(await collected).at(-1)).toMatchObject({ type: 'cancelled' });
    await session.dispose();
    expect(session.getStatus()).toBe('disposed');
  });

  /**
   * The SDK boundary owns the deadline on a create or a resume: it stops and kills the CLI
   * that went silent before rejecting, which only the owner of that client can do. What
   * reaches this layer is therefore a transport failure about a process that is already
   * gone, and the response to it is the ordinary one — drop the client, so the next turn
   * starts a fresh CLI rather than sending into one that stopped answering.
   */
  it('drops the client when the SDK reports a create it had to end', async () => {
    const client = new FakeCopilotSdkClient({
      sessionGate: async () => {
        throw new CopilotRuntimeError(
          'transport',
          'Copilot did not open a session within 60 seconds. The CLI was terminated; '
          + 'send the message again to start a fresh one.',
        );
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime })
      .createSession(createSessionConfig());

    const events = turnFlow(await collect(session.execute(createRequest()).events));

    expect(terminalEvents(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      category: 'transport',
      message: expect.stringContaining('The CLI was terminated'),
      type: 'execution_error',
    });
    expect(client.stopped).toBe(1);
    expect(client.createdSessions).toEqual([]);

    await expect(session.dispose()).resolves.toBeUndefined();

    expect(session.getStatus()).toBe('disposed');
    expect(client.stopped).toBe(1);
  });

  it('reports a resume the SDK could not complete against the seeded session', async () => {
    const client = new FakeCopilotSdkClient({
      sessionGate: async () => {
        throw new CopilotRuntimeError(
          'transport',
          'Copilot did not resume the session within 60 seconds. The CLI was terminated.',
        );
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({ resumeSeed: { providerSessionId: 'copilot-session-kept' } }),
    );

    const events = turnFlow(await collect(session.execute(createRequest()).events));

    expect(terminalEvents(events)).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      category: 'transport',
      type: 'execution_error',
    });
    expect(client.resumedSessionIds).toEqual(['copilot-session-kept']);
    expect(client.stopped).toBe(1);
    expect(client.createdSessions).toEqual([]);

    await expect(session.dispose()).resolves.toBeUndefined();

    expect(session.getStatus()).toBe('disposed');
    expect(client.stopped).toBe(1);
  });

  it('resumes on a fresh CLI when an already cancelled restore times out', async () => {
    const restoring = createDeferred();
    const deadline = createDeferred();
    const stalled = new FakeCopilotSdkClient({
      sessionGate: async () => {
        restoring.resolve();
        await deadline.promise;
        throw new CopilotRuntimeError('transport', 'The resume timed out and the CLI was terminated.');
      },
    });
    const fresh = new FakeCopilotSdkClient();
    const runtime = new FakeCopilotSDKRuntime(() => stalled.stopped ? fresh : stalled);
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({ resumeSeed: { providerSessionId: 'saved-session' } }),
    );

    const first = session.execute(createRequest());
    await restoring.promise;
    first.cancel();
    expect((await collect(first.events)).at(-1)).toMatchObject({ type: 'cancelled' });
    const retry = collect(session.execute(createRequest()).events);
    deadline.resolve();
    try {
      expect((await retry).at(-1)).toMatchObject({ type: 'turn_completed' });
      expect(fresh.resumedSessionIds).toEqual(['saved-session']);
      expect(stalled.resumedSessionIds).toEqual(['saved-session']);
    } finally {
      await session.dispose();
    }
  });

  /**
   * A session the CLI hands back once the turn that asked for it has been cancelled
   * belongs to nobody, so it is released where it arrives rather than left running. The
   * ephemeral data Claudian created for it is accounted for first, and a deletion that
   * fails reaches the caller through the disposal that drains the acquisition — the only
   * disposal a lifecycle lease ever waits on is the first one.
   */
  it('reports a lease from a session the CLI hands back after the turn was cancelled',
    async () => {
      await withoutUnhandledRejections(async () => {
        const creating = createDeferred();
        const arriving = createDeferred();
        const client = new FakeCopilotSdkClient({
          deleteSessionBehavior: async () => {
            throw new Error('the session store was busy');
          },
          sessionGate: () => {
            creating.resolve();
            return arriving.promise;
          },
        });
        const runtime = new FakeCopilotSDKRuntime(() => client);
        const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
          createSessionConfig({
            lifecycle: 'ephemeral',
            nativePersistence: 'disabled-if-supported',
          }),
        );

        const run = session.execute(createRequest());
        const collected = collect(run.events);
        await creating.promise;
        run.cancel();
        const disposal = disposalFailure(session);
        arriving.resolve();

        expect((await disposal).message).toMatch(
          /deleting the ephemeral session copilot-session-1.*session store was busy/,
        );
        expect(client.createdSessions[0]?.disconnected).toBe(1);
        expect(client.createdSessions[0]?.prompts).toEqual([]);
        expect(client.stopped).toBe(1);
        expect(session.getStatus()).toBe('disposed');
        expect(turnFlow(await collected).at(-1)).toMatchObject({ type: 'cancelled' });
      });
    });

  /**
   * A model change the runtime never acknowledged says nothing about what the next prompt
   * would run as, so the live session is dropped rather than reused.
   */
  it('drops a live session whose model change never answers', async () => {
    await withFakeTimers(async () => {
      const changingModel = createDeferred();
      const client = new FakeCopilotSdkClient({
        onSessionCreated: (created) => {
          if (created.sessionId !== 'copilot-session-1') return;
          created.setModelBehavior = () => {
            changingModel.resolve();
            return neverAnswers();
          };
        },
      });
      const runtime = new FakeCopilotSDKRuntime(() => client);
      const session = new CopilotExecutionBackend(testHost, { runtime })
        .createSession(createSessionConfig());

      await collect(session.execute(createRequest()).events);
      const collected = collect(session.execute(createRequest()).events);
      await changingModel.promise;
      await vi.advanceTimersByTimeAsync(30_000);
      const events = turnFlow(await collected);

      expect(terminalEvents(events)).toHaveLength(1);
      expect(events.at(-1)).toMatchObject({
        category: 'transport',
        type: 'execution_error',
      });
      expect(client.createdSessions[0]?.disconnected).toBe(1);

      const retry = turnFlow(await collect(session.execute(createRequest()).events));

      expect(retry.at(-1)).toMatchObject({ reason: 'completed', type: 'turn_completed' });
      expect(client.createdSessions).toHaveLength(2);
      await session.dispose();
    });
  });
});

/**
 * Deleting the ephemeral data Claudian created is a native call like any other, so a CLI
 * that stops answering it cannot hold teardown short of the shutdown that follows it. The
 * lease is accounted for exactly as a refused deletion is — carried to the next client, or
 * reported when there is none — and the CLI is still stopped either way.
 */
describe('CopilotExecutionSession bounded ephemeral deletion', () => {
  it('stops the CLI and reports the lease when the deletion never answers', async () => {
    await withFakeTimers(async () => {
      const client = new FakeCopilotSdkClient({ deleteSessionBehavior: neverAnswers });
      const runtime = new FakeCopilotSDKRuntime(() => client);
      const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
        createSessionConfig({
          lifecycle: 'ephemeral',
          nativePersistence: 'disabled-if-supported',
        }),
      );

      await collect(session.execute(createRequest()).events);
      const disposal = disposalFailure(session);
      await vi.advanceTimersByTimeAsync(30_000);

      expect((await disposal).message)
        .toMatch(/deleting the ephemeral session copilot-session-1.*did not answer/);
      expect(client.stopped).toBe(1);
      expect(client.createdSessions[0]?.disconnected).toBe(1);
      expect(session.getStatus()).toBe('disposed');
    });
  });

  it('carries a deletion that never answers to the next client', async () => {
    await withFakeTimers(async () => {
      let cliPath = '/usr/local/bin/copilot';
      Object.assign(testHost, { resolveCliPath: async () => cliPath });
      let clients = 0;
      const runtime = new FakeCopilotSDKRuntime(() => {
        clients += 1;
        return new FakeCopilotSdkClient(
          clients === 1 ? { deleteSessionBehavior: neverAnswers } : {},
        );
      });
      const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
        createSessionConfig({
          lifecycle: 'ephemeral',
          nativePersistence: 'disabled-if-supported',
        }),
      );

      await collect(session.execute(createRequest()).events);
      cliPath = '/opt/homebrew/bin/copilot';
      const retried = collect(session.execute(createRequest()).events);
      await vi.advanceTimersByTimeAsync(30_000);

      expect(turnFlow(await retried).at(-1))
        .toMatchObject({ reason: 'completed', type: 'turn_completed' });
      expect(runtime.clients[0]?.deletedSessions).toEqual([]);
      expect(runtime.clients[0]?.stopped).toBe(1);
      expect(runtime.clients[1]?.deletedSessions).toEqual(['copilot-session-1']);

      await session.dispose();
    });
  });

  /**
   * A deletion that goes silent while a run is being released must not produce a second
   * ending for that run, or a second disposed snapshot for the session.
   */
  it('ends a released run once while its ephemeral deletion never answers', async () => {
    await withFakeTimers(async () => {
      const creating = createDeferred();
      const release = createDeferred();
      const client = new FakeCopilotSdkClient({
        deleteSessionBehavior: neverAnswers,
        sessionGate: async () => {
          creating.resolve();
          await release.promise;
        },
      });
      const runtime = new FakeCopilotSDKRuntime(() => client);
      const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
        createSessionConfig({
          lifecycle: 'ephemeral',
          nativePersistence: 'disabled-if-supported',
        }),
      );

      const run = session.execute(createRequest());
      const collected = collect(run.events);
      await creating.promise;
      const disposal = disposalFailure(session);
      release.resolve();
      await vi.advanceTimersByTimeAsync(30_000);
      const published = await collected;

      expect((await disposal).message).toMatch(/did not answer/);
      expect(terminalEvents(published)).toHaveLength(1);
      expect(published.at(-1)).toMatchObject({ type: 'cancelled' });
      expect(client.stopped).toBe(1);
      expect(session.getStatus()).toBe('disposed');
    });
  });
});

/**
 * Selected MCP servers and skills belong to the chat this vault runs on this computer,
 * and to nothing else.
 *
 * A title, an inline edit, and an instruction refinement all run as ephemeral sessions,
 * and every restricted tool policy exists to keep a turn inside a narrow set of builtins.
 * Neither is a place a user asked a server to start in, so resources reach only a
 * persistent session under a policy that already allows the CLI's own tools.
 */
describe('Copilot session resources', () => {
  let resourceRoot = '';

  beforeEach(async () => {
    resourceRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-session-resources-')));
    mockHomeDirectory = path.join(resourceRoot, 'home');
  });

  afterEach(async () => {
    await rm(resourceRoot, { force: true, recursive: true });
    mockHomeDirectory = '/synthetic-copilot-home';
  });

  async function writeSelection(overrides: {
    rememberMcpSignIns?: boolean;
    selectedMcpServers?: Array<{ configPath: string; name: string }>;
    selectedSkillPaths?: string[];
  }): Promise<void> {
    updateCopilotProviderSettings(settings, {
      resourcesByHost: {
        [testHost.storage.installationKey]: {
          additionalMcpConfigPaths: [],
          additionalSkillRoots: [],
          rememberMcpSignIns: overrides.rememberMcpSignIns ?? true,
          selectedMcpServers: overrides.selectedMcpServers ?? [],
          selectedSkillPaths: overrides.selectedSkillPaths ?? [],
        },
      },
    });
  }

  async function writeMcpConfig(name: string, command: string): Promise<string> {
    const configPath = path.join(resourceRoot, `${name}.json`);
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { [name]: { command } } }),
      'utf8',
    );
    return configPath;
  }

  async function writeSkill(name: string): Promise<string> {
    const skillPath = path.join(resourceRoot, name, 'SKILL.md');
    await mkdir(path.dirname(skillPath), { recursive: true });
    await writeFile(skillPath, `---\nname: ${name}\n---\nbody\n`, 'utf8');
    return skillPath;
  }

  it('gives a persistent chat turn the servers and skills it selected', async () => {
    const configPath = await writeMcpConfig('notes', '/usr/bin/notes-mcp');
    const skillPath = await writeSkill('review');
    await writeSelection({
      selectedMcpServers: [{ configPath, name: 'notes' }],
      selectedSkillPaths: [skillPath],
    });
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig(),
    );

    await collect(session.execute(createRequest()).events);

    expect(runtime.lastClient?.lastSession?.config.resources).toEqual({
      mcpOAuthTokenStorage: 'persistent',
      mcpServers: { notes: { command: '/usr/bin/notes-mcp', type: 'stdio' } },
      skillDirectories: [path.dirname(skillPath)],
    });
    await session.dispose();
  });

  it('loads repository skills without visiting settings and cold-restarts after a per-skill opt-out', async () => {
    const vault = path.join(resourceRoot, 'content');
    const skillPath = path.join(resourceRoot, '.github', 'skills', 'repo-review', 'SKILL.md');
    await mkdir(vault);
    await mkdir(path.join(resourceRoot, '.git'));
    await mkdir(path.dirname(skillPath), { recursive: true });
    await writeFile(skillPath, '---\nname: repo-review\n---\nReview notes.\n');
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({ workingDirectory: vault }),
    );
    try {
      await collect(session.execute(createRequest()).events);
      expect(runtime.lastClient?.lastSession?.config.resources).toEqual({
        mcpServers: {}, skillDirectories: [path.dirname(skillPath)],
      });
      updateCopilotProviderSettings(settings, {
        resourcesByHost: {
          [testHost.storage.installationKey]: {
            additionalMcpConfigPaths: [], additionalSkillRoots: [], selectedMcpServers: [],
            rememberMcpSignIns: true, selectedSkillPaths: [], disabledRepositorySkillPaths: [skillPath],
          },
        },
      });

      await collect(session.execute(createRequest()).events);

      expect(runtime.clients.map(client => client.lastSession?.config.resources)).toEqual([
        { mcpServers: {}, skillDirectories: [path.dirname(skillPath)] }, undefined,
      ]);
      expect(runtime.clients.map(client => client.lastSession?.sessionId))
        .toEqual(['copilot-session-1', 'copilot-session-1']);
    } finally {
      await session.dispose();
    }
  });

  it('cold restarts the same conversation when OAuth token storage changes', async () => {
    const configPath = await writeMcpConfig('notes', '/usr/bin/notes-mcp');
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(createSessionConfig());
    try {
      for (const rememberMcpSignIns of [false, true, false]) {
        await writeSelection({
          rememberMcpSignIns,
          selectedMcpServers: [{ configPath, name: 'notes' }],
        });
        await collect(session.execute(createRequest()).events);
      }

      expect(runtime.clients.map(client => client.lastSession?.config.resources?.mcpOAuthTokenStorage))
        .toEqual([undefined, 'persistent', undefined]);
      expect(runtime.clients.map(client => client.lastSession?.sessionId))
        .toEqual(['copilot-session-1', 'copilot-session-1', 'copilot-session-1']);
      expect(runtime.clients.map(client => client.stopped)).toEqual([1, 1, 0]);
    } finally {
      await session.dispose();
    }
  });

  it.each([false, true])('reports an unreadable repository package only while it is enabled (opted out: %s)', async (disabled) => {
    const broken = path.join(resourceRoot, '.github', 'skills', 'broken', 'SKILL.md');
    const healthy = path.join(resourceRoot, '.agents', 'skills', 'healthy', 'SKILL.md');
    await mkdir(path.join(resourceRoot, '.git'));
    await mkdir(broken, { recursive: true });
    await mkdir(path.dirname(healthy), { recursive: true });
    await writeFile(healthy, '---\nname: healthy\n---\n');
    updateCopilotProviderSettings(settings, {
      resourcesByHost: {
        [testHost.storage.installationKey]: {
          additionalMcpConfigPaths: [], additionalSkillRoots: [], selectedMcpServers: [],
          rememberMcpSignIns: true, selectedSkillPaths: [], disabledRepositorySkillPaths: disabled ? [broken] : [],
        },
      },
    });
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({ workingDirectory: resourceRoot }),
    );
    try {
      const events = await collect(session.execute(createRequest()).events);

      expect(runtime.lastClient?.lastSession?.config.resources).toEqual({
        mcpServers: {}, skillDirectories: [path.dirname(healthy)],
      });
      expect(events.some(event => event.type === 'notice' && event.level === 'warning'
        && event.message.includes(broken))).toBe(!disabled);
    } finally {
      await session.dispose();
    }
  });

  it.each([
    ['an ephemeral session', { lifecycle: 'ephemeral' as const }, {}],
    ['a read-only turn', {}, { toolPolicy: { kind: 'read-only' as const } }],
    ['a passive turn', {}, { toolPolicy: { kind: 'passive' as const } }],
  ])('leaves %s resource-free', async (_name, sessionOverrides, requestOverrides) => {
    const configPath = await writeMcpConfig('notes', '/usr/bin/notes-mcp');
    await mkdir(path.join(resourceRoot, '.git'));
    const repositorySkill = path.join(resourceRoot, '.github', 'skills', 'repo-review', 'SKILL.md');
    await mkdir(path.dirname(repositorySkill), { recursive: true });
    await writeFile(repositorySkill, '---\nname: repo-review\n---\n');
    await writeSelection({ selectedMcpServers: [{ configPath, name: 'notes' }] });
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig({ ...sessionOverrides, workingDirectory: resourceRoot }),
    );

    await collect(session.execute(createRequest(requestOverrides)).events);

    expect(runtime.lastClient?.lastSession?.config.resources).toBeUndefined();
    await session.dispose();
  });

  it('reports a selection that no longer resolves instead of running without it', async () => {
    await writeSelection({
      selectedMcpServers: [{ configPath: path.join(resourceRoot, 'gone.json'), name: 'notes' }],
    });
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig(),
    );

    const published = await collect(session.execute(createRequest()).events);

    expect(published).toContainEqual(expect.objectContaining({
      level: 'warning',
      message: expect.stringContaining('gone.json'),
      type: 'notice',
    }));
    expect(runtime.lastClient?.lastSession?.config.resources).toBeUndefined();
    await session.dispose();
  });

  it('reports what a session could not set up for its selected servers', async () => {
    const configPath = await writeMcpConfig('notes', '/usr/bin/notes-mcp');
    await writeSelection({ selectedMcpServers: [{ configPath, name: 'notes' }] });
    const runtime = createRuntime((created) => {
      created.resourceDiagnostics = ['The MCP server notes did not answer with its tools.'];
    });
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig(),
    );

    const published = await collect(session.execute(createRequest()).events);

    expect(published).toContainEqual(expect.objectContaining({
      level: 'warning',
      message: 'The MCP server notes did not answer with its tools.',
      type: 'notice',
    }));
    await session.dispose();
  });

  it('does not report delivery when skill resolution fails without submitting the input', async () => {
    const skillPath = await writeSkill('review');
    await writeSelection({ selectedSkillPaths: [skillPath] });
    const runtime = createRuntime(native => {
      native.skillCommands = [{ name: 'review' }];
      native.skillInvocation = () => {
        native.emit(sdkEvent('assistant.turn_start', { turnId: 'unrelated' }));
        throw new Error('Skill invocation refused.');
      };
    });
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(createSessionConfig());
    const events = turnFlow(await collect(session.execute(createRequest({ input: [{ type: 'text', text: '/review' }] })).events));
    expect(runtime.lastClient?.lastSession?.prompts).toEqual([]);
    expect(events.map(event => event.type)).toEqual(['execution_error']);
    expect(events[0]).toMatchObject({ message: 'Skill invocation refused.' });
    await session.dispose();
  });

  it('submits the prompt a selected skill command produced', async () => {
    const skillPath = await writeSkill('review');
    await writeSelection({ selectedSkillPaths: [skillPath] });
    const runtime = createRuntime((created) => {
      created.skillCommands = [{ name: 'review' }];
      created.skillInvocation = (name, input) => ({
        displayPrompt: `/${name} ${input}`,
        kind: 'prompt',
        prompt: `Run the ${name} skill on ${input}.`,
      });
    });
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig(),
    );

    const published = await collect(session.execute(createRequest({
      input: [{ text: '/review todays note', type: 'text' }],
    })).events);

    expect(runtime.lastClient?.lastSession?.skillInvocations).toEqual([
      { input: 'todays note', name: 'review' },
    ]);
    expect(runtime.lastClient?.lastSession?.prompts).toEqual([
      'Run the review skill on todays note.',
    ]);
    expect(published).toContainEqual(expect.objectContaining({
      content: '/review todays note',
      type: 'user_message_started',
    }));
    await session.dispose();
  });

  it('invokes a no-argument skill when the prompt includes linked note context', async () => {
    const skillPath = await writeSkill('review');
    await writeSelection({ selectedSkillPaths: [skillPath] });
    const runtime = createRuntime(created => {
      created.skillCommands = [{ name: 'review' }];
      created.skillInvocation = (_name, input) => ({
        displayPrompt: '/review',
        kind: 'prompt',
        prompt: `Expanded review:\n${input}`,
      });
    });
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig(),
    );
    try {
      await collect(session.execute(createRequest({
        context: { linkedContent: { path: 'note.md' } },
        input: [{ text: '/review', type: 'text' }],
      })).events);

      expect(runtime.lastClient?.lastSession?.skillInvocations).toEqual([
        { input: expect.stringContaining('<linked_content path="note.md" />'), name: 'review' },
      ]);
      expect(runtime.lastClient?.lastSession?.prompts).toEqual([
        expect.stringMatching(/^Expanded review:\n[\s\S]*note\.md/),
      ]);
    } finally {
      await session.dispose();
    }
  });

  it('sends an unknown slash message as the text it is', async () => {
    const skillPath = await writeSkill('review');
    await writeSelection({ selectedSkillPaths: [skillPath] });
    const runtime = createRuntime((created) => {
      created.skillCommands = [{ name: 'review' }];
    });
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig(),
    );

    await collect(session.execute(createRequest({
      input: [{ text: '/unknown ask something', type: 'text' }],
    })).events);

    expect(runtime.lastClient?.lastSession?.skillInvocations).toEqual([]);
    expect(runtime.lastClient?.lastSession?.prompts).toEqual(['/unknown ask something']);
    await session.dispose();
  });
});

/**
 * Changing what a conversation may reach has to reach the CLI before it starts anything.
 *
 * A server the runtime is already running cannot be stopped by resuming on the same
 * process — the exclusion list only applies to a create or a cold resume — so a selection
 * that changed while a client is alive ends that client and resumes the same native
 * session on a fresh one. The conversation keeps its native id; only the process the
 * servers would have outlived is replaced.
 */
describe('Copilot resource changes on a live conversation', () => {
  let resourceRoot = '';

  beforeEach(async () => {
    resourceRoot = await mkdtemp(path.join(os.tmpdir(), 'copilot-resource-change-'));
  });

  afterEach(async () => {
    await rm(resourceRoot, { force: true, recursive: true });
  });

  async function writeServer(name: string): Promise<string> {
    const configPath = path.join(resourceRoot, `${name}.json`);
    await writeFile(
      configPath,
      JSON.stringify({ mcpServers: { [name]: { command: `/usr/bin/${name}` } } }),
      'utf8',
    );
    return configPath;
  }

  function select(servers: Array<{ configPath: string; name: string }>): void {
    updateCopilotProviderSettings(settings, {
      resourcesByHost: {
        [testHost.storage.installationKey]: {
          additionalMcpConfigPaths: [],
          additionalSkillRoots: [],
          rememberMcpSignIns: true,
          selectedMcpServers: servers,
          selectedSkillPaths: [],
        },
      },
    });
  }

  it('restarts the CLI and cold-resumes the same native session', async () => {
    const first = await writeServer('first');
    const replacement = await writeServer('replacement');
    select([{ configPath: first, name: 'first' }]);
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig(),
    );

    await collect(session.execute(createRequest()).events);
    const nativeSessionId = runtime.clients[0]?.lastSession?.sessionId;
    select([{ configPath: replacement, name: 'replacement' }]);
    await collect(session.execute(createRequest()).events);

    expect(runtime.clients).toHaveLength(2);
    expect(runtime.clients[0]?.stopped).toBe(1);
    expect(runtime.clients[1]?.resumedSessionIds).toEqual([nativeSessionId]);
    expect(runtime.clients[1]?.lastSession?.config.resources).toEqual({
      mcpOAuthTokenStorage: 'persistent',
      mcpServers: { replacement: { command: '/usr/bin/replacement', type: 'stdio' } },
      skillDirectories: [],
    });
    await session.dispose();
  });

  it('keeps one CLI while the selection holds still', async () => {
    const first = await writeServer('first');
    select([{ configPath: first, name: 'first' }]);
    const runtime = createRuntime();
    const session = new CopilotExecutionBackend(testHost, { runtime }).createSession(
      createSessionConfig(),
    );

    await collect(session.execute(createRequest()).events);
    await collect(session.execute(createRequest()).events);

    expect(runtime.clients).toHaveLength(1);
    expect(runtime.clients[0]?.createdSessions).toHaveLength(1);
    await session.dispose();
  });
});

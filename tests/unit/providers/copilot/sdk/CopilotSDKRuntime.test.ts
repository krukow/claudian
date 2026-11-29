// @test-ci {"native":true}
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type { CopilotClientOptions, CopilotSession, SessionEvent, SessionOptionsBase } from '@microsoft/copilot-sdk';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import type { ProviderApprovalInteractionRequest, ProviderInteractionPort } from '@/core/execution';
import { CopilotInteractionHandler } from '@/providers/copilot/execution/CopilotInteractionHandler';
import { CopilotClientFactory } from '@/providers/copilot/sdk/CopilotClientFactory';
import type {
  CopilotSdkClient,
  CopilotSdkPermissionPrompt,
  CopilotSdkPermissionRequest,
  CopilotSdkPermissionResult,
  CopilotSdkSession,
  CopilotSdkSessionConfig,
} from '@/providers/copilot/sdk/CopilotSDKPort';
import { copilotSDKRuntime } from '@/providers/copilot/sdk/CopilotSDKRuntime';
import type { CopilotPermissionMode } from '@/providers/copilot/settings';

import { createDeferred, type Deferred } from './FakeCopilotSDKRuntime';

type NativePermissionMode = 'off' | 'on' | 'auto';
const fixtureStateDirectory = path.resolve('synthetic-state', 'copilot');
type NativeOptionsUpdate = Parameters<CopilotSession['rpc']['options']['update']>[0];
type NativeWarning = Extract<SessionEvent, { type: 'session.warning' }>;
interface NativeMcpSignInRequest {
  readonly serverName: string;
  readonly clientName: string;
  readonly callbackSuccessMessage: string;
}

/** The SDK session surface the wrapper drives, with only the turn controls under test. */
class FakeSdkCopilotSession {
  static readonly instances: FakeSdkCopilotSession[] = [];
  aborted = 0;
  disconnected = 0;
  readonly disabledSkills: string[] = [];
  readonly invocations: Array<{ input?: string; name: string }> = [];
  readonly optionUpdates: NativeOptionsUpdate[] = [];
  serverListings = 0;
  readonly toolListings: string[] = [];
  readonly permissionInputs: string[] = [];
  readonly policyUpdates: NativeOptionsUpdate[] = [];
  readonly permissionResponses: Array<{
    requestId: string;
    result: Exclude<CopilotSdkPermissionResult, { kind: 'no-result' }>;
  }> = [];
  permissionMode: NativePermissionMode = 'off';
  readonly sentProfiles: Array<{ mode: NativePermissionMode; prompt: string }> = [];
  readonly modelChanges: string[] = [];
  readonly mcpSignInRequests: NativeMcpSignInRequest[] = [];
  private readonly permissionWaiters = new Map<string, Deferred<void>>();
  private readonly warningListeners = new Set<(event: NativeWarning) => void>();

  constructor(readonly sessionId: string, public config?: SessionOptionsBase) {
    FakeSdkCopilotSession.instances.push(this);
  }

  readonly rpc = {
    abort: async () => {
      this.aborted += 1;
      return await FakeSdkCopilotClient.behavior.abort?.() ?? { success: true };
    },
    commands: {
      invoke: async (params: { input?: string; name: string }) => {
        if (params.name === 'permissions') {
          this.permissionInputs.push(params.input ?? '');
          const result = await FakeSdkCopilotClient.behavior.configurePermissions?.(params.input ?? '')
            ?? { kind: 'text', text: 'Permission mode configured.' };
          if (result && typeof result === 'object' && 'kind' in result && result.kind === 'text') {
            this.permissionMode = params.input === 'allow-all' ? 'on' : params.input === 'assisted' ? 'auto' : 'off';
          }
          return result;
        }
        this.invocations.push(params);
        return FakeSdkCopilotClient.behavior.invokeCommand?.(params)
          ?? { displayPrompt: `/${params.name}`, kind: 'agent-prompt', prompt: 'expanded' };
      },
      list: async () => ({ commands: FakeSdkCopilotClient.behavior.commands ?? [] }),
    },
    mcp: {
      oauth: {
        login: async (params: NativeMcpSignInRequest) => {
          this.mcpSignInRequests.push(params);
          return FakeSdkCopilotClient.behavior.mcpLogin?.(params) ?? {};
        },
      },
      list: async () => {
        this.serverListings += 1;
        return FakeSdkCopilotClient.behavior.listServers?.(this.serverListings)
          ?? { servers: [] };
      },
      listTools: async (params: { serverName: string }) => {
        this.toolListings.push(params.serverName);
        return FakeSdkCopilotClient.behavior.listTools?.(params.serverName)
          ?? { tools: [] };
      },
    },
    options: {
      update: async (params: NativeOptionsUpdate) => {
        if (params.experiments) {
          this.policyUpdates.push(params);
        } else {
          this.optionUpdates.push(params);
          await FakeSdkCopilotClient.behavior.updateOptions?.();
        }
        return { success: true, pluginHookCount: 0 };
      },
    },
    remote: {
      disable: async () => { await FakeSdkCopilotClient.behavior.disableRemote?.(); },
    },
    permissions: {
      handlePendingPermissionRequest: async (params: {
        requestId: string;
        result: Exclude<CopilotSdkPermissionResult, { kind: 'no-result' }>;
      }) => {
        this.permissionResponses.push(params);
        await FakeSdkCopilotClient.behavior.respondToPermission?.();
        this.permissionWaiters.get(params.requestId)?.resolve();
        return { success: true };
      },
    },
    skills: {
      disable: async (params: { name: string }) => {
        this.disabledSkills.push(params.name);
        await FakeSdkCopilotClient.behavior.disableSkill?.();
      },
      ensureLoaded: async () => { await FakeSdkCopilotClient.behavior.ensureSkills?.(); },
      list: async () => {
        await FakeSdkCopilotClient.behavior.listSkills?.();
        return { skills: FakeSdkCopilotClient.behavior.skills ?? [] };
      },
    },
  };

  async sendAndWait(prompt: string): Promise<void> {
    this.sentProfiles.push({ mode: this.permissionMode, prompt });
    await FakeSdkCopilotClient.behavior.send?.(this, prompt);
  }

  on(_type: 'session.warning', listener: (event: NativeWarning) => void): () => void {
    this.warningListeners.add(listener);
    return () => { this.warningListeners.delete(listener); };
  }

  async setModel(model: string): Promise<void> {
    this.modelChanges.push(model);
    await FakeSdkCopilotClient.behavior.setModel?.();
  }

  async dispatchEvent(event: SessionEvent): Promise<void> {
    if (event.type === 'session.warning') this.warningListeners.forEach(listener => listener(event));
    // The SDK invokes its permission callback before public event subscribers.
    const response = event.type === 'permission.requested' && !event.data.resolvedByHook
      && this.disconnected === 0
      ? this.config?.permissions?.onRequest?.(event.data.permissionRequest, {
        sessionId: this.sessionId, promptRequest: event.data.promptRequest,
      })
      : undefined;
    this.config?.events?.onEvent?.(event);
    const attributed = await response;
    const result = attributed?.kind === 'attributed' ? attributed.result : attributed;
    if (event.type === 'permission.requested' && result && result.kind !== 'no-result'
      && this.disconnected === 0) {
      await this.rpc.permissions.handlePendingPermissionRequest({
        requestId: event.data.requestId,
        result,
      });
    }
  }

  waitForPermissionResponse(requestId: string): Promise<void> {
    const waiter = createDeferred();
    this.permissionWaiters.set(requestId, waiter);
    return waiter.promise;
  }

  async disconnect(): Promise<void> {
    this.disconnected += 1;
    await FakeSdkCopilotClient.behavior.disconnect?.();
  }
}

/**
 * The real `@microsoft/copilot-sdk` client, restated with only the shutdown surface these
 * tests exercise. `stop` resolves with the errors it could not recover from instead of
 * rejecting, which is the behaviour the wrapper has to account for.
 */
class FakeSdkCopilotClient {
  static readonly instances: FakeSdkCopilotClient[] = [];
  static behavior: {
    abort?: () => Promise<{ success: boolean; error?: string }>;
    commands?: Array<{ description?: string; kind: string; name: string }>;
    createSession?: (config: SessionOptionsBase) => Promise<FakeSdkCopilotSession>;
    deleteSession?: () => Promise<void>;
    disconnect?: () => Promise<void>;
    disableRemote?: () => Promise<void>;
    disableSkill?: () => Promise<void>;
    discoverMcp?: () => Promise<{ servers: Array<{ name: string }> }>;
    ensureSkills?: () => Promise<void>;
    invokeCommand?: (params: { input?: string; name: string }) => Promise<unknown>;
    listServers?: (attempt: number) => Promise<{
      host?: { failedServers?: Record<string, { message: string }> };
      servers: Array<{ error?: string; name: string; status: string }>;
    }>;
    listTools?: (serverName: string) => Promise<{ tools: Array<{ name: string }> }>;
    listSkills?: () => Promise<void>;
    mcpLogin?: (params: NativeMcpSignInRequest) => Promise<{ authorizationUrl?: string }>;
    resumeSession?: () => Promise<FakeSdkCopilotSession>;
    respondToPermission?: () => Promise<void>;
    send?: (session: FakeSdkCopilotSession, prompt: string) => Promise<void>;
    configurePermissions?: (input: string) => Promise<unknown>;
    setModel?: () => Promise<void>;
    skills?: Array<{
      commandName?: string;
      name: string;
      path?: string;
      userInvocable?: boolean;
    }>;
    start?: () => Promise<void>;
    stop?: () => Promise<Error[]>;
    forceStop?: () => Promise<void>;
    updateOptions?: () => Promise<void>;
  } = {};

  forceStopped = 0;
  started = 0;
  stopped = 0;
  readonly discoveryRequests: Array<{ workingDirectory?: string }> = [];
  readonly sessionConfigs: SessionOptionsBase[] = [];
  readonly deletedSessions: string[] = [];

  constructor(readonly options: CopilotClientOptions) {
    FakeSdkCopilotClient.instances.push(this);
  }

  readonly rpc = {
    mcp: {
      discover: async (params: { workingDirectory?: string }) => {
        this.discoveryRequests.push(params);
        return (await FakeSdkCopilotClient.behavior.discoverMcp?.()) ?? { servers: [] };
      },
    },
  };

  async start(): Promise<void> {
    this.started += 1;
    await FakeSdkCopilotClient.behavior.start?.();
  }

  async getAuthStatus(): Promise<{ isAuthenticated: boolean }> {
    return { isAuthenticated: true };
  }

  async createSession(config: SessionOptionsBase): Promise<FakeSdkCopilotSession> {
    this.sessionConfigs.push(config);
    const session = (await FakeSdkCopilotClient.behavior.createSession?.(config))
      ?? new FakeSdkCopilotSession('copilot-session-1');
    session.config = config;
    return session;
  }

  async resumeSession(
    sessionId: string,
    config: SessionOptionsBase,
  ): Promise<FakeSdkCopilotSession> {
    this.sessionConfigs.push(config);
    const session = (await FakeSdkCopilotClient.behavior.resumeSession?.())
      ?? new FakeSdkCopilotSession(sessionId);
    session.config = config;
    return session;
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.deletedSessions.push(sessionId);
    await FakeSdkCopilotClient.behavior.deleteSession?.();
  }

  async stop(): Promise<Error[]> {
    this.stopped += 1;
    return (await FakeSdkCopilotClient.behavior.stop?.()) ?? [];
  }

  async forceStop(): Promise<void> {
    this.forceStopped += 1;
    await FakeSdkCopilotClient.behavior.forceStop?.();
  }
}

vi.mock('@/providers/copilot/sdk/copilotSDKModule', () => ({
  CopilotClient: FakeSdkCopilotClient,
  RuntimeConnection: { forSpawnedStdio: (options: object) => ({ kind: 'spawned-stdio', ...options }) },
}));

/** A native call that never answers, used to prove the budget bounds it. */
function neverAnswers<T>(): Promise<T> {
  return new Promise<T>(() => {});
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

async function createClient(): Promise<CopilotSdkClient> {
  return copilotSDKRuntime.createClient({
    baseDirectory: fixtureStateDirectory,
    cliPath: '/usr/local/bin/copilot',
    environment: {},
    workingDirectory: '/vault',
  });
}

async function createSession(): Promise<CopilotSdkSession> {
  const client = await createClient();
  return client.createSession(sessionConfig());
}

function sessionConfig(
  overrides: Partial<CopilotSdkSessionConfig> = {},
): CopilotSdkSessionConfig {
  return {
    availableTools: [],
    lifecycle: 'persistent',
    model: 'gpt-5',
    onEvent: () => {},
    onPermissionRequest: async () => ({ kind: 'reject' }),
    onUserInputRequest: async () => ({} as never),
    systemMessage: { content: 'system', mode: 'replace' },
    workingDirectory: '/vault',
    ...overrides,
  } satisfies CopilotSdkSessionConfig;
}

beforeEach(() => {
  FakeSdkCopilotClient.instances.length = 0;
  FakeSdkCopilotSession.instances.length = 0;
  FakeSdkCopilotClient.behavior = {};
});

it('rejects a policy-blocked send with its reason without poisoning the next send', async () => {
  const warning: NativeWarning = {
    type: 'session.warning', id: 'warning', parentId: null, timestamp: '2026-01-01T00:00:00Z',
    data: { message: 'This prompt is blocked by policy.', warningType: 'policy_blocked', originatingMessageId: 'm1' },
  };
  FakeSdkCopilotClient.behavior.send = async (native, prompt) => {
    await native.dispatchEvent(prompt === 'first' ? warning : { ...warning, agentId: 'child' });
  };
  const session = await createSession();
  try {
    await expect(session.send('first')).rejects.toMatchObject({
      category: 'provider', message: warning.data.message, nativeReset: 'none',
    });
    await expect(session.send('second')).resolves.toBeUndefined();
  } finally {
    await session.disconnect();
  }
});

it('holds factory startup ownership until the timed-out SDK client finishes cleanup', async () => {
  await withFakeTimers(async () => {
    const release = createDeferred();
    FakeSdkCopilotClient.behavior.start = () => neverAnswers<void>();
    FakeSdkCopilotClient.behavior.stop = async () => {
      await release.promise;
      return [];
    };
    const { host } = await createProviderHostFixture();
    const factory = new CopilotClientFactory(host.getRuntimeHost('copilot'), { runtime: copilotSDKRuntime });
    let settled = false;
    const opening = factory.createClient({
      baseDirectory: fixtureStateDirectory,
      cliPath: '/usr/local/bin/copilot',
      environment: {},
      workingDirectory: '/vault',
    }).then(
      value => { settled = true; return value; },
      (error: unknown) => { settled = true; return error; },
    );
    await vi.advanceTimersByTimeAsync(30_001);
    const settledBeforeCleanup = settled;
    const forcedBeforeCleanup = FakeSdkCopilotClient.instances[0]?.forceStopped;
    release.resolve();
    await vi.advanceTimersByTimeAsync(0);

    expect(settledBeforeCleanup).toBe(false);
    expect(forcedBeforeCleanup).toBe(0);
    expect(await opening).toMatchObject({ category: 'transport' });
    expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
  });
});

describe('copilotSDKRuntime MCP sign-in primitive', () => {
  const resources = {
    mcpServers: { notes: { type: 'http' as const, url: 'https://mcp.example.test' } },
    skillDirectories: [],
  };

  it.each([
    [undefined, 'in-memory'],
    ['in-memory', 'in-memory'],
    ['persistent', 'persistent'],
  ] as const)('uses explicit OAuth token storage %s on create and resume', async (choice, expected) => {
    const client = await createClient();
    const config = sessionConfig({ resources: { ...resources, mcpOAuthTokenStorage: choice } });
    const created = await client.createSession(config);
    await created.disconnect();
    const resumed = await client.resumeSession(created.sessionId, config);

    expect(FakeSdkCopilotClient.instances[0].sessionConfigs.map(value => value.mcp?.oauthTokenStorage))
      .toEqual([expected, expected]);
    await resumed.disconnect();
  });

  it.each([
    {},
    { authorizationUrl: 'https://auth.example.test/authorize?state=cl-test' },
  ])('hands the native OAuth result back without starting a model turn: %j', async result => {
    FakeSdkCopilotClient.behavior.mcpLogin = async () => result;
    const client = await createClient();
    const session = await client.createSession(sessionConfig({ resources }));

    await expect(session.signInMcpServer('notes')).resolves.toEqual(result);

    expect(FakeSdkCopilotSession.instances[0].mcpSignInRequests).toEqual([{
      serverName: 'notes',
      clientName: 'Claudian',
      callbackSuccessMessage: 'Return to Claudian to finish connecting this server.',
    }]);
    expect(FakeSdkCopilotSession.instances[0].sentProfiles).toEqual([]);
    await session.disconnect();
  });

  it.each(['ambient', 'toString'])('refuses the unselected server %s', async serverName => {
    const client = await createClient();
    const session = await client.createSession(sessionConfig({ resources }));

    await expect(session.signInMcpServer(serverName)).rejects.toThrow(/not selected/i);

    expect(FakeSdkCopilotSession.instances[0].mcpSignInRequests).toEqual([]);
    await session.disconnect();
  });

  it('refuses sign-in when the session has no selected resources', async () => {
    const session = await createSession();

    await expect(session.signInMcpServer('notes')).rejects.toThrow(/not selected/i);

    expect(FakeSdkCopilotSession.instances[0].mcpSignInRequests).toEqual([]);
    await session.disconnect();
  });

  it('allows native OAuth initiation the startup budget before handing back its URL', async () => {
    await withFakeTimers(async () => {
      const initiation = createDeferred<{ authorizationUrl: string }>();
      FakeSdkCopilotClient.behavior.mcpLogin = () => initiation.promise;
      const client = await createClient();
      const session = await client.createSession(sessionConfig({ resources }));
      const signingIn = session.signInMcpServer('notes').catch(error => error as Error);

      await vi.advanceTimersByTimeAsync(6_000);
      initiation.resolve({ authorizationUrl: 'https://auth.example.test/authorize' });

      expect(await signingIn).toEqual({ authorizationUrl: 'https://auth.example.test/authorize' });
      await session.disconnect();
    });
  });

  it('reports native OAuth initiation silence instead of waiting for user authorization', async () => {
    await withFakeTimers(async () => {
      FakeSdkCopilotClient.behavior.mcpLogin = () => neverAnswers();
      const client = await createClient();
      const session = await client.createSession(sessionConfig({ resources }));
      const signingIn = session.signInMcpServer('notes').catch(error => error as Error);

      await vi.advanceTimersByTimeAsync(31_000);

      expect(await signingIn).toMatchObject({
        category: 'transport', message: expect.stringContaining('30 seconds'),
      });
      await session.disconnect();
    });
  });
});

describe('copilotSDKRuntime native permission modes', () => {
  it.each<[CopilotPermissionMode | undefined, NativePermissionMode]>([
    [undefined, 'off'],
    ['ask', 'off'],
    ['allow-all', 'on'],
    ['judge', 'auto'],
  ])('applies %s before a new session can send', async (permissionMode, mode) => {
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      availableTools: ['builtin:view'],
      model: 'claude-sonnet-4.5',
      permissionMode,
    }));
    const native = FakeSdkCopilotSession.instances[0];

    await session.send('Read the note.');

    expect(native.sentProfiles).toEqual([{
      mode,
      prompt: 'Read the note.',
    }]);
    expect(native.permissionInputs).toEqual([
      mode === 'auto' ? 'assisted' : mode === 'on' ? 'allow-all' : 'default',
    ]);
    expect(native.policyUpdates).toEqual([{
      experiments: { flags: { AUTO_APPROVAL: mode === 'auto' } },
      tools: { filterPrecedence: 'excluded' },
    }]);
    expect(native.config?.tools?.availableTools).toEqual(['builtin:view']);
    expect(native.optionUpdates).toEqual([]);
    await session.disconnect();
  });

  it.each<[CopilotPermissionMode, NativePermissionMode]>([
    ['ask', 'off'], ['allow-all', 'on'], ['judge', 'auto'],
  ])('replaces persisted native Allow all with %s on resume', async (permissionMode, mode) => {
    FakeSdkCopilotClient.behavior.resumeSession = async () => {
      const native = new FakeSdkCopilotSession('saved-conversation');
      native.permissionMode = 'on';
      return native;
    };
    const client = await createClient();
    const session = await client.resumeSession('saved-conversation', sessionConfig({ permissionMode }));

    await session.send('Continue.');

    expect(FakeSdkCopilotSession.instances[0].sentProfiles).toEqual([{
      mode,
      prompt: 'Continue.',
    }]);
    expect(session.sessionId).toBe('saved-conversation');
    expect(FakeSdkCopilotClient.instances[0].deletedSessions).toEqual([]);
    await session.disconnect();
  });

  it.each([
    { kind: 'agent-prompt', prompt: 'Not a mode change.' },
    { kind: 'client-action', action: 'show-permissions' },
  ])('refuses an unconfirmed judge configuration %j', async (state) => {
    FakeSdkCopilotClient.behavior.configurePermissions = async () => state;
    const client = await createClient();

    await expect(client.createSession(sessionConfig({ permissionMode: 'judge' })))
      .rejects.toThrow(/permission mode/i);
    expect(FakeSdkCopilotSession.instances[0].sentProfiles).toEqual([]);
    expect(FakeSdkCopilotSession.instances[0].disconnected).toBe(1);
    expect(FakeSdkCopilotClient.instances[0].deletedSessions).toEqual(['copilot-session-1']);
  });

  it('reports unsupported permission commands without handing back a usable session', async () => {
    FakeSdkCopilotClient.behavior.configurePermissions = async () => {
      throw new Error('Unknown command: permissions');
    };
    const client = await createClient();

    await expect(client.resumeSession('saved-conversation', sessionConfig()))
      .rejects.toThrow(/permission mode.*Copilot CLI/i);
    expect(FakeSdkCopilotSession.instances[0].sentProfiles).toEqual([]);
    expect(FakeSdkCopilotSession.instances[0].disconnected).toBe(1);
    expect(FakeSdkCopilotClient.instances[0].deletedSessions).toEqual([]);
  });

  it('preserves native judge mode when a reused session changes its chat model', async () => {
    const client = await createClient();
    const session = await client.createSession(sessionConfig({ permissionMode: 'judge' }));

    await session.setModel('claude-sonnet-4.5');
    await session.send('Review the changes.');

    expect(FakeSdkCopilotSession.instances[0].sentProfiles).toEqual([{
      mode: 'auto', prompt: 'Review the changes.',
    }]);
    expect(FakeSdkCopilotSession.instances[0].modelChanges).toEqual(['claude-sonnet-4.5']);
    await session.disconnect();
  });

  it('does not apply a late judge model change after the session was released', async () => {
    const entered = createDeferred();
    const release = createDeferred();
    FakeSdkCopilotClient.behavior.setModel = async () => {
      entered.resolve();
      await release.promise;
    };
    const client = await createClient();
    const session = await client.createSession(sessionConfig({ permissionMode: 'judge' }));
    const changing = session.setModel('claude-sonnet-4.5').catch(error => error as Error);
    await entered.promise;
    await session.disconnect();
    release.resolve();

    expect(await changing).toMatchObject({ category: 'transport' });
    expect(FakeSdkCopilotSession.instances[0].permissionInputs).toEqual(['assisted']);
  });

  it('shares the setup deadline with resources and cleans up a silent permission RPC', async () => {
    await withFakeTimers(async () => {
      const permission = createDeferred<{ kind: 'text'; text: string }>();
      FakeSdkCopilotClient.behavior.configurePermissions = () => permission.promise;
      const client = await createClient();
      const opening = client.createSession(sessionConfig({
        permissionMode: 'judge',
        resources: { mcpServers: {}, skillDirectories: ['/skills/review'] },
      })).catch(error => error as Error);

      await vi.advanceTimersByTimeAsync(31_000);

      expect(await opening).toMatchObject({
        category: 'transport', message: expect.stringContaining('30 seconds'),
      });
      expect(FakeSdkCopilotClient.instances[0].deletedSessions).toEqual(['copilot-session-1']);
      expect(FakeSdkCopilotSession.instances[0].disconnected).toBe(1);
      permission.resolve({ kind: 'text', text: 'Permission mode configured.' });
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeSdkCopilotSession.instances[0].disabledSkills).toEqual([]);
      expect(FakeSdkCopilotSession.instances[0].sentProfiles).toEqual([]);
      expect(FakeSdkCopilotClient.instances[0].forceStopped).toBe(1);
    });
  });
});

function permissionEvent(
  requestId: string,
  prompt: unknown = { autoApproval: { recommendation: 'approve', model: 'gpt-5' } },
  overrides: Record<string, unknown> = {},
): SessionEvent {
  return {
    id: `event-${requestId}`,
    parentId: null,
    timestamp: '2026-09-17T12:00:00Z',
    type: 'permission.requested',
    data: {
      requestId,
      permissionRequest: {
        intention: 'Read another note.',
        kind: 'read',
        path: '/other/note.md',
      },
      promptRequest: { kind: 'read', path: '/other/note.md', ...prompt as object },
      ...overrides,
    },
  } as SessionEvent;
}

function judgeHandler() {
  const approvals: ProviderApprovalInteractionRequest[] = [];
  const interactionPort: ProviderInteractionPort = {
    requestApproval: async request => {
      approvals.push(request);
      return { value: 'reject', interactionId: request.interactionId };
    },
    askUserQuestion: async request => ({ answers: {}, interactionId: request.interactionId }),
    dismissInteraction: () => {},
  };
  const active = { signal: new AbortController().signal, turnId: 'test-turn' };
  const handler = new CopilotInteractionHandler({
    getActiveTurn: () => active,
    getPermissionMode: () => 'judge',
    getToolPolicy: () => ({ kind: 'provider-default' }),
    interactionPort,
    sessionInstanceId: 'test-session',
  }).bind({});
  return { approvals, handle: handler.handlePermissionRequest };
}

describe('copilotSDKRuntime judge event ownership', () => {
  it.each(['assistedApproval', 'autoApproval'])('responds once using %s despite SDK callback ordering', async field => {
    const judge = judgeHandler();
    const handled: Array<{ request: CopilotSdkPermissionRequest; prompt?: CopilotSdkPermissionPrompt }> = [];
    const forwarded: SessionEvent[] = [];
    const event = permissionEvent('read-1', {
      [field]: { recommendation: 'approve', model: 'gpt-5' },
    });
    FakeSdkCopilotClient.behavior.send = async native => {
      const response = native.waitForPermissionResponse('read-1');
      await native.dispatchEvent(event);
      await response;
    };
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      permissionMode: 'judge',
      onEvent: incoming => { forwarded.push(incoming); },
      onPermissionRequest: async (request, prompt) => {
        handled.push({ request, prompt });
        return judge.handle(request, prompt);
      },
    }));

    await session.send('Read another note.');

    expect(handled).toEqual([{
      request: { kind: 'read', intention: 'Read another note.', path: '/other/note.md' },
      prompt: expect.objectContaining({ autoApproval: { recommendation: 'approve', model: 'gpt-5' } }),
    }]);
    expect(FakeSdkCopilotSession.instances[0].permissionResponses).toEqual([{
      requestId: 'read-1', result: { kind: 'approve-once' },
    }]);
    expect(forwarded).toEqual([event]);
    expect(judge.approvals).toEqual([]);
    await session.disconnect();
  });

  it.each([
    ['ask', false, false],
    ['ask', true, true],
    ['allow-all', 'true', false],
    ['allow-all', undefined, false],
  ] as const)(
    'passes native standing approval eligibility (%j, %j) to the ordinary callback',
    async (permissionMode, nativeFlag, expectedFlag) => {
      const prompts: Array<CopilotSdkPermissionPrompt | undefined> = [];
      FakeSdkCopilotClient.behavior.send = async native => {
        const request = {
          kind: 'write', fileName: 'note.md', diff: '+edit', intention: 'Edit a note.', canOfferSessionApproval: true,
        } satisfies CopilotSdkPermissionRequest;
        await native.dispatchEvent(permissionEvent('write-1', undefined, {
          permissionRequest: request,
          promptRequest: { ...request, canOfferSessionApproval: nativeFlag },
        }));
      };
      const client = await createClient();
      const session = await client.createSession(sessionConfig({
        permissionMode,
        onPermissionRequest: async (_request, prompt) => {
          prompts.push(prompt);
          return { kind: 'approve-once', approvedInteractively: true };
        },
      }));

      await session.send('Edit a note.');

      expect(prompts).toEqual([{ canOfferSessionApproval: expectedFlag }]);
      expect(FakeSdkCopilotSession.instances[0].permissionResponses).toEqual([{
        requestId: 'write-1', result: { kind: 'approve-once', approvedInteractively: true },
      }]);
      await session.disconnect();
    },
  );

  it('rejects early requests before the event responder can attach', async () => {
    const handled: CopilotSdkPermissionRequest[] = [];
    FakeSdkCopilotClient.behavior.createSession = async config => {
      const native = new FakeSdkCopilotSession('early-session', config);
      await native.dispatchEvent(permissionEvent('early'));
      return native;
    };
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      permissionMode: 'judge',
      onPermissionRequest: async request => {
        handled.push(request);
        return { kind: 'approve-once' };
      },
    }));

    expect(handled).toEqual([]);
    expect(FakeSdkCopilotSession.instances[0].permissionResponses).toEqual([{
      requestId: 'early', result: expect.objectContaining({ kind: 'reject' }),
    }]);
    await session.disconnect();
  });

  it('leaves hook-resolved requests alone', async () => {
    const handled: CopilotSdkPermissionRequest[] = [];
    FakeSdkCopilotClient.behavior.send = async native => {
      await native.dispatchEvent(permissionEvent('hook-resolved', {}, { resolvedByHook: true }));
    };
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      permissionMode: 'judge',
      onPermissionRequest: async request => {
        handled.push(request);
        return { kind: 'approve-once' };
      },
    }));

    await session.send('Read another note.');

    expect(handled).toEqual([]);
    expect(FakeSdkCopilotSession.instances[0].permissionResponses).toEqual([]);
    await session.disconnect();
  });

  it.each([
    {},
    { autoApproval: { recommendation: 'requireApproval' } },
    { autoApproval: { recommendation: 'excluded' } },
    { autoApproval: { recommendation: 'error', failureReason: 'timeout' } },
    { autoApproval: { recommendation: 'error', failureReason: 'model_error' } },
    { autoApproval: { recommendation: 'approve' }, managedApprovalRequired: true },
    { autoApproval: { recommendation: 'APPROVE' } },
    { autoApproval: { recommendation: 'approve', reason: 42 } },
    { autoApproval: { recommendation: 'approve', failureReason: 'timeout' } },
    { autoApproval: { recommendation: 'approve' }, managedApprovalRequired: 'true' },
  ])('routes an uncertain or managed event to a human (%j)', async prompt => {
    const judge = judgeHandler();
    FakeSdkCopilotClient.behavior.send = async native => {
      const response = native.waitForPermissionResponse('read-1');
      await native.dispatchEvent(permissionEvent('read-1', prompt));
      await response;
    };
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      permissionMode: 'judge',
      onPermissionRequest: judge.handle,
    }));

    await session.send('Read another note.');

    expect(judge.approvals[0]).toMatchObject({ toolName: 'read', turnId: 'test-turn' });
    expect(FakeSdkCopilotSession.instances[0].permissionResponses).toEqual([{
      requestId: 'read-1', result: { kind: 'reject', feedback: 'Denied by the user.' },
    }]);
    await session.disconnect();
  });

  it('preserves a native judge failure reason for the human approval surface', async () => {
    const prompts: Array<CopilotSdkPermissionPrompt | undefined> = [];
    FakeSdkCopilotClient.behavior.send = async native => {
      const response = native.waitForPermissionResponse('read-1');
      await native.dispatchEvent(permissionEvent('read-1', {
        autoApproval: {
          recommendation: 'error', reason: 'The judge timed out.', failureReason: 'timeout',
        },
      }));
      await response;
    };
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      permissionMode: 'judge',
      onPermissionRequest: async (_request, prompt) => {
        prompts.push(prompt);
        return { kind: 'reject' };
      },
    }));

    await session.send('Read another note.');

    expect(prompts).toEqual([expect.objectContaining({
      autoApproval: {
        recommendation: 'error', reason: 'The judge timed out.', failureReason: 'timeout',
      },
    })]);
    await session.disconnect();
  });

  it.each(['abort', 'disconnect', 'completed', 'idle'] as const)(
    'cancels a pending permission when its native scope ends through %s',
    async transition => {
      const entered = createDeferred();
      const finishNative = createDeferred();
      const decision = createDeferred<CopilotSdkPermissionResult>();
      let promptSignal: AbortSignal | undefined;
      FakeSdkCopilotClient.behavior.send = async native => {
        await native.dispatchEvent(permissionEvent('read-1'));
        await finishNative.promise;
      };
      const client = await createClient();
      const session = await client.createSession(sessionConfig({
        permissionMode: 'judge',
        onPermissionRequest: async (_request, prompt) => {
          promptSignal = prompt?.signal;
          entered.resolve();
          return decision.promise;
        },
      }));
      const sending = session.send('Read another note.').catch(error => error as Error);
      try {
        await entered.promise;
        if (transition === 'abort' || transition === 'disconnect') {
          const release = session[transition]();
          finishNative.resolve();
          await release;
        } else if (transition === 'completed') {
          await FakeSdkCopilotSession.instances[0].dispatchEvent({
            id: 'completed', parentId: null, timestamp: '2026-09-17T12:00:01Z',
            type: 'permission.completed',
            data: { requestId: 'read-1', result: { kind: 'approved' } },
          });
        } else {
          finishNative.resolve();
          await sending;
        }
        expect(promptSignal?.aborted).toBe(true);
        decision.resolve({ kind: 'approve-once', approvedInteractively: true });
        await new Promise(resolve => setImmediate(resolve));

        expect(FakeSdkCopilotSession.instances[0].permissionResponses).toEqual([]);
      } finally {
        decision.resolve({ kind: 'reject' });
        finishNative.resolve();
        await sending;
        await session.disconnect();
      }
    },
  );

  it('does not attribute replayed request IDs to a later turn on the same session', async () => {
    const handled: string[] = [];
    FakeSdkCopilotClient.behavior.send = async (native, prompt) => {
      if (prompt === 'second') await native.dispatchEvent(permissionEvent('first'));
      const response = native.waitForPermissionResponse(prompt);
      await native.dispatchEvent(permissionEvent(prompt));
      await response;
    };
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      permissionMode: 'judge',
      onPermissionRequest: async request => {
        handled.push(request.kind);
        return { kind: 'approve-once' };
      },
    }));

    await session.send('first');
    await session.send('second');

    expect(handled).toEqual(['read', 'read']);
    expect(FakeSdkCopilotSession.instances[0].permissionResponses).toEqual([
      { requestId: 'first', result: { kind: 'approve-once' } },
      { requestId: 'second', result: { kind: 'approve-once' } },
    ]);
    await session.disconnect();
  });

  it('rejects late permission events while no turn owns the prepared session', async () => {
    const judge = judgeHandler();
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      permissionMode: 'judge', onPermissionRequest: judge.handle,
    }));
    await session.send('First turn.');
    const native = FakeSdkCopilotSession.instances[0];
    const response = native.waitForPermissionResponse('late');

    await native.dispatchEvent(permissionEvent('late'));
    await response;

    expect(judge.approvals).toEqual([]);
    expect(native.permissionResponses).toEqual([{
      requestId: 'late', result: expect.objectContaining({ kind: 'reject' }),
    }]);
    await session.disconnect();
  });

  it.each(['Permission connection closed.', 'Invalid configuration for the permission response.'])(
    'surfaces permission delivery failures as an unusable runtime: %s',
    async message => {
      const finishNative = createDeferred();
      const judge = judgeHandler();
      FakeSdkCopilotClient.behavior.respondToPermission = async () => {
        throw new Error(message);
      };
      FakeSdkCopilotClient.behavior.send = async native => {
        await native.dispatchEvent(permissionEvent('read-1'));
        await finishNative.promise;
      };
      const client = await createClient();
      const session = await client.createSession(sessionConfig({
        permissionMode: 'judge', onPermissionRequest: judge.handle,
      }));
      try {
        await expect(session.send('Read another note.')).rejects.toMatchObject({
          category: 'transport', message: expect.stringContaining(message),
        });
      } finally {
        finishNative.resolve();
        await session.disconnect();
      }
    },
  );
});

/**
 * The client is constructed in the SDK's `coding-agent` mode, because
 * `mode: 'empty'` is the one thing that puts `COPILOT_DISABLE_KEYTAR=1` into the spawned
 * CLI's environment. With the keychain shut off the CLI never opens its credential store,
 * so the sign-in the user already performed is invisible to it and only the `gh` CLI or an
 * explicit token could answer the auth gate — neither of which Claudian promises or owns.
 *
 * Losing empty mode also loses every default it was supplying, so each of them is stated
 * here instead. The two contracts it enforced are stated too: a persistence location of
 * Claudian's own, checked in `createClient`, and an explicit tool list, required by the
 * port.
 */
describe('copilotSDKRuntime client construction', () => {
  it('constructs a keychain-capable client against the CLI it was handed', async () => {
    await copilotSDKRuntime.createClient({
      baseDirectory: fixtureStateDirectory,
      cliPath: '/usr/local/bin/copilot',
      environment: { COPILOT_HOME: fixtureStateDirectory },
      workingDirectory: '/vault',
    });
    const options = FakeSdkCopilotClient.instances[0]?.options;

    expect(options).toMatchObject({
      github: { useLoggedInUser: true },
      mode: 'coding-agent',
      runtime: {
        baseDirectory: fixtureStateDirectory,
        env: { COPILOT_HOME: fixtureStateDirectory },
        kind: 'spawned-stdio',
        path: '/usr/local/bin/copilot',
        workingDirectory: '/vault',
      },
    });
  });

  /**
   * The mode that disables the keychain must not come back by accident, and Claudian owns
   * no credential of its own to fall back on: no token is ever handed to the SDK, so the
   * CLI's own sign-in is the only thing that can answer the auth gate.
   */
  it('never selects the mode that shuts the CLI out of its keychain', async () => {
    await createClient();
    const options = FakeSdkCopilotClient.instances[0]?.options;

    expect(options?.mode).not.toBe('empty');
    expect(options?.github?.token).toBeUndefined();
  });

  /**
   * An empty `baseDirectory` passes the SDK's own check, which only tests that one was
   * supplied, and then leaves `COPILOT_HOME` unset — so the CLI writes this vault's agent
   * state into the user's shared `~/.copilot`. No CLI is started for it.
   *
   * Outside empty mode the SDK makes no persistence check at all, so this is now the only
   * one there is.
   */
  it('refuses a client with no data directory of its own', async () => {
    await expect(copilotSDKRuntime.createClient({
      baseDirectory: '',
      cliPath: '/usr/local/bin/copilot',
      environment: {},
      workingDirectory: '/vault',
    })).rejects.toThrow(/COPILOT_HOME/);
    expect(FakeSdkCopilotClient.instances).toEqual([]);
  });

  /**
   * The SDK spawns the CLI with the vault as its working directory, so a relative
   * `baseDirectory` is resolved against vault content: this vault's agent state would be
   * written into the notes `COPILOT_HOME` exists to keep it out of, and would be indexed,
   * synced, and shared with them. The last place that can tell is here, before a CLI is
   * started against it.
   */
  it.each(['state/copilot', './state/copilot', '../state', 'copilot'])(
    'refuses the relative data directory %j',
    async (baseDirectory) => {
      await expect(copilotSDKRuntime.createClient({
        baseDirectory,
        cliPath: '/usr/local/bin/copilot',
        environment: {},
        workingDirectory: '/vault',
      })).rejects.toThrow(/COPILOT_HOME/);
      expect(FakeSdkCopilotClient.instances).toEqual([]);
    },
  );

  it('opts every created and resumed session into an explicit tool list', async () => {
    const client = await createClient();
    await client.createSession(sessionConfig());
    await client.resumeSession(
      'copilot-session-1',
      sessionConfig({ availableTools: ['builtin:view'] }),
    );

    expect(FakeSdkCopilotClient.instances[0]?.sessionConfigs.map(
      config => config.tools?.availableTools,
    )).toEqual([[], ['builtin:view']]);
  });

  /**
   * The SDK refuses a session that named no tools, so the port requires the list rather
   * than leaving a later consumer free to omit it and find out at runtime. This only
   * compiles while `availableTools` is a mandatory key.
   */
  it('leaves no consumer able to omit the tool list', () => {
    const mandatory: MandatoryKey<CopilotSdkSessionConfig> = 'availableTools';

    expect(mandatory).toBe('availableTools');
  });
});

/**
 * What `mode: 'empty'` was supplying on Claudian's behalf, quoted from the SDK's own
 * `configDefaultsForMode`, `experimentalModeForMode`, and `updateSessionOptionsForMode`,
 * plus the discovery sources those defaults leave to the session.
 *
 * Outside empty mode none of it is supplied, and the runtime's own defaults are the
 * opposite for several: session telemetry is on, the embedding cache is shared on disk,
 * MCP OAuth tokens are written to the OS keychain, and the commit co-author trailer is
 * added. So every entry is now sent by Claudian with each create and resume.
 */
const COPILOT_SESSION_FLOOR = {
  agents: { localDiscoveryOnly: true },
  enableConfigDiscovery: false,
  events: { includeSubAgentStreamingEvents: false, streaming: true },
  experiments: { enableExperimentalMode: false },
  git: { coauthorEnabled: false, enableHostGitOperations: false },
  github: { telemetryEnabled: false },
  hooks: { enableRepositoryHooks: false },
  instructions: { onDemandDiscovery: false, skipCustomInstructions: true },
  mcp: { enableApps: false, oauthTokenStorage: 'in-memory', servers: {} },
  plugins: { directories: [] },
  skills: { enabled: false },
  state: {
    embeddingCacheStorage: 'in-memory',
    enableCrossSessionStore: false,
    infiniteSessions: { enabled: false },
    memory: { enabled: false },
    skipEmbeddingRetrieval: true,
  },
  tools: { manageScheduleEnabled: false },
} satisfies SessionOptionsBase;

describe('copilotSDKRuntime session floor', () => {
  it.each([
    ['a created session', async (client: CopilotSdkClient) => {
      await client.createSession(sessionConfig());
    }],
    ['a resumed session', async (client: CopilotSdkClient) => {
      await client.resumeSession('copilot-session-1', sessionConfig());
    }],
  ])('states every capability empty mode used to default for %s', async (_name, open) => {
    const client = await createClient();
    await open(client);
    const config = FakeSdkCopilotClient.instances[0]?.sessionConfigs[0];

    expect(config).toMatchObject(COPILOT_SESSION_FLOOR);
    expect(config).not.toHaveProperty('cloud');
  });

  it.each(['create', 'resume'] as const)(
    'refuses to %s a session when remote export cannot be disabled',
    async operation => {
      FakeSdkCopilotClient.behavior.disableRemote = async () => { throw new Error('Remote policy unavailable'); };
      const client = await createClient();
      const opening = operation === 'create'
        ? client.createSession(sessionConfig())
        : client.resumeSession('saved-session', sessionConfig());

      await expect(opening).rejects.toThrow('Remote policy unavailable');
      expect(FakeSdkCopilotSession.instances[0].disconnected).toBe(1);
      expect(FakeSdkCopilotClient.instances[0].deletedSessions)
        .toEqual(operation === 'create' ? ['copilot-session-1'] : []);
    },
  );

  /**
   * Empty mode stripped the runtime's `environment_context` section from every system
   * message it did not fully replace, so the host the CLI runs on never reached the
   * prompt. `append` no longer does that on its own, so the removal is asked for by name.
   */
  it('keeps the host out of an appended system message', async () => {
    const client = await createClient();
    await client.createSession(sessionConfig({
      systemMessage: { content: 'claudian', mode: 'append' },
    }));

    expect(FakeSdkCopilotClient.instances[0]?.sessionConfigs[0]?.systemMessage).toEqual({
      content: 'claudian',
      mode: 'customize',
      sections: { environment_context: { action: 'remove' } },
    });
  });

  /** A replaced system message has no runtime sections left to strip. */
  it('sends a replaced system message as it was given', async () => {
    const client = await createClient();
    await client.createSession(sessionConfig({
      systemMessage: { content: 'claudian', mode: 'replace' },
    }));

    expect(FakeSdkCopilotClient.instances[0]?.sessionConfigs[0]?.systemMessage).toEqual({
      content: 'claudian',
      mode: 'replace',
    });
  });

  /**
   * The floor is Claudian's, not the caller's: a later execution layer chooses tools, a
   * model, and directories, and cannot reach any switch that would let a session read the
   * user's global Copilot configuration or act outside the vault. This only compiles while
   * none of those fields exists on the port.
   */
  it('leaves no consumer able to weaken the floor', () => {
    type NoFloorFieldIsReachable =
      Extract<keyof CopilotSdkSessionConfig, keyof typeof COPILOT_SESSION_FLOOR | 'cloud'> extends never
        ? true
        : false;
    const proven: NoFloorFieldIsReachable = true;

    expect(proven).toBe(true);
  });
});

/** The keys of `T` a caller has to supply, as opposed to those it may leave out. */
type MandatoryKey<T> = {
  [K in keyof T]-?: undefined extends T[K] ? never : K;
}[keyof T];

describe('copilotSDKRuntime client shutdown', () => {
  it('reports a clean shutdown without forcing the process down', async () => {
    const client = await createClient();

    await expect(client.stop()).resolves.toBeUndefined();
    expect(FakeSdkCopilotClient.instances[0]?.stopped).toBe(1);
    expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(0);
  });

  it('forces the process down and surfaces the errors a stop reported', async () => {
    FakeSdkCopilotClient.behavior.stop = async () => [
      new Error('a session would not close'),
      new Error('the connection stayed open'),
    ];
    const client = await createClient();

    await expect(client.stop()).rejects.toThrow(/a session would not close/);
    expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
  });

  it('reports every error a stop left behind', async () => {
    FakeSdkCopilotClient.behavior.stop = async () => [
      new Error('a session would not close'),
      new Error('the connection stayed open'),
    ];
    const client = await createClient();
    const failure = await client.stop().then(
      () => new Error('the stop unexpectedly succeeded'),
      (error: unknown) => error as Error,
    );

    expect(failure.message).toContain('a session would not close');
    expect(failure.message).toContain('the connection stayed open');
  });

  it('forces the process down when the graceful stop rejects', async () => {
    FakeSdkCopilotClient.behavior.stop = async () => {
      throw new Error('the CLI never answered the shutdown');
    };
    const client = await createClient();

    await expect(client.stop()).rejects.toThrow(/never answered the shutdown/);
    expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
  });

  it('reports the graceful failure when the forced stop fails too', async () => {
    FakeSdkCopilotClient.behavior.stop = async () => {
      throw new Error('the CLI never answered the shutdown');
    };
    FakeSdkCopilotClient.behavior.forceStop = async () => {
      throw new Error('the process could not be killed');
    };
    const client = await createClient();

    await expect(client.stop()).rejects.toThrow(/never answered the shutdown/);
  });

  it('forces down a client nobody can be told about when its start fails', async () => {
    FakeSdkCopilotClient.behavior.start = async () => {
      throw new Error('the CLI refused the handshake');
    };

    await expect(createClient()).rejects.toThrow(/refused the handshake/);
    expect(FakeSdkCopilotClient.instances[0]?.stopped).toBe(1);
    expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
  });

  it('surfaces only the startup error after forced termination succeeds', async () => {
    const startup = new Error('CLI refused the handshake');
    FakeSdkCopilotClient.behavior.start = async () => { throw startup; };
    FakeSdkCopilotClient.behavior.stop = async () => [new Error('Disconnect refused')];
    await expect(createClient()).rejects.toMatchObject({ category: 'transport', cause: startup });
    expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
  });

  it('keeps all three causes when the CLI fails to start and cannot be released', async () => {
    FakeSdkCopilotClient.behavior.start = async () => {
      throw new Error('the CLI refused the handshake');
    };
    FakeSdkCopilotClient.behavior.stop = async () => {
      throw new Error('the shutdown failed too');
    };
    FakeSdkCopilotClient.behavior.forceStop = async () => {
      throw new Error('the process could not be killed');
    };

    await expect(createClient()).rejects.toMatchObject({
      cause: { errors: [
        expect.objectContaining({ message: 'the CLI refused the handshake' }),
        expect.objectContaining({ message: 'the shutdown failed too' }),
        expect.objectContaining({ message: 'the process could not be killed' }),
      ] },
    });
    expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
  });
});

/**
 * A shutdown is a native call like an abort or a disconnect: the CLI answers, or it does
 * not. A `stop` that never answers would hold cancellation, failure recovery, disposal,
 * or the model-discovery probe open for as long as the CLI stays silent, so it runs under
 * the same budget every other release does.
 */
describe('copilotSDKRuntime shutdown budget', () => {
  it('forces the process down when the graceful stop never answers', async () => {
    await withFakeTimers(async () => {
      FakeSdkCopilotClient.behavior.stop = () => neverAnswers<Error[]>();
      const client = await createClient();

      const stopping = client.stop().then(
        () => new Error('the stop unexpectedly succeeded'),
        (error: unknown) => error as Error,
      );
      await vi.advanceTimersByTimeAsync(10_000);

      expect((await stopping).message).toMatch(/did not shut down within/);
      expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
    });
  });

  it('reports the shutdown when the forced stop never answers either', async () => {
    await withFakeTimers(async () => {
      FakeSdkCopilotClient.behavior.stop = () => neverAnswers<Error[]>();
      FakeSdkCopilotClient.behavior.forceStop = () => neverAnswers<void>();
      const client = await createClient();

      const stopping = client.stop().then(
        () => new Error('the stop unexpectedly succeeded'),
        (error: unknown) => error as Error,
      );
      await vi.advanceTimersByTimeAsync(30_000);

      expect((await stopping).message).toMatch(/did not shut down within/);
    });
  });

  it('bounds a forced stop asked for on its own', async () => {
    await withFakeTimers(async () => {
      FakeSdkCopilotClient.behavior.forceStop = () => neverAnswers<void>();
      const client = await createClient();

      const forcing = client.forceStop().then(
        () => new Error('the forced stop unexpectedly succeeded'),
        (error: unknown) => error as Error,
      );
      await vi.advanceTimersByTimeAsync(10_000);

      expect((await forcing).message).toMatch(/did not shut down within/);
    });
  });

  /**
   * A client whose start failed is handed to nobody, so nothing can check on it later.
   * A shutdown that never answers must not hold client creation open instead.
   */
  it('abandons a client whose start failed and whose stop never answers', async () => {
    await withFakeTimers(async () => {
      FakeSdkCopilotClient.behavior.start = async () => {
        throw new Error('the CLI refused the handshake');
      };
      FakeSdkCopilotClient.behavior.stop = () => neverAnswers<Error[]>();
      FakeSdkCopilotClient.behavior.forceStop = () => neverAnswers<void>();

      const creating = createClient().then(
        () => new Error('the client unexpectedly started'),
        (error: unknown) => error as Error,
      );
      await vi.advanceTimersByTimeAsync(30_000);

      expect((await creating).message).toMatch(/refused the handshake/);
      expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
    });
  });

  /**
   * A CLI that answers after the budget has elapsed has no caller left to tell. The
   * answer is absorbed rather than replacing the failure the caller was already given,
   * and rather than surfacing as an unhandled rejection.
   */
  it('absorbs a shutdown that answers after the budget', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        let rejectStop!: (error: unknown) => void;
        FakeSdkCopilotClient.behavior.stop = () => new Promise<Error[]>((_resolve, reject) => {
          rejectStop = reject;
        });
        const client = await createClient();

        const stopping = client.stop().then(
          () => new Error('the stop unexpectedly succeeded'),
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(10_000);
        const failure = await stopping;
        rejectStop(new Error('the CLI answered far too late'));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(failure.message).toMatch(/did not shut down within/);
        expect(failure.message).not.toMatch(/far too late/);
      });
    });
  });

  /**
   * The escalation is what actually ends the process, so it must be attempted, and
   * attempted once: a second kill for the same shutdown would be a second thing to report
   * about a runtime the caller was already told about.
   */
  it('escalates a shutdown that never answers exactly once', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        FakeSdkCopilotClient.behavior.stop = () => neverAnswers<Error[]>();
        const client = await createClient();

        const stopping = client.stop().then(() => undefined, () => undefined);
        await vi.advanceTimersByTimeAsync(30_000);
        await stopping;

        expect(FakeSdkCopilotClient.instances[0]?.stopped).toBe(1);
        expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
      });
    });
  });

  /**
   * A client whose start failed is abandoned, so its late shutdown answer has nowhere to
   * go and must not surface as a rejection nobody handled.
   */
  it('absorbs the late answer of an abandoned client', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        let rejectStop!: (error: unknown) => void;
        FakeSdkCopilotClient.behavior.start = async () => {
          throw new Error('the CLI refused the handshake');
        };
        FakeSdkCopilotClient.behavior.stop = () => new Promise<Error[]>((_resolve, reject) => {
          rejectStop = reject;
        });
        FakeSdkCopilotClient.behavior.forceStop = () => neverAnswers<void>();

        const creating = createClient().then(
          () => new Error('the client unexpectedly started'),
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(30_000);
        const failure = await creating;
        rejectStop(new Error('the CLI answered far too late'));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(failure.message).toMatch(/refused the handshake/);
      });
    });
  });
});

/**
 * The start is the one native call made on the raw SDK client, before any caller has been
 * handed the wrapper around it. A bound outside this module cannot reach that client, so
 * a start that never answers has to be ended here or the CLI it spawned outlives the
 * vault with nothing left that could stop it.
 *
 * It is bounded on its own deadline rather than the one every release shares. Spawning a
 * CLI, waiting for its server, and agreeing a protocol version is not the same kind of
 * wait as letting go of a runtime that is already running, and `@microsoft/copilot-sdk`
 * allows thirty seconds for its own half of it.
 */
describe('copilotSDKRuntime startup budget', () => {
  /**
   * A cold CLI on a slow disk routinely takes longer than any release is allowed to. The
   * budget that ends a start has to outlast that, or the first launch of the day is
   * reported as a CLI that went silent while it was still coming up.
   */
  it('waits out a cold start that outlasts the cleanup budget', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        let finishStart!: () => void;
        FakeSdkCopilotClient.behavior.start = () => new Promise<void>(resolve => {
          finishStart = resolve;
        });

        const creating = createClient().then(
          (client): CopilotSdkClient | Error => client,
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(10_000);
        finishStart();
        await vi.advanceTimersByTimeAsync(0);

        expect(await creating).not.toBeInstanceOf(Error);
        expect(FakeSdkCopilotClient.instances[0]?.stopped).toBe(0);
        expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(0);
      });
    });
  });

  /** The startup budget is the SDK's own cold-start allowance, and it ends there. */
  it('holds a start open until the startup budget elapses', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        FakeSdkCopilotClient.behavior.start = () => neverAnswers<void>();
        let settled = false;

        const creating = createClient()
          .then(
            () => new Error('the client unexpectedly started'),
            (error: unknown) => error as Error,
          )
          .finally(() => { settled = true; });
        await vi.advanceTimersByTimeAsync(29_999);

        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);

        expect((await creating).message).toMatch(/did not answer within 30 seconds/);
      });
    });
  });

  /**
   * Raising the startup budget must not raise the one a release runs on: a runtime that
   * stopped answering a shutdown still has to be killed on the shorter deadline.
   */
  it('leaves the cleanup budget on its own deadline', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        FakeSdkCopilotClient.behavior.stop = () => neverAnswers<Error[]>();
        const client = await createClient();

        const stopping = client.stop().then(() => undefined, () => undefined);
        await vi.advanceTimersByTimeAsync(5_000);

        expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);

        await stopping;
      });
    });
  });

  it('terminates a client whose start never answers', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        FakeSdkCopilotClient.behavior.start = () => neverAnswers<void>();

        const creating = createClient().then(
          () => new Error('the client unexpectedly started'),
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(30_000);

        expect((await creating).message).toMatch(/did not answer within/);
        expect(FakeSdkCopilotClient.instances[0]?.stopped).toBe(1);
        expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
      });
    });
  });

  /**
   * A start that answers once the budget has elapsed has no caller left to hand a client
   * to: the one that asked was already told the CLI went silent. It must not surface as a
   * rejection nobody handled, and must not produce a client after the process was killed.
   */
  it('absorbs a start that answers after the budget', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        let rejectStart!: (error: unknown) => void;
        FakeSdkCopilotClient.behavior.start = () => new Promise<void>((_resolve, reject) => {
          rejectStart = reject;
        });

        const creating = createClient().then(
          () => new Error('the client unexpectedly started'),
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(30_000);
        const failure = await creating;
        rejectStart(new Error('the CLI answered far too late'));
        await vi.advanceTimersByTimeAsync(10_000);

        expect(failure.message).toMatch(/did not answer within/);
        expect(failure.message).not.toMatch(/far too late/);
        expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
      });
    });
  });
});

/**
 * Creating a session uses the ordinary operation budget; restoring history uses startup time.
 * A CLI that never answers would otherwise hold
 * the turn that asked for it open for as long as it stays silent, and hold whatever is
 * queued behind that turn open with it.
 *
 * The client is the wrapper's own, and a CLI that stopped answering here cannot be asked
 * anything else, so the runtime ends it rather than handing back a client whose next call
 * would wait out the same silence.
 */
describe('copilotSDKRuntime session budget', () => {
  it('lets a cold resume restore the same session beyond the release deadline', async () => {
    await withFakeTimers(async () => {
      const restored = createDeferred<FakeSdkCopilotSession>();
      FakeSdkCopilotClient.behavior.resumeSession = () => restored.promise;
      const client = await createClient();
      const resuming = client.resumeSession('saved-session', sessionConfig()).then(
        session => session.sessionId, (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(12_000);
      restored.resolve(new FakeSdkCopilotSession('saved-session'));
      expect(await resuming).toBe('saved-session');
    });
  });

  it('ends the CLI when a new session never arrives', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        FakeSdkCopilotClient.behavior.createSession = () =>
          neverAnswers<FakeSdkCopilotSession>();
        const client = await createClient();

        const opening = client.createSession(sessionConfig()).then(
          () => new Error('the session unexpectedly opened'),
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(5_000);

        expect((await opening).message)
          .toMatch(/did not open a session within 5 seconds.*terminated/);
        expect(FakeSdkCopilotClient.instances[0]?.stopped).toBe(1);
        expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
      });
    });
  });

  it('ends the CLI when a resumed session never arrives', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        FakeSdkCopilotClient.behavior.resumeSession = () =>
          neverAnswers<FakeSdkCopilotSession>();
        const client = await createClient();

        const resuming = client.resumeSession('copilot-session-1', sessionConfig()).then(
          () => new Error('the session unexpectedly resumed'),
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(30_000);

        expect((await resuming).message)
          .toMatch(/did not resume the session within 30 seconds.*terminated/);
        expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
      });
    });
  });

  /**
   * A session that arrives once the budget has elapsed has no caller left to hand it to,
   * and the CLI holding it has already been killed. Leaving it connected would keep a
   * session Claudian never returned open on a runtime nothing owns.
   */
  it('disconnects a session that arrives after the budget', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        const late = new FakeSdkCopilotSession('copilot-session-late');
        let deliver!: (session: FakeSdkCopilotSession) => void;
        FakeSdkCopilotClient.behavior.createSession = () => (
          new Promise<FakeSdkCopilotSession>((resolve) => { deliver = resolve; })
        );
        const client = await createClient();

        const opening = client.createSession(sessionConfig()).then(
          () => new Error('the session unexpectedly opened'),
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(5_000);
        const failure = await opening;
        deliver(late);
        await vi.advanceTimersByTimeAsync(0);

        expect(failure.message).toMatch(/did not open a session/);
        expect(late.disconnected).toBe(1);
      });
    });
  });

  /**
   * The release of a late session runs on a CLI that was already terminated, so it fails
   * far more often than it succeeds. Nothing is listening for either outcome by then.
   */
  it('absorbs a late session whose release fails', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        const late = new FakeSdkCopilotSession('copilot-session-late');
        let deliver!: (session: FakeSdkCopilotSession) => void;
        FakeSdkCopilotClient.behavior.createSession = () => (
          new Promise<FakeSdkCopilotSession>((resolve) => { deliver = resolve; })
        );
        FakeSdkCopilotClient.behavior.disconnect = async () => {
          throw new Error('the connection was already gone');
        };
        const client = await createClient();

        const opening = client.createSession(sessionConfig()).then(
          () => new Error('the session unexpectedly opened'),
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(5_000);
        const failure = await opening;
        deliver(late);
        await vi.advanceTimersByTimeAsync(0);

        expect(failure.message).not.toMatch(/already gone/);
        expect(late.disconnected).toBe(1);
      });
    });
  });

  /**
   * A CLI that rejects after the budget has no caller left either, and its rejection must
   * not replace the failure the caller was already given.
   */
  it('absorbs a session request that fails after the budget', async () => {
    await withoutUnhandledRejections(async () => {
      await withFakeTimers(async () => {
        let refuse!: (error: unknown) => void;
        FakeSdkCopilotClient.behavior.createSession = () => (
          new Promise<FakeSdkCopilotSession>((_resolve, reject) => { refuse = reject; })
        );
        const client = await createClient();

        const opening = client.createSession(sessionConfig()).then(
          () => new Error('the session unexpectedly opened'),
          (error: unknown) => error as Error,
        );
        await vi.advanceTimersByTimeAsync(5_000);
        const failure = await opening;
        refuse(new Error('the CLI answered far too late'));
        await vi.advanceTimersByTimeAsync(5_000);

        expect(failure.message).toMatch(/did not open a session/);
        expect(failure.message).not.toMatch(/far too late/);
      });
    });
  });

  it('leaves a CLI that answered within the budget running', async () => {
    await withFakeTimers(async () => {
      const client = await createClient();

      const session = await client.createSession(sessionConfig());
      await vi.advanceTimersByTimeAsync(30_000);

      expect(session.sessionId).toBe('copilot-session-1');
      expect(FakeSdkCopilotClient.instances[0]?.stopped).toBe(0);
      expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(0);
    });
  });
});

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

describe('copilotSDKRuntime turn aborts', () => {
  /**
   * The SDK resolves an abort once the runtime acknowledges it, and rejects when the
   * session is disconnected or the connection failed. That difference decides whether the
   * caller may reuse the session, so it is reported rather than flattened here.
   */
  it('reports an abort the runtime never acknowledged', async () => {
    FakeSdkCopilotClient.behavior.abort = async () => {
      throw new Error('the session connection was closed');
    };
    const session = await createSession();

    await expect(session.abort()).rejects.toThrow(/session connection was closed/);
  });

  it('rejects a negative acknowledgement so a stopped turn cannot reuse that native session', async () => {
    FakeSdkCopilotClient.behavior.abort = async () => ({ success: false, error: 'Fixture abort refused' });
    const session = await createSession();

    await expect(session.abort()).rejects.toMatchObject({
      category: 'transport', message: 'Fixture abort refused',
    });
  });

  it('resolves an abort the runtime acknowledged', async () => {
    const session = await createSession();

    await expect(session.abort()).resolves.toBeUndefined();
  });

  it.each(['abort', 'disconnect'] as const)('does not report %s complete while the SDK still owns the send', async operation => {
    const started = createDeferred();
    const completion = createDeferred();
    FakeSdkCopilotClient.behavior.send = async () => {
      started.resolve();
      await completion.promise;
      throw new Error('The requested run was aborted before completion.');
    };
    const session = await createSession();
    const sending = session.send('Wait for Stop.');
    await started.promise;

    let released = false;
    const release = session[operation]().then(() => { released = true; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(released).toBe(false);
    } finally {
      completion.resolve();
      await expect(sending).rejects.toThrow(/aborted before completion/);
      await release;
    }
  });
});

/**
 * MCP servers and skills reach a session only because a caller named them.
 *
 * The CLI reads its own home's MCP configuration whether or not a session states a map,
 * and starts what it finds there, so the exclusion list is what actually keeps an
 * unselected server from being launched and authenticated. Skills are the same shape:
 * pointing the runtime at a package directory loads that package, and everything else the
 * runtime would load is disabled before a turn can reach it.
 */
describe('copilotSDKRuntime session resources', () => {
  const notesServer = { command: '/usr/bin/notes-mcp' } as const;

  it.each([0, 2])('checks connected MCP readiness with %s tools without granting tool use', async count => {
    FakeSdkCopilotClient.behavior.listServers = async () => ({
      servers: [{ name: 'notes', status: 'connected' }],
    });
    FakeSdkCopilotClient.behavior.listTools = async () => ({
      tools: count === 0 ? [] : [{ name: 'read' }, { name: 'search' }],
    });
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      availableTools: [],
      resources: { mcpServers: { notes: notesServer }, skillDirectories: [] },
    }));

    expect(await session.checkMcpServer('notes')).toEqual({ phase: 'connected', toolCount: count });
    expect(FakeSdkCopilotSession.instances.at(-1)?.optionUpdates).toEqual([]);
    expect(FakeSdkCopilotSession.instances.at(-1)?.sentProfiles).toEqual([]);
  });

  it.each([
    { status: 'needs-auth', expected: { phase: 'needs-auth' } },
    { status: 'failed', expected: { phase: 'error' } },
    { status: 'missing', expected: { phase: 'error' } },
    { status: 'listing-failed', expected: { error: expect.stringContaining('tools/list refused') } },
  ])(
    'does not report $status as ready, even with remembered sign-ins',
    async ({ status, expected }) => {
      FakeSdkCopilotClient.behavior.listServers = async () => ({
        servers: status === 'missing' ? [] : [{
          name: 'notes', status: status === 'listing-failed' ? 'connected' : status,
        }],
      });
      FakeSdkCopilotClient.behavior.listTools = async () => { throw new Error('tools/list refused'); };
      const client = await createClient();
      const session = await client.createSession(sessionConfig({
        availableTools: [],
        resources: {
          mcpServers: { notes: notesServer }, skillDirectories: [],
          mcpOAuthTokenStorage: 'persistent',
        },
      }));

      const result = await session.checkMcpServer('notes').catch(error => ({ error: error.message }));
      expect(result).toMatchObject(expected);
      expect(FakeSdkCopilotSession.instances.at(-1)?.mcpSignInRequests).toEqual([]);
      await expect(session.checkMcpServer('unselected')).rejects.toThrow(/not selected/);
    },
  );

  function resourceConfig(
    overrides: Partial<CopilotSdkSessionConfig['resources'] & object> = {},
  ): CopilotSdkSessionConfig {
    return sessionConfig({
      availableTools: ['builtin:read'],
      resources: {
        mcpServers: { notes: notesServer },
        skillDirectories: ['/skills/review'],
        ...overrides,
      },
    });
  }

  it.each([
    { step: 'disableRemote', phase: 'disabling remote session export' },
    { step: 'configurePermissions', phase: 'configuring Copilot permissions' },
    { step: 'ensureSkills', phase: 'loading selected skills' },
    { step: 'listSkills', phase: 'listing loaded skills' },
    { step: 'disableSkill', phase: 'disabling unselected skill builtin-unselected' },
    { step: 'updateOptions', phase: 'enabling selected MCP tools' },
    { step: 'listTools', phase: 'listing tools for MCP server notes' },
  ] as const)(
    'identifies a silent $step during resource preparation and stops the CLI',
    async ({ step, phase }) => {
      await withFakeTimers(async () => {
        FakeSdkCopilotClient.behavior.skills = [{ name: 'builtin-unselected' }];
        FakeSdkCopilotClient.behavior.listTools = async () => ({ tools: [{ name: 'read' }] });
        FakeSdkCopilotClient.behavior[step] = () => neverAnswers<never>();
        const client = await createClient();
        let outcome: CopilotSdkSession | unknown;
        const opening = client.createSession(resourceConfig()).then(
          session => { outcome = session; },
          error => { outcome = error; },
        );
        await vi.advanceTimersByTimeAsync(40_000);

        expect(outcome).toBeInstanceOf(Error);
        expect(outcome).toMatchObject({ message: expect.stringContaining(`Last step: ${phase}.`) });
        expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
        await opening;
      });
    },
  );

  it('names the servers still connecting instead of claiming a responsive CLI did not answer', async () => {
    await withFakeTimers(async () => {
      FakeSdkCopilotClient.behavior.listServers = async () => ({
        servers: [
          { name: 'notes', status: 'pending' },
          { name: 'ready', status: 'connected' },
        ],
      });
      const client = await createClient();
      const opening = client.createSession(resourceConfig({
        mcpServers: { notes: notesServer, ready: notesServer },
        skillDirectories: [],
      })).then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(40_000);

      expect(await opening).toMatchObject({
        category: 'transport',
        message: 'Timed out after 30 seconds preparing selected Copilot resources. '
          + 'Last step: waiting for MCP servers: notes. The Copilot CLI was terminated.',
      });
    });
  });

  it('does not silently continue when MCP connection-state discovery fails', async () => {
    FakeSdkCopilotClient.behavior.listServers = async () => {
      throw new Error('MCP state unavailable');
    };
    const client = await createClient();

    await expect(client.createSession(resourceConfig())).rejects.toThrow('MCP state unavailable');
    expect(FakeSdkCopilotSession.instances[0]?.toolListings).toEqual([]);
  });

  it('preserves transport recovery and the causes when setup and cleanup all time out', async () => {
    await withFakeTimers(async () => {
      FakeSdkCopilotClient.behavior.ensureSkills = () => neverAnswers<void>();
      FakeSdkCopilotClient.behavior.disconnect = () => neverAnswers<void>();
      FakeSdkCopilotClient.behavior.deleteSession = () => neverAnswers<void>();
      const client = await createClient();
      const opening = client.createSession(resourceConfig()).then(
        () => undefined, (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(40_000);

      expect(await opening).toMatchObject({
        category: 'transport',
        message: expect.stringMatching(/preparing selected Copilot resources[\s\S]*disconnecting[\s\S]*deleting/),
        nativeReset: 'client',
      });
      expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
    });
  });

  it.each([false, true])('only deletes unpublished sessions after setup failure (resume=%s)',
    async (resuming) => {
      FakeSdkCopilotClient.behavior.ensureSkills = async () => {
        throw new Error('Skill metadata unavailable');
      };
      const client = await createClient();
      const opening = resuming
        ? client.resumeSession('existing-history', resourceConfig())
        : client.createSession(resourceConfig());

      await expect(opening).rejects.toThrow('Skill metadata unavailable');
      expect(FakeSdkCopilotClient.instances[0]?.deletedSessions)
        .toEqual(resuming ? [] : ['copilot-session-1']);
      expect(FakeSdkCopilotSession.instances[0]?.disconnected).toBe(1);
    });

  it('does not continue resource setup when a timed-out skill load eventually resolves', async () => {
    await withFakeTimers(async () => {
      let deliver!: () => void;
      FakeSdkCopilotClient.behavior.ensureSkills = () => new Promise<void>(resolve => {
        deliver = resolve;
      });
      FakeSdkCopilotClient.behavior.skills = [{ name: 'unselected' }];
      const client = await createClient();
      const opening = client.createSession(resourceConfig()).then(
        () => undefined, (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(40_000);
      expect(await opening).toBeInstanceOf(Error);
      deliver();
      await vi.advanceTimersByTimeAsync(1);

      expect(FakeSdkCopilotSession.instances[0]?.disabledSkills).toEqual([]);
      expect(FakeSdkCopilotSession.instances[0]?.optionUpdates).toEqual([]);
    });
  });

  it('disables every ambient server a resource-free session did not ask for', async () => {
    FakeSdkCopilotClient.behavior.discoverMcp = async () => ({
      servers: [{ name: 'home-server' }, { name: 'plugin-server' }],
    });
    const client = await createClient();
    await client.createSession(sessionConfig());
    const config = FakeSdkCopilotClient.instances[0]?.sessionConfigs[0];

    expect(FakeSdkCopilotClient.instances[0]?.discoveryRequests).toEqual([
      { workingDirectory: '/vault' },
    ]);
    expect(config).toMatchObject({
      mcp: { disabledServers: ['home-server', 'plugin-server'], servers: {} },
      skills: { enabled: false },
    });
  });

  it('keeps a selected server out of the exclusion list on create and resume', async () => {
    FakeSdkCopilotClient.behavior.discoverMcp = async () => ({
      servers: [{ name: 'notes' }, { name: 'home-server' }],
    });
    const client = await createClient();
    await client.createSession(resourceConfig());
    await client.resumeSession('copilot-session-1', resourceConfig());

    for (const config of FakeSdkCopilotClient.instances[0]?.sessionConfigs ?? []) {
      expect(config).toMatchObject({
        mcp: { disabledServers: ['home-server'], servers: { notes: notesServer } },
        skills: { directories: ['/skills/review'], enabled: true },
      });
    }
  });

  /**
   * Without the enumeration there is no exclusion list, and the session would start
   * whatever the CLI's home holds. That is the one thing this layer promises it does not
   * do, so no session is opened at all.
   */
  it('opens no session when the ambient servers cannot be enumerated', async () => {
    FakeSdkCopilotClient.behavior.discoverMcp = async () => {
      throw new Error('mcp discovery is unavailable');
    };
    const client = await createClient();

    await expect(client.createSession(sessionConfig())).rejects.toThrow(/mcp discovery/);
    expect(FakeSdkCopilotClient.instances[0]?.sessionConfigs).toEqual([]);
  });

  it('disables every skill the caller did not select, including builtins', async () => {
    FakeSdkCopilotClient.behavior.skills = [
      {
        commandName: 'review',
        name: 'review',
        path: '/skills/review/SKILL.md',
        userInvocable: true,
      },
      { name: 'sibling', path: '/skills/sibling/SKILL.md', userInvocable: true },
      { name: 'github-pr-media', userInvocable: false },
    ];
    const client = await createClient();
    await client.createSession(resourceConfig());

    expect(FakeSdkCopilotSession.instances[0]?.disabledSkills)
      .toEqual(['sibling', 'github-pr-media']);
  });

  it('allows only the tools a selected server actually offers', async () => {
    FakeSdkCopilotClient.behavior.listTools = async () => ({
      tools: [{ name: 'search' }, { name: 'delete' }],
    });
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      availableTools: ['builtin:read'],
      resources: {
        mcpServers: { notes: { ...notesServer, tools: ['search'] } },
        skillDirectories: [],
      },
    }));

    expect(session.resourceDiagnostics).toEqual([]);
    expect(FakeSdkCopilotSession.instances[0]?.optionUpdates).toEqual([
      { tools: { availableTools: ['builtin:read', 'mcp:notes-search'] } },
    ]);
  });

  it('reports a selected server that never connected', async () => {
    FakeSdkCopilotClient.behavior.listTools = async () => {
      throw new Error('server notes is not connected');
    };
    const client = await createClient();
    const session = await client.createSession(sessionConfig({
      availableTools: ['builtin:read'],
      resources: { mcpServers: { notes: notesServer }, skillDirectories: [] },
    }));

    expect(session.resourceDiagnostics).toEqual([expect.stringContaining('notes')]);
  });

  it('lists the commands of the selected skills only', async () => {
    FakeSdkCopilotClient.behavior.skills = [
      {
        commandName: 'review',
        name: 'review',
        path: '/skills/review/SKILL.md',
        userInvocable: true,
      },
      { name: 'sibling', path: '/skills/sibling/SKILL.md', userInvocable: true },
    ];
    FakeSdkCopilotClient.behavior.commands = [
      { description: 'Review a note', kind: 'skill', name: 'review' },
      { kind: 'skill', name: 'sibling' },
      { kind: 'builtin', name: 'clear' },
    ];
    const client = await createClient();
    const session = await client.createSession(resourceConfig());

    expect(await session.listSkillCommands()).toEqual([
      { description: 'Review a note', name: 'review' },
    ]);
  });

  it('returns the prompt a skill command produced instead of sending it', async () => {
    FakeSdkCopilotClient.behavior.invokeCommand = async () => ({
      displayPrompt: '/review this note',
      kind: 'agent-prompt',
      notice: 'Review skill loaded',
      prompt: 'Follow the review skill for this note.',
    });
    const client = await createClient();
    const session = await client.createSession(resourceConfig());

    expect(await session.invokeSkillCommand('review', 'this note')).toEqual({
      displayPrompt: '/review this note',
      kind: 'prompt',
      notice: 'Review skill loaded',
      prompt: 'Follow the review skill for this note.',
    });
  });
});

/**
 * A selected MCP server is a process the runtime is still starting when the session opens.
 *
 * Its tools can only be asked for once it has connected, so the connection state decides
 * what happens: a server still coming up is waited for on the startup budget, because
 * connecting one is cold work like starting the CLI, and a server the runtime has already
 * given up on is reported rather than waited out.
 */
describe('copilotSDKRuntime selected server connections', () => {
  function connectingConfig(): CopilotSdkSessionConfig {
    return sessionConfig({
      availableTools: ['builtin:read'],
      resources: {
        mcpServers: { notes: { command: '/usr/bin/notes-mcp' } },
        skillDirectories: [],
      },
    });
  }

  it('waits for a server that is still connecting, then allows its tools', async () => {
    await withFakeTimers(async () => {
      FakeSdkCopilotClient.behavior.listServers = async attempt => ({
        servers: [{ name: 'notes', status: attempt < 3 ? 'pending' : 'connected' }],
      });
      FakeSdkCopilotClient.behavior.listTools = async () => ({ tools: [{ name: 'search' }] });
      const client = await createClient();

      const opening = client.createSession(connectingConfig());
      await vi.advanceTimersByTimeAsync(2_000);
      const session = await opening;

      expect(session.resourceDiagnostics).toEqual([]);
      expect(FakeSdkCopilotSession.instances[0]?.optionUpdates).toEqual([
        { tools: { availableTools: ['builtin:read', 'mcp:notes-search'] } },
      ]);
    });
  });

  it('reports a server the runtime could not connect, and asks it for nothing', async () => {
    FakeSdkCopilotClient.behavior.listServers = async () => ({
      servers: [{ error: 'spawn ENOENT', name: 'notes', status: 'failed' }],
    });
    const client = await createClient();

    const session = await client.createSession(connectingConfig());

    expect(session.resourceDiagnostics).toEqual([
      expect.stringContaining('spawn ENOENT'),
    ]);
    expect(FakeSdkCopilotSession.instances[0]?.toolListings).toEqual([]);
    expect(FakeSdkCopilotSession.instances[0]?.optionUpdates).toEqual([]);
  });

  it('reports a server that is waiting for authentication', async () => {
    FakeSdkCopilotClient.behavior.listServers = async () => ({
      servers: [{ name: 'notes', status: 'needs-auth' }],
    });
    const client = await createClient();

    const session = await client.createSession(connectingConfig());

    expect(session.resourceDiagnostics).toEqual([
      'The local MCP server notes requires authentication. Its tools are unavailable '
      + 'in this session. Check the credentials in the server configuration; browser '
      + 'Sign in is only available for HTTP/SSE servers.',
    ]);
    expect(FakeSdkCopilotSession.instances[0]?.toolListings).toEqual([]);
  });

  it('directs an opted-in user to Sign in without asking them to opt in again', async () => {
    FakeSdkCopilotClient.behavior.listServers = async () => ({
      servers: [{ name: 'notes', status: 'needs-auth' }],
    });
    const client = await createClient();

    const session = await client.createSession(sessionConfig({
      availableTools: ['builtin:read'],
      resources: {
        mcpServers: { notes: { type: 'http', url: 'https://notes.example.test/mcp' } },
        mcpOAuthTokenStorage: 'persistent',
        skillDirectories: [],
      },
    }));

    expect(session.resourceDiagnostics).toEqual([
      '1 selected MCP server needs sign-in: notes. Its tools are unavailable in this '
      + 'session. Open Settings > Claudian > Providers > Copilot > Resources, then use '
      + 'Sign in beside that server.',
    ]);
  });

  it('reports selected HTTP servers needing sign-in once with the settings steps', async () => {
    FakeSdkCopilotClient.behavior.listServers = async () => ({
      servers: [
        { name: 'notes', status: 'needs-auth' },
        { name: 'wiki', status: 'needs-auth' },
      ],
    });
    const client = await createClient();

    const session = await client.createSession(sessionConfig({
      availableTools: ['builtin:read'],
      resources: {
        mcpServers: {
          notes: { type: 'http', url: 'https://notes.example.test/mcp' },
          wiki: { type: 'http', url: 'https://wiki.example.test/mcp' },
        },
        skillDirectories: [],
      },
    }));

    expect(session.resourceDiagnostics).toEqual([
      '2 selected MCP servers need sign-in: notes, wiki. Their tools are unavailable in this '
      + 'session. Open Settings > Claudian > Providers > Copilot > Resources, turn on '
      + 'Remember MCP sign-ins, then use Sign in beside each server.',
    ]);
    expect(FakeSdkCopilotSession.instances[0]?.toolListings).toEqual([]);
  });

  it('keeps a native authentication failure instead of hiding it in the sign-in summary', async () => {
    FakeSdkCopilotClient.behavior.listServers = async () => ({
      servers: [
        { name: 'notes', status: 'needs-auth', error: 'OAuth metadata could not be loaded' },
        { name: 'wiki', status: 'needs-auth' },
      ],
    });
    const client = await createClient();

    const session = await client.createSession(sessionConfig({
      availableTools: ['builtin:read'],
      resources: {
        mcpServers: {
          notes: { type: 'http', url: 'https://notes.example.test/mcp' },
          wiki: { type: 'http', url: 'https://wiki.example.test/mcp' },
        },
        skillDirectories: [],
      },
    }));

    expect(session.resourceDiagnostics).toEqual([
      '1 selected MCP server needs sign-in: wiki. Its tools are unavailable in this '
      + 'session. Open Settings > Claudian > Providers > Copilot > Resources, turn on '
      + 'Remember MCP sign-ins, then use Sign in beside that server.',
      'The MCP server notes requires authentication, so none of its tools are available '
      + 'in this session: OAuth metadata could not be loaded.',
    ]);
  });

  it('stops waiting for a server that never finishes connecting', async () => {
    await withFakeTimers(async () => {
      FakeSdkCopilotClient.behavior.listServers = async () => ({
        servers: [{ name: 'notes', status: 'pending' }],
      });
      const client = await createClient();

      const opening = client.createSession(connectingConfig()).then(
        () => new Error('The pending server unexpectedly became ready.'),
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(31_000);
      const failure = await opening;

      expect(failure).toMatchObject({ category: 'transport' });
      expect(FakeSdkCopilotSession.instances[0]?.toolListings).toEqual([]);
      expect(FakeSdkCopilotClient.instances[0]?.forceStopped).toBe(1);
    });
  });
});

/**
 * Connection state is what decides whether to wait, not whether the session may ask. A
 * runtime that has not reported a server leaves the tool listing as the authority, which answers
 * for a connected server and fails loudly for one that is not.
 */
describe('copilotSDKRuntime unreported server state', () => {
  it('still asks a selected server for its tools', async () => {
    FakeSdkCopilotClient.behavior.listServers = async () => ({ servers: [] });
    FakeSdkCopilotClient.behavior.listTools = async () => ({ tools: [{ name: 'search' }] });
    const client = await createClient();

    const session = await client.createSession(sessionConfig({
      availableTools: ['builtin:read'],
      resources: {
        mcpServers: { notes: { command: '/usr/bin/notes-mcp' } },
        skillDirectories: [],
      },
    }));

    expect(session.resourceDiagnostics).toEqual([]);
    expect(FakeSdkCopilotSession.instances[0]?.optionUpdates).toEqual([
      { tools: { availableTools: ['builtin:read', 'mcp:notes-search'] } },
    ]);
  });
});

/**
 * Selecting a server says which servers a session may reach, never that a session has
 * tools. `availableTools: []` is the port's deny-all, and a resources map does not widen
 * it: the metadata probe and any other tool-free caller connect their selected servers
 * and are granted none of their tools.
 */
describe('copilotSDKRuntime deny-all sessions with resources', () => {
  it('grants no MCP tool to a session that allows no tool', async () => {
    FakeSdkCopilotClient.behavior.listTools = async () => ({ tools: [{ name: 'search' }] });
    const client = await createClient();

    const session = await client.createSession(sessionConfig({
      availableTools: [],
      resources: {
        mcpServers: { notes: { command: '/usr/bin/notes-mcp' } },
        skillDirectories: [],
      },
    }));

    expect(FakeSdkCopilotClient.instances[0]?.sessionConfigs[0]).toMatchObject({
      tools: { availableTools: [] },
      mcp: { servers: { notes: { command: '/usr/bin/notes-mcp' } } },
    });
    expect(FakeSdkCopilotSession.instances[0]?.optionUpdates).toEqual([]);
    expect(FakeSdkCopilotSession.instances[0]?.toolListings).toEqual([]);
    expect(session.resourceDiagnostics).toEqual([]);
  });

  it('still reports a selected server that cannot be reached', async () => {
    FakeSdkCopilotClient.behavior.listServers = async () => ({
      servers: [{ error: 'spawn ENOENT', name: 'notes', status: 'failed' }],
    });
    const client = await createClient();

    const session = await client.createSession(sessionConfig({
      availableTools: [],
      resources: {
        mcpServers: { notes: { command: '/usr/bin/notes-mcp' } },
        skillDirectories: [],
      },
    }));

    expect(session.resourceDiagnostics).toEqual([expect.stringContaining('spawn ENOENT')]);
  });
});

/**
 * A selected skill directory and the path the runtime reports for it can be two spellings
 * of one place: macOS reaches every temporary directory through `/var`, a link to
 * `/private/var`, and a vault on an external disk or a synced folder is commonly a link
 * itself. Comparing spellings alone would disable the very skill that was selected.
 */
describe('copilotSDKRuntime skills reached through a link', () => {
  let root = '';

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'copilot-skill-link-'));
    mkdirSync(path.join(root, 'real', 'review'), { recursive: true });
    mkdirSync(path.join(root, 'real', 'sibling'), { recursive: true });
    writeFileSync(path.join(root, 'real', 'review', 'SKILL.md'), '---\nname: review\n---\n');
    writeFileSync(path.join(root, 'real', 'sibling', 'SKILL.md'), '---\nname: sibling\n---\n');
    symlinkSync(path.join(root, 'real'), path.join(root, 'link'), 'junction');
  });

  afterEach(() => {
    rmSync(root, { force: true, recursive: true });
  });

  it('keeps the selected skill when the runtime reports its resolved path', async () => {
    const resolvedRoot = realpathSync(path.join(root, 'real'));
    FakeSdkCopilotClient.behavior.skills = [
      {
        commandName: 'review',
        name: 'review',
        path: path.join(resolvedRoot, 'review', 'SKILL.md'),
        userInvocable: true,
      },
      {
        name: 'sibling',
        path: path.join(resolvedRoot, 'sibling', 'SKILL.md'),
        userInvocable: true,
      },
    ];
    FakeSdkCopilotClient.behavior.commands = [
      { kind: 'skill', name: 'review' },
      { kind: 'skill', name: 'sibling' },
    ];
    const client = await createClient();

    const session = await client.createSession(sessionConfig({
      resources: {
        mcpServers: {},
        skillDirectories: [path.join(root, 'link', 'review')],
      },
    }));

    expect(FakeSdkCopilotSession.instances[0]?.disabledSkills).toEqual(['sibling']);
    expect(await session.listSkillCommands()).toEqual([{ name: 'review' }]);
  });
});

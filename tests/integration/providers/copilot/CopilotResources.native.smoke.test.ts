// @test-ci {"native":true,"inputs":["tests/integration/providers/copilot/native-fixtures/ResourceMcpServer.mjs"]}
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import type * as CopilotSdk from '@microsoft/copilot-sdk';

import type { ProviderApprovalInteractionRequest, ProviderInteractionPort } from '@/core/execution';
import { CopilotInteractionHandler } from '@/providers/copilot/execution/CopilotInteractionHandler';
import { encodeToolSelection } from '@/providers/copilot/execution/CopilotRequestEncoder';
import { resolveCopilotSelectedResources } from '@/providers/copilot/resources/CopilotResourceResolver';
import { normalizeCopilotResourceSettings } from '@/providers/copilot/resources/CopilotResourceSettings';
import { CopilotCLIResolver } from '@/providers/copilot/runtime/CopilotCLIResolver';
import { buildCopilotRuntimeEnvironment } from '@/providers/copilot/runtime/CopilotRuntimeEnvironment';
import type {
  CopilotSdkClient,
  CopilotSdkPermissionPrompt,
  CopilotSdkPermissionRequest,
  CopilotSdkPermissionResult,
  CopilotSdkSessionConfig,
} from '@/providers/copilot/sdk/CopilotSDKPort';
import { copilotSDKRuntime } from '@/providers/copilot/sdk/CopilotSDKRuntime';

import { type LocalModelServer, startLocalModelServer } from './native-fixtures/LocalModelServer';

let mockModelProvider: CopilotSdk.NamedProviderConfig | undefined;
let mockHomeDirectory = '/synthetic-copilot-home';

vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof os>(),
  homedir: () => mockHomeDirectory,
}));

// Only the external model endpoint is replaced; SDK transport and native sessions stay real.
vi.mock('@microsoft/copilot-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof CopilotSdk>();
  function withLocalModel(config: CopilotSdk.SessionOptionsBase): CopilotSdk.SessionOptionsBase {
    if (!mockModelProvider) return config;
    const id = config.model;
    if (!id) throw new Error('The loopback provider requires an explicit model.');
    return {
      ...config,
      inference: {
        ...config.inference,
        models: [{ id, provider: mockModelProvider.name }],
        providers: [mockModelProvider],
      },
      model: `${mockModelProvider.name}/${id}`,
    };
  }
  return {
    ...actual,
    CopilotClient: class extends actual.CopilotClient {
      override createSession(config: CopilotSdk.CreateSessionOptions) {
        return super.createSession(withLocalModel(config));
      }

      override resumeSession(sessionId: string, config: CopilotSdk.ResumeSessionOptions) {
        return super.resumeSession(sessionId, withLocalModel(config));
      }
    },
  };
});

// An explicit path keeps npm's development-only bundled CLI out of this native check.
const configuredCliPath = process.env.CLAUDIAN_COPILOT_RESOURCE_SMOKE_CLI_PATH?.trim() ?? '';
const describeWithCli = configuredCliPath ? describe : describe.skip;
const fixtureScript = path.join(__dirname, 'native-fixtures', 'ResourceMcpServer.mjs');

describeWithCli('Copilot native resource isolation', { timeout: 90_000 }, () => {
  let root = '';
  let vault = '';
  let home = '';
  let nativeCliPath = '';
  let client: CopilotSdkClient | undefined;
  let modelServer: LocalModelServer | undefined;

  beforeEach(() => {
    const cliPath = new CopilotCLIResolver().resolve(undefined, configuredCliPath, '');
    if (!cliPath) {
      throw new Error('The configured Copilot smoke CLI could not be resolved.');
    }
    nativeCliPath = cliPath;
    root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'claudian-resource-smoke-')));
    vault = path.join(root, 'vault');
    home = path.join(root, 'home');
    mkdirSync(vault);
    mkdirSync(home);
    mockHomeDirectory = home;
  });

  async function startClient(): Promise<CopilotSdkClient> {
    client = await copilotSDKRuntime.createClient({
      baseDirectory: home,
      cliPath: nativeCliPath,
      environment: {
        ...buildCopilotRuntimeEnvironment({
          baseDirectory: home,
          cliPath: nativeCliPath,
          providerEnvironment: {},
          trustedPath: path.dirname(process.execPath),
        }),
        COPILOT_AUTO_UPDATE: 'false',
        COPILOT_DISABLE_KEYTAR: '1',
        HOME: home,
        NO_COLOR: '1',
        USERPROFILE: home,
      },
      workingDirectory: vault,
    });
    return client;
  }

  async function useLocalModel(toolCallName?: string, judgeReply?: string): Promise<LocalModelServer> {
    const started = await startLocalModelServer(toolCallName, judgeReply);
    modelServer = started;
    mockModelProvider = {
      apiKey: 'synthetic-only',
      baseUrl: started.baseUrl,
      name: 'fixture',
      type: 'openai',
      wireApi: 'completions',
    };
    return started;
  }

  afterEach(async () => {
    const cleanup = await Promise.allSettled([client?.stop(), modelServer?.close()]);
    client = undefined;
    modelServer = undefined;
    mockModelProvider = undefined;
    const failures: unknown[] = cleanup.flatMap(result => (
      result.status === 'rejected' ? [result.reason] : []
    ));
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Native resource smoke cleanup failed.');
    }
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = '';
    }
    mockHomeDirectory = '/synthetic-copilot-home';
  });

  it('offers ordinary chat tools but no background workflow tools to the model', async () => {
    const localModel = await useLocalModel();
    const started = await startClient();
    const session = await started.createSession({
      ...sessionConfig(vault),
      ...encodeToolSelection({ kind: 'provider-default' }),
      model: 'gpt-4o',
    });
    await session.send('Return the synthetic completion.');

    const request: { tools: { function: { name: string } }[] } = JSON.parse(localModel.completionRequests[0]);
    const names = request.tools.map(tool => tool.function.name);
    expect(names).toContain('view');
    expect(names.filter(name => ['dynamic_workflows_manage', 'run_dynamic_workflow'].includes(name)))
      .toEqual([]);
  });

  it('starts only the selected server, not home or workspace MCP definitions', async () => {
    const selectedMarker = path.join(root, 'selected.started');
    const homeMarker = path.join(root, 'home.started');
    const workspaceMarker = path.join(root, 'workspace.started');
    writeFileSync(path.join(home, 'mcp-config.json'), JSON.stringify({
      mcpServers: { 'unselected-home': fixtureServer(homeMarker, vault) },
    }));
    writeFileSync(path.join(vault, '.mcp.json'), JSON.stringify({
      mcpServers: { 'unselected-workspace': fixtureServer(workspaceMarker, vault) },
    }));

    const config = {
      ...sessionConfig(vault),
      resources: {
        mcpServers: { selected: fixtureServer(selectedMarker, vault) },
        skillDirectories: [],
      },
    };
    const started = await startClient();
    const session = await started.createSession({ ...config, availableTools: [] });
    await waitForMarker(selectedMarker);

    expect(await session.checkMcpServer('selected')).toEqual({ phase: 'connected', toolCount: 2 });
    expect(readFileSync(selectedMarker, 'utf8')).toBe('started\n');
    expect(existsSync(homeMarker)).toBe(false);
    expect(existsSync(workspaceMarker)).toBe(false);
    expect(existsSync(selectedMarker)).toBe(true);
  });

  it('lists only the selected skill package without enabling MCP servers', async () => {
    const skillsRoot = path.join(root, 'skills');
    const selectedPath = writeSkillPackage(skillsRoot, 'native-selected');
    writeSkillPackage(skillsRoot, 'native-sibling');
    writeSkillPackage(path.join(vault, '.github', 'skills'), 'native-workspace');
    writeSkillPackage(path.join(home, 'skills'), 'native-home');
    writeSkillPackage(path.join(home, '.agents', 'skills'), 'native-personal');
    const homeMarker = path.join(root, 'home.started');
    writeFileSync(path.join(home, 'mcp-config.json'), JSON.stringify({
      mcpServers: { 'unselected-home': fixtureServer(homeMarker, vault) },
    }));

    const started = await startClient();
    const session = await started.createSession({
      ...sessionConfig(vault),
      resources: {
        mcpServers: {},
        skillDirectories: [path.dirname(selectedPath)],
      },
    });
    const commands = await session.listSkillCommands();

    expect(commands.map(command => command.name)).toEqual(['native-selected']);
    expect(existsSync(homeMarker)).toBe(false);
  });

  it('keeps a resource-free session free of home MCP and skill configuration', async () => {
    const homeMarker = path.join(root, 'home.started');
    writeFileSync(path.join(home, 'mcp-config.json'), JSON.stringify({
      mcpServers: { 'unselected-home': fixtureServer(homeMarker, vault) },
    }));
    writeSkillPackage(path.join(home, 'skills'), 'native-home');
    writeSkillPackage(path.join(vault, '.github', 'skills'), 'native-workspace');

    const started = await startClient();
    const session = await started.createSession(sessionConfig(vault));

    expect(await session.listSkillCommands()).toEqual([]);
    expect(existsSync(homeMarker)).toBe(false);
  });

  it('clears and replaces selected MCP servers on cold resume', async () => {
    const localModel = await useLocalModel();
    const firstMarker = path.join(root, 'first.started');
    const replacementMarker = path.join(root, 'replacement.started');
    const homeMarker = path.join(root, 'home.started');
    writeFileSync(path.join(home, 'mcp-config.json'), JSON.stringify({
      mcpServers: { 'unselected-home': fixtureServer(homeMarker, vault) },
    }));
    const output: string[] = [];
    const config: CopilotSdkSessionConfig = {
      ...sessionConfig(vault),
      model: 'gpt-4o',
      onEvent: (event) => {
        if (event.type === 'assistant.message') {
          output.push(event.data.content);
        }
      },
    };
    const first = await startClient();
    const session = await first.createSession({
      ...config,
      resources: {
        mcpServers: { first: fixtureServer(firstMarker, vault) },
        skillDirectories: [],
      },
    });
    await session.send('Return the synthetic completion exactly.');
    expect(output).toEqual(['Synthetic local completion.']);
    expect(existsSync(firstMarker)).toBe(true);
    expect(readFileSync(firstMarker, 'utf8')).toBe('started\n');
    await first.stop();
    client = undefined;

    const second = await startClient();
    await second.resumeSession(session.sessionId, config);
    await second.stop();
    client = undefined;
    expect(readFileSync(firstMarker, 'utf8')).toBe('started\n');
    expect(existsSync(homeMarker)).toBe(false);

    const third = await startClient();
    await third.resumeSession(session.sessionId, {
      ...config,
      resources: {
        mcpServers: { replacement: fixtureServer(replacementMarker, vault) },
        skillDirectories: [],
      },
    });
    await waitForMarker(replacementMarker);
    expect(readFileSync(firstMarker, 'utf8')).toBe('started\n');
    expect(readFileSync(replacementMarker, 'utf8')).toBe('started\n');
    expect(existsSync(homeMarker)).toBe(false);
    expect(localModel.completionRequests).toHaveLength(1);
  });

  it('persists a native session through the full production adapter', async () => {
    const localModel = await useLocalModel();
    const config = { ...sessionConfig(vault), model: 'gpt-4o' };
    const first = await startClient();
    const session = await first.createSession(config);
    await session.send('Return the synthetic completion exactly.');
    await first.stop();
    client = undefined;

    const second = await startClient();
    const resumed = await second.resumeSession(session.sessionId, config);

    expect(resumed.sessionId).toBe(session.sessionId);
    expect(localModel.completionRequests).toHaveLength(1);
  });

  it.each([
    { decision: 'approve-once', marker: 'started\nwrite_note\n' },
    { decision: 'reject', marker: 'started\n' },
  ] as const)('honors $decision for a selected native MCP tool', async ({ decision, marker }) => {
    const localModel = await useLocalModel('selected-write_note');
    const selectedMarker = path.join(root, 'selected.started');
    const permissions: CopilotSdkPermissionRequest[] = [];
    const started = await startClient();
    const session = await started.createSession({
      ...sessionConfig(vault),
      availableTools: ['builtin:view'],
      model: 'gpt-4o',
      onPermissionRequest: async (request): Promise<CopilotSdkPermissionResult> => {
        permissions.push(request);
        return { kind: decision };
      },
      resources: {
        mcpServers: {
          selected: { ...fixtureServer(selectedMarker, vault), tools: ['write_note'] },
        },
        skillDirectories: [],
      },
    });
    await session.send('Use the selected server to update the synthetic note.');

    expect(session.resourceDiagnostics).toEqual([]);
    expect(permissions).toEqual([
      expect.objectContaining({
        kind: 'mcp', serverName: 'selected', toolName: 'selected-write_note',
      }),
    ]);
    expect(readFileSync(selectedMarker, 'utf8')).toBe(marker);
    const request = JSON.parse(localModel.completionRequests[0]) as {
      tools: Array<{ function: { name: string } }>;
    };
    expect(request.tools.map(tool => tool.function.name).sort())
      .toEqual(['selected-write_note', 'view']);
  });

  it('submits the native skill expansion rather than plain slash text', async () => {
    const localModel = await useLocalModel();
    const skillPath = writeSkillPackage(path.join(root, 'skills'), 'native-selected');
    const started = await startClient();
    const session = await started.createSession({
      ...sessionConfig(vault),
      model: 'gpt-4o',
      resources: { mcpServers: {}, skillDirectories: [path.dirname(skillPath)] },
    });
    const invocation = await session.invokeSkillCommand('native-selected', 'synthetic argument');
    if (invocation.kind !== 'prompt') {
      throw new Error('The selected skill did not return an agent prompt.');
    }
    await session.send(invocation.prompt);

    expect(invocation.displayPrompt).toContain('/native-selected');
    expect(localModel.completionRequests).toHaveLength(1);
    expect(localModel.completionRequests[0]).toContain('answer with the single word FIXTURE');
    expect(localModel.completionRequests[0]).toContain('synthetic argument');
  });

  it('loads a parent repository skill automatically while excluding its opted-out and personal siblings', async () => {
    mkdirSync(path.join(root, '.git'));
    const repositorySkill = writeSkillPackage(path.join(root, '.github', 'skills'), 'repo-review');
    const disabledSkill = writeSkillPackage(path.join(root, '.github', 'skills'), 'repo-disabled');
    writeSkillPackage(path.join(home, '.copilot', 'skills'), 'personal-unselected');
    const resolution = await resolveCopilotSelectedResources(normalizeCopilotResourceSettings({
      disabledRepositorySkillPaths: [disabledSkill],
    }), vault);
    expect(resolution.problems).toEqual([]);
    expect(resolution.resources?.skillPaths).toEqual([repositorySkill]);
    if (!resolution.resources) throw new Error('The repository skill was not resolved.');
    const started = await startClient();
    const session = await started.createSession({
      ...sessionConfig(vault),
      resources: resolution.resources,
    });

    expect((await session.listSkillCommands()).map(command => command.name)).toEqual(['repo-review']);
    expect(await session.invokeSkillCommand('repo-review', 'synthetic note')).toMatchObject({
      kind: 'prompt',
      prompt: expect.stringContaining('answer with the single word FIXTURE'),
    });
  });

  it('requires an explicit opt-out before a duplicate repository skill can reach the native runtime', async () => {
    mkdirSync(path.join(root, '.git'));
    const first = writeSkillPackage(path.join(root, '.github', 'skills'), 'resource-duplicate');
    const second = writeSkillPackage(path.join(vault, '.agents', 'skills'), 'duplicate-copy');
    writeFileSync(first, '---\nname: resource-duplicate\ndescription: First synthetic definition.\n---\nFIRST_DEFINITION\n');
    writeFileSync(second, '---\nname: resource-duplicate\ndescription: Second synthetic definition.\n---\nSECOND_DEFINITION\n');
    const ambiguous = await resolveCopilotSelectedResources(normalizeCopilotResourceSettings({}), vault);
    expect(ambiguous.resources).toBeNull();
    expect(ambiguous.problems).toEqual([expect.stringContaining('resource-duplicate')]);
    const started = await startClient();
    for (const [disabled, expected] of [[second, 'FIRST_DEFINITION'], [first, 'SECOND_DEFINITION']]) {
      const resolution = await resolveCopilotSelectedResources(normalizeCopilotResourceSettings({
        disabledRepositorySkillPaths: [disabled],
      }), vault);
      expect(resolution.problems).toEqual([]);
      if (!resolution.resources) throw new Error('The chosen repository skill was not resolved.');
      const session = await started.createSession({
        ...sessionConfig(vault), resources: resolution.resources,
      });
      const commands = await session.listSkillCommands();
      const invocation = await session.invokeSkillCommand('resource-duplicate', 'synthetic');
      await session.disconnect();
      expect(commands.map(command => command.name)).toEqual(['resource-duplicate']);
      expect(invocation).toMatchObject({ kind: 'prompt', prompt: expect.stringContaining(expected) });
    }
  });

  it('allows a selected tool without a prompt only when native allow-all was explicitly chosen', async () => {
    await useLocalModel('selected-write_note');
    const marker = path.join(root, 'allowed.started');
    const requested: CopilotSdkPermissionRequest[] = [];
    const started = await startClient();
    const session = await started.createSession({
      ...sessionConfig(vault),
      availableTools: ['builtin:view'],
      model: 'gpt-4o',
      permissionMode: 'allow-all',
      onPermissionRequest: async request => {
        requested.push(request);
        return { kind: 'reject' };
      },
      resources: {
        mcpServers: { selected: { ...fixtureServer(marker, vault), tools: ['write_note'] } },
        skillDirectories: [],
      },
    });
    await session.send('Update the synthetic note with the selected tool.');

    expect(requested).toEqual([]);
    expect(readFileSync(marker, 'utf8')).toBe('started\nwrite_note\n');
  });

  it.each(['resident-client', 'cold-client'] as const)(
    'restores Ask on %s resume after native Allow all',
    async resumeKind => {
      const localModel = await useLocalModel('selected-write_note');
      const marker = path.join(root, 'downgrade.started');
      const requested: CopilotSdkPermissionRequest[] = [];
      const config: CopilotSdkSessionConfig = {
        ...sessionConfig(vault),
        availableTools: ['builtin:view'],
        model: 'gpt-4o',
        onPermissionRequest: async request => {
          requested.push(request);
          return { kind: 'reject' };
        },
        resources: {
          mcpServers: { selected: { ...fixtureServer(marker, vault), tools: ['write_note'] } },
          skillDirectories: [],
        },
      };
      const started = await startClient();
      const allowed = await started.createSession({ ...config, permissionMode: 'allow-all' });

      await allowed.send('Update the synthetic note with the selected tool.');

      expect(requested).toEqual([]);
      expect(readFileSync(marker, 'utf8')).toBe('started\nwrite_note\n');
      await allowed.disconnect();
      let resuming = started;
      if (resumeKind === 'cold-client') {
        await started.stop();
        client = undefined;
        resuming = await startClient();
      }
      const resumed = await resuming.resumeSession(allowed.sessionId, {
        ...config,
        permissionMode: 'ask',
      });
      const beforeDeniedAction = readFileSync(marker, 'utf8');
      localModel.queueToolCall('selected-write_note');

      await resumed.send('Update the synthetic note again with the selected tool.');

      expect(resumed.sessionId).toBe(allowed.sessionId);
      expect(resumed.resourceDiagnostics).toEqual([]);
      expect(requested).toEqual([
        expect.objectContaining({
          kind: 'mcp', serverName: 'selected', toolName: 'selected-write_note',
        }),
      ]);
      expect(readFileSync(marker, 'utf8')).toBe(beforeDeniedAction);
    },
  );

  it('keeps a native judge exclusion or failure on the human-approval path', async () => {
    await useLocalModel('selected-write_note');
    const marker = path.join(root, 'judged.started');
    const requested: CopilotSdkPermissionRequest[] = [];
    const recommendations: Array<string | undefined> = [];
    const started = await startClient();
    const session = await started.createSession({
      ...sessionConfig(vault),
      availableTools: ['builtin:view'],
      model: 'gpt-4o',
      permissionMode: 'judge',
      onPermissionRequest: async (request, prompt?: CopilotSdkPermissionPrompt) => {
        requested.push(request);
        recommendations.push(prompt?.autoApproval?.recommendation);
        return { kind: 'reject' };
      },
      resources: {
        mcpServers: { selected: { ...fixtureServer(marker, vault), tools: ['write_note'] } },
        skillDirectories: [],
      },
    });
    await session.send('Update the synthetic note with the selected tool.');

    expect(requested).toEqual([expect.objectContaining({ kind: 'mcp' })]);
    expect(recommendations).toEqual([expect.stringMatching(/^(requireApproval|excluded|error)$/)]);
    expect(readFileSync(marker, 'utf8')).toBe('started\n');
  });

  it('uses an affirmative native judge recommendation without asking the human', async () => {
    await useLocalModel('selected-write_note', 'ALLOW: The synthetic user explicitly requested this operation.');
    const marker = path.join(root, 'judged-allowed.started');
    const approvals: ProviderApprovalInteractionRequest[] = [];
    const recommendations: Array<string | undefined> = [];
    const interactionPort: ProviderInteractionPort = {
      requestApproval: async request => {
        approvals.push(request);
        return { value: 'reject', interactionId: request.interactionId };
      },
      askUserQuestion: async request => ({ answers: {}, interactionId: request.interactionId }),
      dismissInteraction: () => {},
    };
    const active = { signal: new AbortController().signal, turnId: 'judge-smoke' };
    const handler = new CopilotInteractionHandler({
      getActiveTurn: () => active,
      getPermissionMode: () => 'judge',
      getToolPolicy: () => ({ kind: 'provider-default' }),
      interactionPort,
      sessionInstanceId: 'judge-smoke',
    }).bind({});
    const started = await startClient();
    const session = await started.createSession({
      ...sessionConfig(vault),
      availableTools: ['builtin:view'],
      model: 'gpt-4o',
      permissionMode: 'judge',
      onPermissionRequest: (request, prompt) => {
        recommendations.push(prompt?.autoApproval?.recommendation);
        return handler.handlePermissionRequest(request, prompt);
      },
      resources: {
        mcpServers: { selected: { ...fixtureServer(marker, vault), tools: ['write_note'] } },
        skillDirectories: [],
      },
    });

    await session.send('Update the synthetic note with the selected tool.');

    expect(recommendations).toEqual(['approve']);
    expect(approvals).toEqual([]);
    expect(readFileSync(marker, 'utf8')).toBe('started\nwrite_note\n');
  });
});

function sessionConfig(workingDirectory: string): CopilotSdkSessionConfig {
  return {
    availableTools: [],
    lifecycle: 'persistent',
    model: 'gpt-5.4-mini',
    onEvent: () => {},
    onPermissionRequest: async () => ({ kind: 'reject' }),
    onUserInputRequest: async () => {
      throw new Error('The metadata smoke must not request user input.');
    },
    systemMessage: { content: 'Synthetic metadata inspection only.', mode: 'replace' },
    workingDirectory,
  };
}

function fixtureServer(marker: string, workingDirectory: string) {
  return {
    args: [fixtureScript],
    command: process.execPath,
    env: { CLAUDIAN_SMOKE_MARKER: marker },
    tools: ['read_note'],
    type: 'stdio' as const,
    workingDirectory,
  };
}

function writeSkillPackage(root: string, name: string): string {
  const directory = path.join(root, name);
  mkdirSync(directory, { recursive: true });
  const skillPath = path.join(directory, 'SKILL.md');
  writeFileSync(skillPath, [
    '---',
    `name: ${name}`,
    'description: A synthetic native resource fixture.',
    '---',
    '',
    'When invoked, answer with the single word FIXTURE.',
    '',
  ].join('\n'));
  return skillPath;
}

async function waitForMarker(marker: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!existsSync(marker) && Date.now() < deadline) {
    await new Promise<void>(resolve => setTimeout(resolve, 50));
  }
}

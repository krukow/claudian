import '@/providers';

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';

import { getInstallationKey } from '@/core/device/InstallationKey';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import type { ProviderCommandLoaderContext } from '@/core/providers/types';
import { CopilotCommandLoader } from '@/providers/copilot/app/CopilotCommandLoader';
import { CopilotCommandMetadataProbe } from '@/providers/copilot/app/CopilotCommandMetadataProbe';
import { createCopilotWorkspaceServices } from '@/providers/copilot/app/CopilotWorkspaceServices';
import { updateCopilotHostResources } from '@/providers/copilot/resources/CopilotHostResources';
import { discoverCopilotResources } from '@/providers/copilot/resources/CopilotResourceInventory';
import { updateCopilotProviderSettings } from '@/providers/copilot/settings';

import {
  createDeferred,
  FakeCopilotSdkClient,
  FakeCopilotSDKRuntime,
} from '../sdk/FakeCopilotSDKRuntime';

const VAULT_PATH = '/vault';

let skillRoot = '';

vi.mock(import('node:os'), async importOriginal => ({
  ...await importOriginal(),
  homedir: () => path.join(skillRoot, 'home'),
}));

beforeEach(async () => {
  skillRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'copilot-command-loader-')));
});

afterEach(async () => {
  await rm(skillRoot, { force: true, recursive: true });
});

async function writeSkill(name: string): Promise<string> {
  const skillPath = path.join(skillRoot, name, 'SKILL.md');
  await mkdir(path.dirname(skillPath), { recursive: true });
  await writeFile(skillPath, `---\nname: ${name}\n---\nbody\n`, 'utf8');
  return skillPath;
}

async function createHost(selectedSkillPaths: string[] = [], vaultDirectory = VAULT_PATH): Promise<ProviderHost> {
  const settings: Record<string, unknown> = {};
  updateCopilotProviderSettings(settings, {
    discoveredModels: [{
      contextWindow: 200_000,
      displayName: 'GPT-5',
      rawId: 'gpt-5',
      reasoningEfforts: [],
      supportsReasoning: false,
      supportsVision: false,
    }],
    enabled: true,
    resourcesByHost: {
      [getInstallationKey()]: {
        additionalMcpConfigPaths: [],
        additionalSkillRoots: [],
        rememberMcpSignIns: true,
        selectedMcpServers: [],
        selectedSkillPaths,
      },
    },
    visibleModels: ['gpt-5'],
  });

  const { host } = await createProviderHostFixture({ settings, overrides: {
    workingDirectory: vaultDirectory,
    getResolvedProviderCliPath: async () => '/usr/local/bin/copilot',
  } });
  return host;
}

function loaderContext(): ProviderCommandLoaderContext {
  return {
    allowIsolatedMetadataCreation: true,
    conversation: null,
    plugin: {} as ProviderHost,
  };
}

describe('CopilotCommandLoader', () => {
  it('can discover repository commands without an explicit skill selection', async () => {
    const skillPath = await writeSkill('review');
    const probe = new CopilotCommandMetadataProbe((await createHost()).getRuntimeHost('copilot'));

    expect(new CopilotCommandLoader(probe).isAvailable(
      (await createHost()).settings as unknown as Record<string, unknown>,
    )).toBe(true);
    expect(new CopilotCommandLoader(probe).isAvailable(
      (await createHost([skillPath])).settings as unknown as Record<string, unknown>,
    )).toBe(true);
  });

  it('lists automatically enabled repository skills on an isolated, tool-free runtime', async () => {
    const vault = path.join(skillRoot, 'content');
    const skillPath = path.join(skillRoot, '.github', 'skills', 'repo-review', 'SKILL.md');
    await mkdir(vault);
    await mkdir(path.join(skillRoot, '.git'));
    await mkdir(path.dirname(skillPath), { recursive: true });
    await writeFile(skillPath, '---\nname: repo-review\n---\nReview notes.\n');
    const client = new FakeCopilotSdkClient({
      onSessionCreated: session => { session.skillCommands = [{ name: 'repo-review' }]; },
    });
    const host = await createHost([], vault);
    const loader = new CopilotCommandLoader(new CopilotCommandMetadataProbe(host.getRuntimeHost('copilot'), {
      runtime: new FakeCopilotSDKRuntime(() => client),
    }));

    const result = await loader.loadCommands(loaderContext());

    expect(loader.isAvailable(host.settings)).toBe(true);
    expect(result).toEqual({
      status: 'ready',
      items: [{
        content: '', id: 'copilot-skill-repo-review', kind: 'skill',
        name: 'repo-review', source: 'sdk', userInvocable: true,
      }],
    });
    expect(client.lastSession?.config.resources).toEqual({
      mcpServers: {}, skillDirectories: [path.dirname(skillPath)],
    });
    expect(client.lastSession?.config.availableTools).toEqual([]);
  });

  /**
   * A fingerprint is a cache identity that is kept and compared long after the listing it
   * belongs to, so the skills it names are digested rather than spelled out.
   */
  it('names the selection without carrying the paths it names', async () => {
    const skillPath = await writeSkill('review');
    const loader = new CopilotCommandLoader(new CopilotCommandMetadataProbe((await createHost()).getRuntimeHost('copilot')));
    const settings = (await createHost([skillPath])).settings as unknown as Record<string, unknown>;

    const fingerprint = loader.getCacheFingerprint(settings);

    expect(fingerprint).not.toContain(skillPath);
    expect(fingerprint).not.toEqual(loader.getCacheFingerprint(
      (await createHost()).settings as unknown as Record<string, unknown>,
    ));
    loader.requestRefresh();
    expect(loader.getCacheFingerprint(settings)).not.toEqual(fingerprint);
  });

  it('invalidates command metadata when a repository skill is disabled', async () => {
    const host = await createHost();
    const loader = new CopilotCommandLoader(new CopilotCommandMetadataProbe(host.getRuntimeHost('copilot')));
    const before = loader.getCacheFingerprint(host.settings);
    const skillPath = '/repo/.github/skills/review/SKILL.md';
    updateCopilotProviderSettings(host.settings, {
      resourcesByHost: {
        [getInstallationKey()]: {
          additionalMcpConfigPaths: [], additionalSkillRoots: [], selectedMcpServers: [],
          rememberMcpSignIns: true, selectedSkillPaths: [], disabledRepositorySkillPaths: [skillPath],
        },
      },
    });

    expect(loader.getCacheFingerprint(host.settings)).not.toBe(before);
    expect(loader.getCacheFingerprint(host.settings)).not.toContain(skillPath);
  });

  /**
   * The listing runs on a client and a session of its own, and leaves neither behind: the
   * native session was Claudian's own lease, so it is deleted rather than left in the
   * user's history.
   */
  it('lists the selected skills on its own runtime and leaves nothing running', async () => {
    const skillPath = await writeSkill('review');
    const client = new FakeCopilotSdkClient({
      onSessionCreated: (session) => {
        session.skillCommands = [{ description: 'Review a note', name: 'review' }];
      },
    });
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const probe = new CopilotCommandMetadataProbe((await createHost([skillPath])).getRuntimeHost('copilot'), { runtime });

    const result = await new CopilotCommandLoader(probe).loadCommands(loaderContext());

    expect(result).toEqual({
      items: [{
        content: '',
        description: 'Review a note',
        id: 'copilot-skill-review',
        kind: 'skill',
        name: 'review',
        source: 'sdk',
        userInvocable: true,
      }],
      status: 'ready',
    });
    expect(client.lastSession?.config.model).toBe('gpt-5');
    expect(client.lastSession?.config.resources).toEqual({
      mcpServers: {},
      skillDirectories: [path.dirname(skillPath)],
    });
    expect(client.lastSession?.config.availableTools).toEqual([]);
    expect(client.deletedSessions).toEqual([client.lastSession?.sessionId]);
    expect(client.stopped).toBe(1);
  });

  it.each(['disconnect', 'delete', 'stop'] as const)(
    'reports %s cleanup failure rather than publishing a successful listing',
    async (step) => {
      const skillPath = await writeSkill('review');
      const failure = async (): Promise<never> => { throw new Error(`${step} failed`); };
      const client = new FakeCopilotSdkClient({
        ...(step === 'delete' ? { deleteSessionBehavior: failure } : {}),
        ...(step === 'stop' ? { stopBehavior: failure } : {}),
        onSessionCreated: session => {
          session.skillCommands = [{ name: 'review' }];
          if (step === 'disconnect') {
            session.disconnectBehavior = failure;
          }
        },
      });
      const probe = new CopilotCommandMetadataProbe((await createHost([skillPath])).getRuntimeHost('copilot'), {
        runtime: new FakeCopilotSDKRuntime(() => client),
      });

      const result = await new CopilotCommandLoader(probe).loadCommands(loaderContext());

      expect(result.status).toBe('error');
      expect(client.stopped).toBe(1);
    },
  );

  it('reports an unreadable selected skill instead of caching an empty listing', async () => {
    const runtime = new FakeCopilotSDKRuntime();
    const probe = new CopilotCommandMetadataProbe(
      (await createHost([path.join(skillRoot, 'missing', 'SKILL.md')])).getRuntimeHost('copilot'), { runtime },
    );

    const result = await new CopilotCommandLoader(probe).loadCommands(loaderContext());

    expect(result.status).toBe('error');
    expect(runtime.clients).toEqual([]);
    await expect(probe.dispose()).resolves.toBeUndefined();
  });

  it.each([false, true])('ignores an opted-out unreadable repository package without hiding its inventory diagnostic (explicit: %s)', async (explicit) => {
    const vault = path.join(skillRoot, 'content');
    const broken = path.join(skillRoot, '.github', 'skills', 'disabled', 'SKILL.md');
    await mkdir(vault);
    await mkdir(path.join(skillRoot, '.git'));
    await mkdir(broken, { recursive: true });
    const healthy = await writeSkill('healthy');
    const host = await createHost(explicit ? [healthy, broken] : [healthy], vault);
    updateCopilotProviderSettings(host.settings, {
      resourcesByHost: updateCopilotHostResources(host.getRuntimeHost('copilot').config, getInstallationKey(), {
        disabledRepositorySkillPaths: [broken],
      }),
    });
    const client = new FakeCopilotSdkClient({
      onSessionCreated: session => { session.skillCommands = [{ name: 'healthy' }]; },
    });
    const loader = new CopilotCommandLoader(new CopilotCommandMetadataProbe(host.getRuntimeHost('copilot'), {
      runtime: new FakeCopilotSDKRuntime(() => client),
    }));

    const result = await loader.loadCommands(loaderContext());
    const inventory = await discoverCopilotResources({
      homeDirectory: path.join(skillRoot, 'home'), vaultDirectory: vault,
      additionalMcpConfigPaths: [], additionalSkillRoots: [path.dirname(healthy)],
    });

    expect(result).toEqual({
      status: 'ready',
      items: [{
        content: '', id: 'copilot-skill-healthy', kind: 'skill', name: 'healthy',
        source: 'sdk', userInvocable: true,
      }],
    });
    expect(client.lastSession?.config.resources).toEqual({
      mcpServers: {}, skillDirectories: [path.dirname(healthy)],
    });
    expect(inventory.problems).toEqual([expect.stringContaining(broken)]);
  });

  it('keeps enabled repository read failures actionable instead of reporting ready command metadata', async () => {
    const vault = path.join(skillRoot, 'content');
    const broken = path.join(skillRoot, '.github', 'skills', 'enabled', 'SKILL.md');
    await mkdir(vault);
    await mkdir(path.join(skillRoot, '.git'));
    await mkdir(broken, { recursive: true });
    const runtime = new FakeCopilotSDKRuntime();
    const loader = new CopilotCommandLoader(new CopilotCommandMetadataProbe(
      (await createHost([await writeSkill('healthy')], vault)).getRuntimeHost('copilot'), { runtime },
    ));

    const result = await loader.loadCommands(loaderContext());

    expect(result.status).toBe('error');
    expect(runtime.clients).toEqual([]);
  });

  it('reports conflicting repository commands until a competing package is opted out', async () => {
    const vault = path.join(skillRoot, 'content');
    const first = path.join(skillRoot, '.github', 'skills', 'first', 'SKILL.md');
    const second = path.join(vault, '.agents', 'skills', 'second', 'SKILL.md');
    await mkdir(path.join(skillRoot, '.git'));
    for (const skillPath of [first, second]) {
      await mkdir(path.dirname(skillPath), { recursive: true });
      await writeFile(skillPath, '---\nname: repo-review\n---\nReview notes.\n');
    }
    const host = await createHost([], vault);
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => { session.skillCommands = [{ name: 'repo-review' }]; },
    }));
    const loader = new CopilotCommandLoader(new CopilotCommandMetadataProbe(host.getRuntimeHost('copilot'), { runtime }));

    expect((await loader.loadCommands(loaderContext())).status).toBe('error');
    expect(runtime.clients).toEqual([]);
    updateCopilotProviderSettings(host.settings, {
      resourcesByHost: updateCopilotHostResources(host.getRuntimeHost('copilot').config, getInstallationKey(), {
        disabledRepositorySkillPaths: [second],
      }),
    });
    const resolved = await loader.loadCommands(loaderContext());

    expect(resolved).toEqual({
      status: 'ready',
      items: [{
        content: '', id: 'copilot-skill-repo-review', kind: 'skill', name: 'repo-review',
        source: 'sdk', userInvocable: true,
      }],
    });
    expect(runtime.lastClient?.lastSession?.config.resources).toEqual({
      mcpServers: {}, skillDirectories: [path.dirname(first)],
    });
  });

  it('starts no runtime when nothing is selected', async () => {
    const runtime = new FakeCopilotSDKRuntime();
    const probe = new CopilotCommandMetadataProbe((await createHost()).getRuntimeHost('copilot'), { runtime });

    const result = await new CopilotCommandLoader(probe).loadCommands(loaderContext());

    expect(result).toEqual({ status: 'empty' });
    expect(runtime.clients).toEqual([]);
  });

  it('drains an active metadata probe before disposing workspace services', async () => {
    const skillPath = await writeSkill('review');
    const entered = createDeferred();
    const release = createDeferred();
    const client = new FakeCopilotSdkClient({
      sessionGate: async () => {
        entered.resolve();
        await release.promise;
      },
    });
    const host = await createHost([skillPath]);
    const runtime = new FakeCopilotSDKRuntime(() => client);
    const probe = new CopilotCommandMetadataProbe(host.getRuntimeHost('copilot'), { runtime });
    const workspace = createCopilotWorkspaceServices(host, { commandMetadataProbe: probe });
    const listing = probe.load();
    await entered.promise;
    const queued = Promise.allSettled([probe.load()]);
    let disposed = false;
    const disposal = Promise.resolve(workspace.dispose?.()).then(() => { disposed = true; });
    await Promise.resolve();
    await Promise.resolve();
    const disposedWhileOpening = disposed;
    release.resolve();
    await Promise.all([listing, disposal]);

    expect(disposedWhileOpening).toBe(false);
    expect(await queued).toEqual([{ status: 'rejected', reason: expect.objectContaining({ message: expect.stringContaining('disposed') }) }]);
    expect(runtime.clients).toHaveLength(1);
    expect(client.deletedSessions).toEqual([client.lastSession?.sessionId]);
    expect(client.stopped).toBe(1);
  });

  it('reports a native stop failure while shutdown drains a command listing', async () => {
    const enteredStop = createDeferred();
    const release = createDeferred();
    const error = new Error('Native stop failed');
    const client = new FakeCopilotSdkClient({ stopBehavior: async () => {
      enteredStop.resolve();
      await release.promise;
      throw error;
    } });
    const host = await createHost([await writeSkill('review')]);
    const probe = new CopilotCommandMetadataProbe(host.getRuntimeHost('copilot'), { runtime: new FakeCopilotSDKRuntime(() => client) });
    const listing = probe.load();
    await enteredStop.promise;
    const settled = Promise.allSettled([listing, probe.dispose()]);
    release.resolve();
    expect(await settled).toMatchObject([
      { status: 'rejected', reason: error },
      { status: 'rejected', reason: { errors: [error] } },
    ]);
  });

  it('does not commit a runtime change until the old skill probe releases its client', async () => {
    const enteredStop = createDeferred();
    const release = createDeferred();
    let stopped = false;
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({ stopBehavior: async () => {
      enteredStop.resolve();
      await release.promise;
      stopped = true;
    } }));
    const host = await createHost([await writeSkill('review')]);
    const probe = new CopilotCommandMetadataProbe(host.getRuntimeHost('copilot'), { runtime });
    const workspace = createCopilotWorkspaceServices(host, { commandMetadataProbe: probe });
    const listing = probe.load();
    try {
      await enteredStop.promise;
      const observed = createDeferred<boolean>();
      const transition = host.runProviderExecutionTransition(['copilot'], async () => { observed.resolve(stopped); });
      const atCommit = Promise.race([observed.promise, new Promise<boolean>(resolve => setImmediate(() => resolve(true)))]);
      const didNotCommitEarly = await atCommit;
      release.resolve();
      await Promise.all([listing, transition]);
      expect(didNotCommitEarly).toBe(true);
      expect(await observed.promise).toBe(true);
    } finally {
      release.resolve();
      await workspace.dispose?.();
    }
  });
});

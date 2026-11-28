/**
 * @vitest-environment jsdom
 */

import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { configureAxe } from '@test/helpers/accessibility';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { fireEvent, waitFor, within } from '@testing-library/dom';
import { Notice } from 'obsidian';

import { getInstallationKey } from '@/core/device/InstallationKey';
import { getProviderConfig } from '@/core/providers/providerConfig';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { createCopilotWorkspaceServices } from '@/providers/copilot/app/CopilotWorkspaceServices';
import { computeCopilotEnvironmentHash } from '@/providers/copilot/env/CopilotSettingsReconciler';
import { copilotProviderRegistration } from '@/providers/copilot/registration';
import {
  getCopilotHostResources,
  updateCopilotHostResources,
} from '@/providers/copilot/resources/CopilotHostResources';
import { resolveCopilotSelectedResources } from '@/providers/copilot/resources/CopilotResourceResolver';
import type { CopilotResourceSettings } from '@/providers/copilot/resources/CopilotResourceSettings';
import { updateCopilotProviderSettings } from '@/providers/copilot/settings';
import { createCopilotResourceSettingsRenderer } from '@/providers/copilot/ui/CopilotResourceSettingsSection';

import { createDeferred, FakeCopilotSdkClient, FakeCopilotSDKRuntime } from '../sdk/FakeCopilotSDKRuntime';

const checkAccessibility = configureAxe({ rules: { region: { enabled: false } } });

let workspace = '';
const cleanups: Array<() => Promise<void>> = [];

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof os>(),
  homedir: vi.fn(() => path.join(workspaceRoot(), 'home')),
}));

function readResources(settings: Record<string, unknown>) {
  return getCopilotHostResources(getProviderConfig(settings, 'copilot'), getInstallationKey());
}

function workspaceRoot(): string {
  return workspace;
}

function write(relativePath: string, content: string): string {
  const target = path.join(workspace, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
  return target;
}

async function renderSection(options: {
  beforeSettingsCommit?: () => Promise<void>;
  persistenceError?: Error;
  resources?: Partial<CopilotResourceSettings>;
  settings?: Record<string, unknown>;
  vaultDirectory?: string;
  runtime?: FakeCopilotSDKRuntime;
} = {}) {
  const settings = options.settings ?? { providerConfigs: {} };
  updateCopilotProviderSettings(settings, {
    enabled: true,
    discoveredModels: [{
      rawId: 'gpt-5-mini', displayName: 'GPT-5 mini',
      reasoningEfforts: [], supportsReasoning: false, supportsVision: false,
    }],
    visibleModels: ['gpt-5-mini'],
  });
  if (options.resources) {
    updateCopilotProviderSettings(settings, {
      resourcesByHost: updateCopilotHostResources(getProviderConfig(settings, 'copilot'), getInstallationKey(), options.resources),
    });
  }
  updateCopilotProviderSettings(settings, { environmentHash: computeCopilotEnvironmentHash(settings) });
  const persistedSelections: CopilotResourceSettings[] = [];
  const { host, lifecycle: registry, settings: committed } = await createProviderHostFixture({
    settings, overrides: {
      workingDirectory: options.vaultDirectory ?? path.join(workspace, 'vault'),
      getResolvedProviderCliPath: async () => '/usr/bin/copilot',
    },
    beforePersist: async () => {
      await options.beforeSettingsCommit?.();
      if (options.persistenceError) throw options.persistenceError;
    },
    afterPublish: async value => { persistedSelections.push(readResources(value)); },
  });

  const runtime = options.runtime ?? new FakeCopilotSDKRuntime();
  const services = createCopilotWorkspaceServices(host, { runtime });
  const { commandLoader, mcpReadiness, mcpSignIn } = services;

  const container = document.body.appendChild(document.createElement('div'));
  const { render: renderResources } = createCopilotResourceSettingsRenderer(host, services);
  const dispose = renderResources(container);
  cleanups.push(async () => {
    dispose();
    await services.dispose?.();
  });
  return { commandLoader, container, persistedSelections, settings: committed, dispose, renderResources, mcpReadiness, mcpSignIn, registry };
}

async function settle(): Promise<void> {
  await waitFor(() => {
    for (const input of within(document.body).queryAllByRole('checkbox', { name: 'Remember MCP sign-ins' })) {
      expect((input as HTMLInputElement).disabled).toBe(false);
    }
    for (const button of within(document.body).queryAllByRole('button', { name: /^(Discover|Discovering|Refresh) resources$/ })) {
      expect((button as HTMLButtonElement).disabled).toBe(false);
    }
  });
}

/** Waits for discovery to reach the list. */
async function discovered(container: HTMLElement, name: RegExp): Promise<HTMLInputElement> {
  return waitFor(() => (
    within(container).getByRole('checkbox', { name }) as HTMLInputElement
  ));
}

function resourceCheckboxes(container: HTMLElement): HTMLElement[] {
  return within(container).queryAllByRole('checkbox', { name: /^(MCP server|Skill):/ });
}

beforeAll(() => { registerProviderModules([claudeProviderRegistration, copilotProviderRegistration]); });

beforeEach(() => {
  workspace = path.resolve('.context', `copilot-resource-ui-${randomUUID()}`);
  mkdirSync(path.join(workspace, 'vault', '.git'), { recursive: true });
});

afterEach(async () => {
  await waitFor(() => {
    const pending = within(document.body).queryAllByRole('button', {
      name: 'Discovering resources',
    });
    if (pending.length > 0) {
      throw new Error('Resource discovery is still running.');
    }
  });
  for (const cleanup of cleanups.splice(0)) await cleanup();
  document.body.replaceChildren();
  rmSync(workspace, { force: true, recursive: true });
});

describe('Copilot resource settings', () => {
  it('checks three servers concurrently and starts the next as soon as a probe has been released', async () => {
    const names = ['first', 'second', 'third', 'fourth', 'fifth'];
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: Object.fromEntries(names.map(name => [
        name, { type: 'http', url: `https://${name}.example.test/mcp` },
      ])),
    }));
    const listings = new Map(names.map(name => [name, createDeferred()]));
    const stoppingSecond = createDeferred();
    const releaseSecond = createDeferred();
    const runtime = new FakeCopilotSDKRuntime(() => {
      let serverName = '';
      return new FakeCopilotSdkClient({
        onSessionCreated: session => {
          session.mcpReadinessBehavior = async name => {
            serverName = name;
            await listings.get(name)!.promise;
            return { phase: 'connected', toolCount: 0 };
          };
        },
        stopBehavior: async () => {
          if (serverName === 'second') {
            stoppingSecond.resolve();
            await releaseSecond.promise;
          }
        },
      });
    });
    const { container } = await renderSection({
      runtime, resources: { selectedMcpServers: names.map(name => ({ configPath, name })) },
    });
    const phase = (name: string) => {
      const button = within(container).getByRole('button', { name: `Check ${name} connection` });
      return button.parentElement!.dataset.phase;
    };

    try {
      await waitFor(() => expect(names.map(phase)).toEqual([
        'checking', 'checking', 'checking', 'queued', 'queued',
      ]));
      listings.get('second')!.resolve();
      await stoppingSecond.promise;
      expect(names.map(phase)).toEqual(['checking', 'checking', 'checking', 'queued', 'queued']);

      releaseSecond.resolve();
      await waitFor(() => expect(names.map(phase)).toEqual([
        'checking', 'connected', 'checking', 'checking', 'queued',
      ]));
      listings.get('fourth')!.resolve();
      await waitFor(() => expect(names.map(phase)).toEqual([
        'checking', 'connected', 'checking', 'connected', 'checking',
      ]));
    } finally {
      for (const listing of listings.values()) listing.resolve();
      releaseSecond.resolve();
    }
    await waitFor(() => expect(within(container).getAllByText('Connected (0 tools)')).toHaveLength(5));
  });

  it('keeps completed MCP checks across skill-only changes while explicit Refresh checks again', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: {
        notes: { type: 'http', url: 'https://notes.example.test/mcp' },
        wiki: { type: 'http', url: 'https://wiki.example.test/mcp' },
      },
    }));
    const skillPath = write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const runtime = new FakeCopilotSDKRuntime();
    const { container, settings } = await renderSection({
      runtime,
      resources: { selectedMcpServers: ['notes', 'wiki'].map(name => ({ configPath, name })) },
    });
    await waitFor(() => expect(within(container).getAllByText('Connected (0 tools)')).toHaveLength(2));
    const initialClients = [...runtime.clients];
    const skill = within(container).getByRole('checkbox', { name: /Skill: review/ });
    for (const selected of [true, false]) {
      skill.click();
      await settle();
      await waitFor(() => expect(within(container).getAllByText('Connected (0 tools)')).toHaveLength(2));
      expect(readResources(settings).selectedSkillPaths).toEqual(selected ? [skillPath] : []);
      expect(runtime.clients).toEqual(initialClients);
    }

    within(container).getByRole('button', { name: 'Refresh resources' }).click();
    await settle();
    await waitFor(() => expect(within(container).getAllByText('Connected (0 tools)')).toHaveLength(2));
    expect(runtime.clients.flatMap(client => client.createdSessions.map(session => (
      Object.keys(session.config.resources?.mcpServers ?? {})
    ))).sort()).toEqual([['notes'], ['notes'], ['wiki'], ['wiki']]);
  });

  it('rechecks confirmed authentication even when the chat-runtime refresh fails', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://example.test/mcp' } },
    }));
    let authenticated = false;
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => authenticated
          ? { phase: 'connected', toolCount: 1 } : { phase: 'needs-auth' };
        session.mcpSignInBehavior = async () => { authenticated = true; return {}; };
      },
    }));
    const reference = { configPath, name: 'notes' };
    const { container, mcpSignIn, registry } = await renderSection({
      runtime, resources: { selectedMcpServers: [reference], rememberMcpSignIns: true },
    });
    await waitFor(() => expect(within(container).getByText('Sign-in required')).toBeTruthy());
    registry.registerTransitionHook('copilot', {
      beforeTransition: () => { throw new Error('Existing chat runtime could not be refreshed.'); },
    });
    await mcpSignIn.signIn(reference);

    await waitFor(() => expect(within(container).getByText('Connected (1 tool)')).toBeTruthy());
    expect(mcpSignIn.getState(reference)).toEqual({
      phase: 'connected', warning: expect.stringContaining('Existing chat runtime could not be refreshed.'),
    });
    expect(within(container).queryByRole('button', { name: 'Sign in to notes' })).toBeNull();
  });

  it.each([false, true])('reports failed probe quiescence instead of committing runtime settings (view closed: %s)', async closed => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://example.test/mcp' } },
    }));
    const entered = createDeferred();
    const listing = createDeferred();
    let failStop = true;
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => {
          entered.resolve();
          await listing.promise;
          return { phase: 'needs-auth' };
        };
      },
      stopBehavior: async () => { if (failStop) throw new Error('The MCP probe could not be stopped.'); },
    }));
    const { container, settings, dispose } = await renderSection({
      runtime,
      resources: { selectedMcpServers: [{ configPath, name: 'notes' }], rememberMcpSignIns: true },
    });
    await entered.promise;
    within(container).getByRole('checkbox', { name: 'Remember MCP sign-ins' }).click();
    if (closed) dispose();
    listing.resolve();
    const message = 'Could not save resource settings: The MCP probe could not be stopped.';
    await waitFor(() => {
      const reports = closed
        ? vi.mocked(Notice).mock.calls.map(([text]) => text)
        : [within(container).getByRole('status').textContent];
      expect(reports).toContain(message);
    });
    expect(readResources(settings).rememberMcpSignIns).toBe(true);
    if (closed) return;

    failStop = false;
    within(container).getByRole('checkbox', { name: 'Remember MCP sign-ins' }).click();
    await settle();
    expect(readResources(settings).rememberMcpSignIns).toBe(false);
  });

  it('does not recheck selected servers when an explicit refresh cannot release its probe', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' } },
    }));
    const reference = { configPath, name: 'notes' };
    const entered = createDeferred();
    const listing = createDeferred();
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => {
          entered.resolve();
          await listing.promise;
          return { phase: 'connected', toolCount: 0 };
        };
      },
      stopBehavior: async () => { throw new Error('Probe release failed'); },
    }));
    const { container, mcpReadiness } = await renderSection({ runtime, resources: { selectedMcpServers: [reference] } });
    await entered.promise;
    const ui = within(container);
    ui.getByRole('button', { name: 'Refresh resources' }).click();
    try {
      await waitFor(() => expect(mcpReadiness.getState(reference).phase).toBe('unchecked'));
    } finally { listing.resolve(); }
    await ui.findByText(/Could not save resource settings: Probe release failed/);
    await settle();
    expect(mcpReadiness.getState(reference).phase).toBe('unchecked');
  });

  it('disables sign-in while the remembered-credentials choice is being saved', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://example.test/mcp' } },
    }));
    const commit = createDeferred();
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => ({ phase: 'needs-auth' });
      },
    }));
    const { container } = await renderSection({
      beforeSettingsCommit: () => commit.promise,
      runtime,
      resources: { selectedMcpServers: [{ configPath, name: 'notes' }], rememberMcpSignIns: true },
    });
    await waitFor(() => expect(within(container).getByText('Sign-in required')).toBeTruthy());
    const signIn = within(container).getByRole('button', { name: 'Sign in to notes' }) as HTMLButtonElement;
    expect(signIn.disabled).toBe(false);
    within(container).getByRole('checkbox', { name: 'Remember MCP sign-ins' }).click();
    try {
      expect(signIn.disabled).toBe(true);
    } finally {
      commit.resolve();
      await settle();
    }
  });

  it('checks enabled MCPs after rendering, keeps skills status-free, and does not probe on filters', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: {
        notes: { type: 'http', url: 'https://example.test/mcp' },
        disabled: { command: 'unused' },
      },
    }));
    write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    const listing = createDeferred();
    const entered = createDeferred();
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => {
          entered.resolve();
          await listing.promise;
          return { phase: 'connected', toolCount: 0 };
        };
      },
    }));
    const { container, persistedSelections } = await renderSection({
      runtime, resources: { selectedMcpServers: [{ configPath, name: 'notes' }], rememberMcpSignIns: true },
    });
    await entered.promise;
    const notes = within(container).getByRole('checkbox', { name: /MCP server: notes/ }).closest('.claudian-copilot-resources-row')!;
    expect(within(notes as HTMLElement).getByText('Checking...')).toBeTruthy();
    expect(within(container).getByText('Disabled')).toBeTruthy();
    const skills = within(container).getByRole('checkbox', { name: /Skill: review/ }).closest('.claudian-copilot-resources-row')!;
    expect(within(skills as HTMLElement).queryByRole('button')).toBeNull();
    expect(skills.querySelector('.claudian-copilot-mcp-readiness')).toBeNull();
    listing.resolve();
    await waitFor(() => expect(within(notes as HTMLElement).getByText('Connected (0 tools)')).toBeTruthy());
    expect(within(notes as HTMLElement).queryByRole('button', { name: 'Sign in to notes' })).toBeNull();
    expect(within(notes as HTMLElement).getByRole('button', { name: 'Check notes connection' })).toBeTruthy();
    const input = within(container).getByRole('searchbox') as HTMLInputElement;
    input.value = 'notes';
    input.dispatchEvent(new Event('input'));
    input.value = '';
    input.dispatchEvent(new Event('input'));
    await settle();
    expect(runtime.clients).toHaveLength(1);
    expect(persistedSelections).toEqual([]);
    expect((await checkAccessibility(container)).violations).toEqual([]);
  });

  it('offers sign-in only when appropriate and explicitly rechecks an auth-required server', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://example.test/mcp' } },
    }));
    let ready = false;
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => ready
          ? { phase: 'connected', toolCount: 2 } : { phase: 'needs-auth' };
      },
    }));
    const { container } = await renderSection({
      runtime, resources: { selectedMcpServers: [{ configPath, name: 'notes' }], rememberMcpSignIns: true },
    });
    await waitFor(() => expect(within(container).getByText('Sign-in required')).toBeTruthy());
    expect(within(container).getAllByRole('button', { name: 'Sign in to notes' })).toHaveLength(1);
    ready = true;
    within(container).getByRole('button', { name: 'Check notes connection' }).click();
    await waitFor(() => expect(within(container).getByText('Connected (2 tools)')).toBeTruthy());
  });

  it('shows remembered sign-ins on by default and explains how to reconnect after opting out', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: {
        notes: { type: 'http', url: 'https://notes.example.test/mcp' },
        wiki: { type: 'http', url: 'https://wiki.example.test/mcp' },
      },
    }));
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => ({ phase: 'needs-auth' });
      },
    }));
    const { container } = await renderSection({
      runtime, resources: { selectedMcpServers: ['notes', 'wiki'].map(name => ({ configPath, name })) },
    });
    await waitFor(() => expect(within(container).getAllByText('Sign-in required')).toHaveLength(2));
    const status = within(container).getByRole('status');
    expect(status.textContent).toContain('2 selected MCP servers need sign-in.');
    expect(status.textContent).toContain('Use Sign in beside each server to connect them.');
    const remember = within(container).getByRole('checkbox', { name: 'Remember MCP sign-ins' });
    expect((remember as HTMLInputElement).checked).toBe(true);
    expect(container.textContent).toContain('may store plaintext token files outside the vault');
    const filter = within(container).getByRole('searchbox', { name: 'Filter resources' });
    expect(Boolean(filter.compareDocumentPosition(remember) & Node.DOCUMENT_POSITION_FOLLOWING))
      .toBe(true);
    expect(within(container).getAllByRole('button', { name: /Sign in to/ })
      .every(button => !(button as HTMLButtonElement).disabled)).toBe(true);

    (remember as HTMLElement).click();
    await waitFor(() => {
      expect(status.textContent).toContain('Turn on Remember MCP sign-ins above, then use Sign in beside each server.');
      expect(within(container).getAllByRole('button', { name: /Sign in to/ })
        .every(button => (button as HTMLButtonElement).disabled)).toBe(true);
    });
    expect((await checkAccessibility(container)).violations).toEqual([]);
  });

  it('directs a local server requiring authentication to its configuration, not browser sign-in', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { local: { command: '/usr/bin/local-mcp' } },
    }));
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => ({ phase: 'needs-auth' });
      },
    }));
    const { container } = await renderSection({
      runtime, resources: { selectedMcpServers: [{ configPath, name: 'local' }] },
    });

    await waitFor(() => {
      expect(within(container).getByText('Authentication required; check server configuration.')).toBeTruthy();
    });
    expect(within(container).getByRole('status').textContent)
      .toContain('1 local MCP server needs authentication in its source configuration.');
    expect(within(container).queryByRole('button', { name: 'Sign in to local' })).toBeNull();
  });

  it('does not label a missing inventory source as a local server when its saved connection needs auth', async () => {
    const configPath = write('custom/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://example.test/mcp' } },
    }));
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => ({ phase: 'needs-auth' });
      },
    }));
    const { container } = await renderSection({
      runtime, resources: { selectedMcpServers: [{ configPath, name: 'notes' }] },
    });
    await waitFor(() => expect(within(container).getByText(
      'Authentication required; check server configuration.',
    )).toBeTruthy());

    expect(container.textContent).toContain('not found on this computer');
    expect(within(container).getByRole('status').textContent).not.toContain('local MCP server');
  });

  it('rechecks after completed OAuth, not after handing off the URL, and waits for tool listing', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://example.test/mcp' } },
    }));
    const reference = { configPath, name: 'notes' };
    const listing = createDeferred();
    const entered = createDeferred();
    let authenticated = false;
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpSignInBehavior = async () => ({ authorizationUrl: 'https://example.test/authorize' });
        session.mcpReadinessBehavior = async () => {
          if (!authenticated) return { phase: 'needs-auth' };
          entered.resolve();
          await listing.promise;
          return { phase: 'connected', toolCount: 1 };
        };
      },
    }));
    const { container, mcpSignIn } = await renderSection({
      runtime, resources: { selectedMcpServers: [reference], rememberMcpSignIns: true },
    });
    await waitFor(() => expect(within(container).getByText('Sign-in required')).toBeTruthy());
    const signingIn = mcpSignIn.signIn(reference);
    await waitFor(() => expect(mcpSignIn.getState(reference).phase).toBe('waiting'));
    expect(container.textContent).not.toContain('Connected');
    authenticated = true;
    runtime.clients.at(-1)!.lastSession!.emit({
      id: 'connected', parentId: null, timestamp: new Date().toISOString(),
      type: 'session.mcp_server_status_changed', ephemeral: true,
      data: { serverName: 'notes', status: 'connected' },
    });
    await signingIn;
    await entered.promise;
    expect(within(container).getByText('Checking...')).toBeTruthy();
    expect(container.textContent).not.toContain('Connected');
    listing.resolve();
    await waitFor(() => expect(within(container).getByText('Connected (1 tool)')).toBeTruthy());
  });

  it('keeps checks alive after closing settings and reuses their results when reopened', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' } },
    }));
    const entered = createDeferred();
    const listing = createDeferred();
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => {
          entered.resolve();
          await listing.promise;
          return { phase: 'connected', toolCount: 1 };
        };
      },
    }));
    const reference = { configPath, name: 'notes' };
    const { container, renderResources, dispose, mcpReadiness } = await renderSection({
      runtime, resources: { selectedMcpServers: [reference] },
    });

    await entered.promise;
    const checking = mcpReadiness.ensureChecked();
    dispose();
    const text = container.textContent;
    listing.resolve();
    await checking;
    expect(container.textContent).toBe(text);
    expect(container.textContent).not.toContain('Connected');
    expect(mcpReadiness.getState(reference)).toEqual({ phase: 'connected', toolCount: 1 });

    const clients = [...runtime.clients];
    const reopened = document.body.appendChild(document.createElement('div'));
    const closeReopened = renderResources(reopened);
    try {
      await settle();
      expect(within(reopened).getByText('Connected (1 tool)')).toBeTruthy();
      expect(runtime.clients).toEqual(clients);
    } finally {
      closeReopened();
    }
  });

  it('rechecks completed MCP sign-in even after the settings view has closed', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://notes.example.test/mcp' } },
    }));
    const reference = { configPath, name: 'notes' };
    let authenticated = false;
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpSignInBehavior = async () => { authenticated = true; return {}; };
        session.mcpReadinessBehavior = async () => authenticated
          ? { phase: 'connected', toolCount: 2 } : { phase: 'needs-auth' };
      },
    }));
    const { container, dispose, mcpReadiness, mcpSignIn } = await renderSection({
      runtime, resources: { selectedMcpServers: [reference] },
    });

    await waitFor(() => expect(mcpReadiness.getState(reference)).toEqual({ phase: 'needs-auth' }));
    dispose();
    const text = container.textContent;
    await mcpSignIn.signIn(reference);

    await waitFor(() => expect(mcpReadiness.getState(reference)).toEqual({ phase: 'connected', toolCount: 2 }));
    expect(container.textContent).toBe(text);
  });

  it('closes browser handoff for the selected server when its settings view is disposed', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://notes.example.test/mcp' } },
    }));
    const reference = { configPath, name: 'notes' };
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => {
        session.mcpReadinessBehavior = async () => ({ phase: 'needs-auth' });
        session.mcpSignInBehavior = async () => ({ authorizationUrl: 'https://example.test/authorize' });
      },
    }));
    const { container, dispose, mcpSignIn, mcpReadiness } = await renderSection({
      runtime, resources: { selectedMcpServers: [reference] },
    });
    await within(container).findByText('Sign-in required');
    within(container).getByRole('button', { name: 'Sign in to notes' }).click();
    const page = within(document.body);
    const dialog = page.getByRole('dialog', { name: 'Sign in to notes' });
    await within(dialog).findByRole('link', { name: 'Continue on example.test' });
    dispose();
    expect(page.queryByRole('dialog', { name: 'Sign in to notes' })).toBeNull();
    await waitFor(() => expect(mcpSignIn.getState(reference).phase).toBe('idle'));
    expect(mcpReadiness.getState(reference).phase).toBe('needs-auth');
  });

  it('automatically verifies selected resources without false missing labels or settings writes', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' } },
    }));
    const skillPath = write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { commandLoader, container, persistedSelections, settings } = await renderSection({
      resources: {
        selectedMcpServers: [{ configPath, name: 'notes' }],
        selectedSkillPaths: [skillPath],
      },
    });
    const fingerprint = commandLoader.getCacheFingerprint(settings);

    expect(container.textContent).not.toContain('not found on this computer');
    expect(within(container).getByRole('checkbox', { name: /MCP server: notes.*not checked yet/ }))
      .toBeTruthy();
    expect(within(container).getByRole('checkbox', { name: /Skill: review.*not checked yet/ }))
      .toBeTruthy();
    expect((within(container).getByRole('button', {
      name: 'Discovering resources',
    }) as HTMLButtonElement).disabled).toBe(true);

    await waitFor(() => {
      expect(within(container).getByRole('button', { name: 'Refresh resources' })).toBeTruthy();
    });

    expect(container.textContent).not.toContain('not checked yet');
    expect(container.textContent).not.toContain('not found on this computer');
    expect(resourceCheckboxes(container).every(element => (element as HTMLInputElement).checked))
      .toBe(true);
    expect(persistedSelections).toEqual([]);
    expect(commandLoader.getCacheFingerprint(settings)).toBe(fingerprint);
  });

  it.each([false, true])('does not change an unverified saved skill before discovering its repository scope (alias: %s)', async (linked) => {
    const skillPath = write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    const vault = path.join(workspace, linked ? 'linked-vault' : 'vault');
    if (linked) symlinkSync(path.join(workspace, 'vault'), vault, 'junction');
    const { container, persistedSelections, settings } = await renderSection({
      resources: { selectedSkillPaths: [path.join(vault, '.github', 'skills', 'review', 'SKILL.md')] },
      vaultDirectory: vault,
    });
    const pending = within(container).getByRole('checkbox', {
      name: /Skill: review.*not checked yet/,
    }) as HTMLInputElement;
    pending.click();

    expect(pending.checked).toBe(true);
    expect(persistedSelections).toEqual([]);
    expect(container.textContent).not.toContain('not found on this computer');
    const verified = await discovered(container, /Skill: review.*repository skill/);
    expect(verified).toBe(pending);
    expect(verified.disabled).toBe(false);
    verified.focus();
    verified.click();
    await settle();

    expect(document.activeElement).toBe(verified);
    expect(verified.checked).toBe(false);
    expect(readResources(settings)).toMatchObject({
      selectedSkillPaths: [], disabledRepositorySkillPaths: [skillPath],
    });
    expect(await resolveCopilotSelectedResources(
      readResources(settings), path.join(workspace, 'vault'),
    )).toEqual({ problems: [], resources: null });
  });

  it('cannot bulk-disable unverified skills after discovery fails', async () => {
    const skillPath = write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    vi.mocked(os.homedir).mockImplementationOnce(() => {
      throw new Error('Home directory unavailable.');
    });
    const { container, settings, persistedSelections } = await renderSection({
      resources: { selectedSkillPaths: [skillPath] },
    });
    const disable = within(container).getByRole('button', { name: 'Disable all resources' }) as HTMLButtonElement;
    const checkbox = within(container).getByRole('checkbox', { name: /Skill: review.*not checked yet/ }) as HTMLInputElement;
    disable.click();
    checkbox.click();

    expect(disable.disabled).toBe(true);
    expect(checkbox.disabled).toBe(true);
    expect(checkbox.checked).toBe(true);
    expect(readResources(settings).selectedSkillPaths).toEqual([skillPath]);
    expect(persistedSelections).toEqual([]);
    expect(within(container).getByRole('status').textContent).toContain('Discovery failed');
  });

  it('clears alias opt-outs when automatic skills are enabled in bulk', async () => {
    const skillPath = write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    const alias = path.join(workspace, 'linked-vault');
    symlinkSync(path.join(workspace, 'vault'), alias, 'junction');
    const saved = path.join(alias, '.github', 'skills', 'review', 'SKILL.md');
    const { container, settings } = await renderSection({
      resources: { selectedSkillPaths: [saved], disabledRepositorySkillPaths: [saved] },
    });
    const checkbox = await discovered(container, /Skill: review.*repository skill/);
    expect(resourceCheckboxes(container)).toEqual([checkbox]);
    expect(checkbox.checked).toBe(false);
    within(container).getByRole('button', { name: 'Enable all resources' }).click();
    await settle();

    expect(checkbox.checked).toBe(true);
    expect(readResources(settings).selectedSkillPaths).toEqual([]);
    expect(readResources(settings)).not.toHaveProperty('disabledRepositorySkillPaths');
    expect((await resolveCopilotSelectedResources(readResources(settings), alias)).resources?.skillPaths)
      .toEqual([skillPath]);
  });

  it('keeps selections unverified after failed automatic discovery and can retry', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' } },
    }));
    vi.mocked(os.homedir).mockImplementationOnce(() => {
      throw new Error('Home directory unavailable.');
    });
    const { container, persistedSelections, settings } = await renderSection({
      resources: { selectedMcpServers: [{ configPath, name: 'notes' }] },
    });

    expect(within(container).getByRole('status').textContent)
      .toContain('Discovery failed: Home directory unavailable.');
    expect(container.textContent).not.toContain('not found on this computer');
    expect((within(container).getByRole('checkbox', {
      name: /MCP server: notes.*not checked yet/,
    }) as HTMLInputElement).checked).toBe(true);
    expect(readResources(settings).selectedMcpServers).toEqual([{ configPath, name: 'notes' }]);
    expect(persistedSelections).toEqual([]);

    within(container).getByRole('button', { name: 'Discover resources' }).click();
    await discovered(container, /MCP server: notes personal stdio/);

    expect(within(container).getByRole('status').textContent).not.toContain('Discovery failed');
    expect(persistedSelections).toEqual([]);
  });

  it('selects a discovered server as a reference, without its definition', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: '/usr/bin/notes-mcp', env: { TOKEN: 'private' } } },
    }));
    const { commandLoader, container, settings } = await renderSection();
    const fingerprint = commandLoader.getCacheFingerprint(settings);

    const toggle = await discovered(container, /MCP server: notes/);
    toggle.click();
    await settle();

    expect(readResources(settings).selectedMcpServers).toEqual([{
      configPath: path.join(workspace, 'home', '.copilot', 'mcp-config.json'),
      name: 'notes',
    }]);
    expect(JSON.stringify(settings)).not.toContain('private');
    expect(commandLoader.getCacheFingerprint(settings)).not.toBe(fingerprint);
  });

  it('enables repository skills by default but not personal skills or MCP servers', async () => {
    write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    write('vault/notes/.agents/skills/organize/SKILL.md', '---\nname: organize\n---\n');
    write('home/.copilot/skills/personal/SKILL.md', '---\nname: personal\n---\n');
    write('vault/notes/.mcp.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' } },
    }));
    const { container, persistedSelections, settings } = await renderSection({
      vaultDirectory: path.join(workspace, 'vault', 'notes'),
    });

    expect((await discovered(container, /Skill: review/)).checked).toBe(true);
    expect((await discovered(container, /Skill: organize/)).checked).toBe(true);
    expect((await discovered(container, /Skill: personal/)).checked).toBe(false);
    expect((await discovered(container, /MCP server: notes/)).checked).toBe(false);
    expect(within(container).getByRole('checkbox', {
      name: /Skill: review.*repository skill.*enabled by default/,
    })).toBeTruthy();
    expect(readResources(settings)).toMatchObject({
      selectedMcpServers: [],
      selectedSkillPaths: [],
    });
    expect(persistedSelections).toEqual([]);
  });

  it.each([false, true])('persists repository opt-outs and re-enables without explicit selection (selected: %s)', async (selected) => {
    const skillPath = write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container, settings } = await renderSection({
      resources: { selectedSkillPaths: selected ? [skillPath] : [] },
    });
    const checkbox = await discovered(container, /Skill: review.*repository skill/);
    expect(checkbox.checked).toBe(true);

    checkbox.click();
    await settle();

    expect(checkbox.checked).toBe(false);
    expect(readResources(settings)).toMatchObject({
      selectedSkillPaths: [],
      disabledRepositorySkillPaths: [skillPath],
    });
    const reopened = await renderSection({ settings: JSON.parse(JSON.stringify(settings)) });
    const reopenedCheckbox = await discovered(reopened.container, /Skill: review.*repository skill/);
    expect(reopenedCheckbox.checked).toBe(false);

    reopenedCheckbox.click();
    await settle();

    expect(reopenedCheckbox.checked).toBe(true);
    expect(readResources(reopened.settings).selectedSkillPaths).toEqual([]);
    expect(readResources(reopened.settings)).not.toHaveProperty('disabledRepositorySkillPaths');
  });

  it('honors a saved repository opt-out over an explicit selection without rewriting settings', async () => {
    const skillPath = write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container, persistedSelections, settings } = await renderSection({
      resources: {
        disabledRepositorySkillPaths: [skillPath],
        selectedSkillPaths: [skillPath],
      },
    });

    expect((await discovered(container, /Skill: review.*repository skill/)).checked).toBe(false);
    expect(readResources(settings)).toMatchObject({
      disabledRepositorySkillPaths: [skillPath],
      selectedSkillPaths: [skillPath],
    });
    expect(persistedSelections).toEqual([]);
  });

  it('refreshes native command metadata without changing the selected skill', async () => {
    const skillPath = write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { commandLoader, container, settings } = await renderSection();
    (await discovered(container, /Skill: review/)).click();
    await settle();
    const fingerprint = commandLoader.getCacheFingerprint(settings);

    writeFileSync(skillPath, '---\nname: review\ndescription: Updated skill\n---\n');
    within(container).getByRole('button', { name: 'Refresh resources' }).click();
    await discovered(container, /Updated skill/);
    await settle();

    expect(commandLoader.getCacheFingerprint(settings)).not.toBe(fingerprint);
    expect(readResources(settings).selectedSkillPaths).toEqual([skillPath]);
  });

  it('keeps both choices when resources are toggled before the list rerenders', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: {
        notes: { command: 'notes-mcp' },
        wiki: { command: 'wiki-mcp' },
      },
    }));
    const { container, settings } = await renderSection();
    const notes = await discovered(container, /MCP server: notes/);
    const wiki = await discovered(container, /MCP server: wiki/);

    notes.click();
    wiki.click();
    await settle();

    expect(readResources(settings).selectedMcpServers.map(ref => ref.name))
      .toEqual(['notes', 'wiki']);
  });

  it('keeps the focused resource row and scroll position while saving a selection', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' }, wiki: { command: 'wiki-mcp' } },
    }));
    const { container } = await renderSection();
    const checkbox = await discovered(container, /MCP server: wiki/);
    const list = checkbox.closest('.claudian-copilot-resources-list') as HTMLElement;
    list.scrollTop = 240;
    checkbox.focus();
    checkbox.click();
    await settle();

    expect(within(container).getByRole('checkbox', { name: /MCP server: wiki/ })).toBe(checkbox);
    expect(document.activeElement).toBe(checkbox);
    expect(list.scrollTop).toBe(240);
    expect(checkbox.checked).toBe(true);
  });

  it.each([
    ['All', '', 'all resources'],
    ['MCP servers', '', 'all MCP servers'],
    ['Skills', '', 'all skills'],
    ['All', 'review', 'search results'],
    ['MCP servers', 'review', 'search results'],
    ['Skills', 'review', 'search results'],
  ])('names bulk actions for %s with search "%s"', async (kind, search, scope) => {
    write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container, persistedSelections } = await renderSection();
    await discovered(container, /Skill: review/);
    within(within(container).getByRole('group', { name: 'Filter resource type' }))
      .getByRole('button', { name: kind }).click();
    const input = within(container).getByRole('searchbox', { name: 'Filter resources' }) as HTMLInputElement;
    input.value = search;
    input.dispatchEvent(new Event('input'));

    expect(within(container).getByRole('button', { name: `Enable ${scope}` })).toBeTruthy();
    expect(within(container).getByRole('button', { name: `Disable ${scope}` })).toBeTruthy();
    expect(persistedSelections).toEqual([]);
  });

  it('enables all discovered resources in one settings snapshot without copying definitions', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: {
        notes: { command: 'notes-mcp', env: { TOKEN: 'synthetic-private-value' } },
        wiki: { command: 'wiki-mcp' },
      },
    }));
    const skillPath = write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container, persistedSelections, settings } = await renderSection();
    await discovered(container, /Skill: review/);

    within(container).getByRole('button', { name: 'Enable all resources' }).click();
    await settle();

    expect(readResources(settings)).toMatchObject({
      selectedMcpServers: [{ configPath, name: 'notes' }, { configPath, name: 'wiki' }],
      selectedSkillPaths: [skillPath],
    });
    expect(persistedSelections).toEqual([expect.objectContaining({
      selectedMcpServers: [{ configPath, name: 'notes' }, { configPath, name: 'wiki' }],
      selectedSkillPaths: [skillPath],
    })]);
    expect(JSON.stringify(settings)).not.toContain('synthetic-private-value');
    expect(resourceCheckboxes(container).every(
      element => (element as HTMLInputElement).checked,
    )).toBe(true);
  });

  it('enables matching resources without changing selections outside the filter', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' }, wiki: { command: 'wiki-mcp' } },
    }));
    const { container, settings } = await renderSection();
    (await discovered(container, /MCP server: notes/)).click();
    await settle();
    const filter = within(container).getByRole('searchbox', { name: 'Filter resources' }) as HTMLInputElement;
    filter.value = 'wiki';
    filter.dispatchEvent(new Event('input'));
    within(container).getByRole('button', { name: 'Enable search results' }).click();
    await settle();

    expect(readResources(settings).selectedMcpServers.map(ref => ref.name))
      .toEqual(['notes', 'wiki']);
  });

  it('disables matching resources and preserves the other selections', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' }, wiki: { command: 'wiki-mcp' } },
    }));
    const { container, settings } = await renderSection();
    await discovered(container, /MCP server: wiki/);
    within(container).getByRole('button', { name: 'Enable all resources' }).click();
    await settle();
    const filter = within(container).getByRole('searchbox', { name: 'Filter resources' }) as HTMLInputElement;
    filter.value = 'wiki';
    filter.dispatchEvent(new Event('input'));
    within(container).getByRole('button', { name: 'Disable search results' }).click();
    await settle();

    expect(readResources(settings).selectedMcpServers.map(ref => ref.name)).toEqual(['notes']);
  });

  it('intersects kind and text filters while bulk actions preserve hidden choices', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' }, wiki: { command: 'wiki-mcp' } },
    }));
    const reviewPath = write('home/.copilot/skills/review/SKILL.md',
      '---\nname: review\ndescription: Review notes\n---\n');
    const draftPath = write('home/.copilot/skills/draft/SKILL.md', '---\nname: draft\n---\n');
    const { container, settings } = await renderSection({
      resources: {
        selectedMcpServers: [{ configPath, name: 'wiki' }],
        selectedSkillPaths: [draftPath],
      },
    });
    await discovered(container, /Skill: review/);
    const kinds = within(within(container).getByRole('group', { name: 'Filter resource type' }));
    const mcpFilter = kinds.getByRole('button', { name: 'MCP servers' });
    const skillFilter = kinds.getByRole('button', { name: 'Skills' });
    mcpFilter.click();

    expect(resourceCheckboxes(container)).toHaveLength(2);
    expect(within(container).getByRole('button', { name: 'Enable all MCP servers' })).toBeTruthy();
    const filter = within(container).getByRole('searchbox', { name: 'Filter resources' }) as HTMLInputElement;
    filter.value = 'notes';
    filter.dispatchEvent(new Event('input'));
    expect(resourceCheckboxes(container)).toEqual([
      within(container).getByRole('checkbox', { name: /MCP server: notes/ }),
    ]);

    within(container).getByRole('button', { name: 'Enable search results' }).click();
    await settle();
    expect(readResources(settings)).toMatchObject({
      selectedMcpServers: [{ configPath, name: 'wiki' }, { configPath, name: 'notes' }],
      selectedSkillPaths: [draftPath],
    });

    skillFilter.click();
    expect(resourceCheckboxes(container)).toEqual([
      within(container).getByRole('checkbox', { name: /Skill: review/ }),
    ]);
    within(container).getByRole('button', { name: 'Enable search results' }).click();
    await settle();
    expect(readResources(settings)).toMatchObject({
      selectedMcpServers: [{ configPath, name: 'wiki' }, { configPath, name: 'notes' }],
      selectedSkillPaths: [draftPath, reviewPath],
    });
    within(container).getByRole('button', { name: 'Disable search results' }).click();
    await settle();
    mcpFilter.click();
    within(container).getByRole('button', { name: 'Disable search results' }).click();
    await settle();

    expect(readResources(settings)).toMatchObject({
      selectedMcpServers: [{ configPath, name: 'wiki' }],
      selectedSkillPaths: [draftPath],
    });
  });

  it('bulk-updates visible repository opt-outs without changing hidden defaults or opt-outs', async () => {
    const repositoryPath = write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    const disabledPath = write('vault/.github/skills/draft/SKILL.md', '---\nname: draft\n---\n');
    write('vault/.github/skills/organize/SKILL.md', '---\nname: organize\n---\n');
    const personalPath = write('home/.copilot/skills/review-personal/SKILL.md',
      '---\nname: review-personal\n---\n');
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { review: { command: 'review-mcp' } },
    }));
    const { container, settings } = await renderSection({
      resources: {
        disabledRepositorySkillPaths: [disabledPath],
        selectedMcpServers: [{ configPath, name: 'review' }],
        selectedSkillPaths: [repositoryPath, personalPath],
      },
    });
    await discovered(container, /Skill: review repository skill/);
    const kinds = within(within(container).getByRole('group', { name: 'Filter resource type' }));
    kinds.getByRole('button', { name: 'Skills' }).click();
    const filter = within(container).getByRole('searchbox', { name: 'Filter resources' }) as HTMLInputElement;
    filter.value = 'review';
    filter.dispatchEvent(new Event('input'));
    expect(resourceCheckboxes(container)).toHaveLength(2);

    within(container).getByRole('button', { name: 'Disable search results' }).click();
    await settle();

    expect(readResources(settings)).toMatchObject({
      disabledRepositorySkillPaths: [disabledPath, repositoryPath],
      selectedMcpServers: [{ configPath, name: 'review' }],
      selectedSkillPaths: [],
    });
    expect(resourceCheckboxes(container).every(element => !(element as HTMLInputElement).checked))
      .toBe(true);

    within(container).getByRole('button', { name: 'Enable search results' }).click();
    await settle();

    expect(readResources(settings)).toMatchObject({
      disabledRepositorySkillPaths: [disabledPath],
      selectedMcpServers: [{ configPath, name: 'review' }],
      selectedSkillPaths: [personalPath],
    });
    expect(resourceCheckboxes(container).every(element => (element as HTMLInputElement).checked))
      .toBe(true);
    filter.value = '';
    filter.dispatchEvent(new Event('input'));
    expect((within(container).getByRole('checkbox', { name: /Skill: draft/ }) as HTMLInputElement).checked)
      .toBe(false);
    expect((within(container).getByRole('checkbox', { name: /Skill: organize/ }) as HTMLInputElement).checked)
      .toBe(true);
  });

  it('does not choose between conflicting sources when enabling all', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'personal-notes' } },
    }));
    write('vault/.mcp.json', JSON.stringify({
      mcpServers: { notes: { command: 'vault-notes' }, wiki: { command: 'wiki-mcp' } },
    }));
    const { container, settings } = await renderSection();
    await discovered(container, /MCP server: wiki/);
    within(container).getByRole('button', { name: 'Enable all resources' }).click();
    await settle();

    expect(readResources(settings).selectedMcpServers.map(ref => ref.name)).toEqual(['wiki']);
    expect(within(container).getByRole('status').textContent).toContain('conflicting sources');
  });

  it('does not bulk-enable a competing skill source hidden by the filters', async () => {
    write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container, settings } = await renderSection();
    const repositorySkill = await discovered(container, /Skill: review.*repository skill/);
    expect(repositorySkill.checked).toBe(true);
    within(within(container).getByRole('group', { name: 'Filter resource type' }))
      .getByRole('button', { name: 'Skills' }).click();
    const filter = within(container).getByRole('searchbox', { name: 'Filter resources' }) as HTMLInputElement;
    filter.value = 'personal';
    filter.dispatchEvent(new Event('input'));
    const personalSkill = within(container).getByRole('checkbox', {
      name: /Skill: review.*personal skill/,
    }) as HTMLInputElement;
    expect(resourceCheckboxes(container)).toEqual([personalSkill]);

    within(container).getByRole('button', { name: 'Enable search results' }).click();
    await settle();

    expect(personalSkill.checked).toBe(false);
    expect(readResources(settings).selectedSkillPaths).toEqual([]);
    expect(within(container).getByRole('status').textContent).toContain('conflicting sources');
  });

  it('does not enable a conflicting source when an existing selection is temporarily missing', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'personal-notes' } },
    }));
    const { container, settings } = await renderSection();
    (await discovered(container, /MCP server: notes/)).click();
    await settle();
    rmSync(configPath);
    write('vault/.mcp.json', JSON.stringify({
      mcpServers: { notes: { command: 'vault-notes' } },
    }));
    within(container).getByRole('button', { name: 'Refresh resources' }).click();
    await waitFor(() => {
      expect(container.textContent).toContain('not found on this computer');
    });
    await settle();

    within(container).getByRole('button', { name: 'Enable all resources' }).click();
    await settle();

    expect(readResources(settings).selectedMcpServers).toEqual([{ configPath, name: 'notes' }]);
    expect(within(container).getByRole('status').textContent).toContain('conflicting sources');
  });

  it('reports a failed save and restores the actual selection', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' } },
    }));
    const { container, settings } = await renderSection({
      persistenceError: new Error('Settings storage unavailable.'),
    });
    (await discovered(container, /MCP server: notes/)).click();
    await settle();

    expect(within(container).getByRole('status').textContent)
      .toContain('Settings storage unavailable.');
    expect(readResources(settings).selectedMcpServers).toEqual([]);
    expect((within(container).getByRole('checkbox', {
      name: /MCP server: notes/,
    }) as HTMLInputElement).checked).toBe(false);
  });

  it('restores the automatic repository selection when saving an opt-out fails', async () => {
    write('vault/.github/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container, settings } = await renderSection({
      persistenceError: new Error('Settings storage unavailable.'),
    });
    const checkbox = await discovered(container, /Skill: review.*repository skill/);
    checkbox.click();
    await settle();

    expect(checkbox.checked).toBe(true);
    expect(readResources(settings).selectedSkillPaths).toEqual([]);
    expect(readResources(settings)).not.toHaveProperty('disabledRepositorySkillPaths');
    expect(within(container).getByRole('status').textContent).toContain('Settings storage unavailable.');
  });

  it('batches edits to both discovery sources without interrupting execution or changing selected resources', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({ mcpServers: { notes: { command: 'notes-mcp' } } }));
    const reference = { configPath, name: 'notes' };
    const { container, settings, persistedSelections, registry } = await renderSection({
      resources: { selectedMcpServers: [reference] },
    });
    await within(container).findByText('Connected (0 tools)');
    const ui = within(container);
    const config = ui.getByRole('textbox', { name: 'Additional MCP configuration files' });
    const skills = ui.getByRole('textbox', { name: 'Additional skill folders' });
    const generation = registry.getProviderGeneration('copilot');
    vi.useFakeTimers();
    try {
      fireEvent.input(config, { target: { value: '/incomplete' } });
      fireEvent.input(config, { target: { value: '/work/mcp.json' } });
      fireEvent.input(skills, { target: { value: '/work/skills' } });
      await vi.advanceTimersByTimeAsync(499);
      expect(registry.getProviderGeneration('copilot')).toBe(generation);
      expect(persistedSelections).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
    } finally { vi.useRealTimers(); }
    await waitFor(() => expect(persistedSelections).toHaveLength(1));
    expect(readResources(settings)).toMatchObject({
      additionalMcpConfigPaths: ['/work/mcp.json'], additionalSkillRoots: ['/work/skills'], selectedMcpServers: [reference],
    });
    expect(registry.getProviderGeneration('copilot')).toBe(generation);
  });

  it('filters the list without changing what is selected', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: '/usr/bin/notes-mcp' } },
    }));
    write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container } = await renderSection();

    await discovered(container, /Skill: review/);
    expect(resourceCheckboxes(container)).toHaveLength(2);

    const filter = within(container)
      .getByRole('searchbox', { name: 'Filter resources' }) as HTMLInputElement;
    filter.value = 'review';
    filter.dispatchEvent(new Event('input'));

    const remaining = resourceCheckboxes(container);
    expect(remaining).toHaveLength(1);
    expect(within(container).getByRole('checkbox', { name: /Skill: review/ })).toBeTruthy();
  });

  /**
   * A selection is the user's answer. Discovery that no longer finds it says the file
   * moved, which is something to fix rather than a reason to switch a server off.
   */
  it('keeps a selection discovery no longer finds, and says so', async () => {
    const configPath = write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: '/usr/bin/notes-mcp' } },
    }));
    const { container, settings } = await renderSection();

    (await discovered(container, /MCP server: notes/)).click();
    await settle();
    rmSync(configPath);
    within(container).getByRole('button', { name: 'Refresh resources' }).click();
    await waitFor(() => {
      expect(container.textContent).toContain('not found on this computer');
    });

    expect(readResources(settings).selectedMcpServers).toHaveLength(1);
    const row = within(container).getByRole('checkbox', { name: /MCP server: notes/ });
    expect((row as HTMLInputElement).checked).toBe(true);
    expect(container.textContent).toContain('not found on this computer');
  });

  it('reports a malformed source without dropping the rest', async () => {
    write('home/.copilot/mcp-config.json', '{ not json');
    write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container } = await renderSection();

    await discovered(container, /Skill: review/);

    expect(container.textContent).toContain('mcp-config.json');
  });

  it('renders sign-in controls only for remote MCP servers, never for skills or local servers', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: {
        local: { command: 'local-mcp' },
        remote: { type: 'http', url: 'https://example.test/mcp' },
      },
    }));
    write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container } = await renderSection();
    const skill = await discovered(container, /Skill: review/);
    const local = within(container).getByRole('checkbox', { name: /MCP server: local/ });

    for (const checkbox of [skill, local]) {
      const row = checkbox.closest('.claudian-copilot-resources-row')!;
      expect(within(row as HTMLElement).queryAllByRole('button', { name: /Sign in/, hidden: true })).toEqual([]);
    }
    expect(within(container).getByRole('button', { name: 'Sign in to remote' })).toBeTruthy();
  });

  it('does not replace unchanged resource text when one skill is toggled', async () => {
    const skillPath = write('home/.copilot/skills/review/SKILL.md', '---\nname: review\ndescription: Review notes\n---\n');
    write('home/.copilot/skills/another/SKILL.md', '---\nname: another\ndescription: Another skill\n---\n');
    const { container, settings } = await renderSection();
    const skill = await discovered(container, /Skill: review/);
    const textElements = Array.from(container.querySelectorAll(
      '.claudian-copilot-resources-row-name, .claudian-copilot-resources-row-detail',
    ));
    const originalTextNodes = textElements.map(element => element.firstChild);

    skill.click();
    await settle();

    expect(readResources(settings).selectedSkillPaths).toEqual([skillPath]);
    for (const [index, element] of textElements.entries()) {
      expect(element.firstChild).toBe(originalTextNodes[index]);
    }
  });

  it('offers sign-in only for a selected remote server while remembered credentials are enabled', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { type: 'http', url: 'https://example.test/mcp' } },
    }));
    const runtime = new FakeCopilotSDKRuntime(() => new FakeCopilotSdkClient({
      onSessionCreated: session => { session.mcpReadinessBehavior = async () => ({ phase: 'needs-auth' }); },
    }));
    const { container, settings } = await renderSection({ runtime });
    const selected = await discovered(container, /MCP server: notes/);
    const signIn = within(container).getByRole('button', { name: 'Sign in to notes' }) as HTMLButtonElement;
    expect(signIn.type).toBe('button');
    expect(signIn.closest('label')).toBeNull();
    expect(signIn.parentElement).toBe(selected.closest('.claudian-copilot-resources-row'));
    expect(signIn.disabled).toBe(true);
    selected.click();
    await settle();
    expect(signIn.disabled).toBe(false);
    const remember = within(container).getByRole('checkbox', { name: 'Remember MCP sign-ins' });
    expect((remember as HTMLInputElement).checked).toBe(true);

    (remember as HTMLElement).click();
    await settle();

    expect(readResources(settings).rememberMcpSignIns).toBe(false);
    await waitFor(() => {
      expect((within(container).getByRole('button', { name: 'Sign in to notes' }) as HTMLButtonElement).disabled)
        .toBe(true);
    });
    (remember as HTMLElement).click();
    await settle();
    expect(readResources(settings).rememberMcpSignIns).toBe(true);
    await waitFor(() => {
      expect((within(container).getByRole('button', { name: 'Sign in to notes' }) as HTMLButtonElement).disabled).toBe(false);
    });
  });

  it('offers accessible native pressed kind filters and restores the unfiltered actions', async () => {
    write('home/.copilot/mcp-config.json', JSON.stringify({
      mcpServers: { notes: { command: 'notes-mcp' } },
    }));
    write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container } = await renderSection();
    await discovered(container, /Skill: review/);
    const group = within(container).getByRole('group', { name: 'Filter resource type' });
    const all = within(group).getByRole('button', { name: 'All' }) as HTMLButtonElement;
    const servers = within(group).getByRole('button', { name: 'MCP servers' }) as HTMLButtonElement;
    const skills = within(group).getByRole('button', { name: 'Skills' }) as HTMLButtonElement;
    expect([all.type, servers.type, skills.type]).toEqual(['button', 'button', 'button']);
    expect([all, servers, skills].map(button => button.getAttribute('aria-pressed')))
      .toEqual(['true', 'false', 'false']);

    skills.focus();
    skills.click();
    expect(document.activeElement).toBe(skills);
    expect([all, servers, skills].map(button => button.getAttribute('aria-pressed')))
      .toEqual(['false', 'false', 'true']);
    expect(resourceCheckboxes(container)).toEqual([
      within(container).getByRole('checkbox', { name: /Skill: review/ }),
    ]);
    expect(within(container).getByRole('button', { name: 'Disable all skills' })).toBeTruthy();
    expect(await checkAccessibility(group)).toHaveNoViolations();

    all.click();
    expect([all, servers, skills].map(button => button.getAttribute('aria-pressed')))
      .toEqual(['true', 'false', 'false']);
    expect(resourceCheckboxes(container)).toHaveLength(2);
    expect(within(container).getByRole('button', { name: 'Enable all resources' })).toBeTruthy();
    expect(within(container).getByRole('button', { name: 'Disable all resources' })).toBeTruthy();
  });

  it('has no accessibility violations once resources are listed', async () => {
    write('home/.copilot/skills/review/SKILL.md', '---\nname: review\n---\n');
    const { container } = await renderSection();

    await discovered(container, /Skill: review/);

    expect(await checkAccessibility(container)).toHaveNoViolations();
  });
});

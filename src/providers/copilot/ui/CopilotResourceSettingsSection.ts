import * as os from 'node:os';

import { Notice, setIcon } from 'obsidian';

import { getProviderConfig } from '@/core/providers/providerConfig';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { t } from '@/i18n/i18n';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { DebouncedSettingsWriter } from '@/shared/settings/DebouncedSettingsWriter';

import type { ClaudianSettings } from '../../../core/types';
import type { CopilotMcpReadinessState } from '../app/CopilotMCPReadinessCoordinator';
import type { CopilotWorkspaceServices } from '../app/CopilotWorkspaceServices';
import {
  getCopilotHostResources,
  updateCopilotHostResources,
} from '../resources/CopilotHostResources';
import {
  type CopilotDiscoveredMcpServer,
  type CopilotResourceInventory,
  discoverCopilotResources,
  findCopilotDuplicateNames,
} from '../resources/CopilotResourceInventory';
import {
  type CopilotMcpServerReference,
  type CopilotResourceSettings,
  copilotSkillPathKey,
  getEnabledCopilotSkillPaths,
  normalizeCopilotResourceSettings,
} from '../resources/CopilotResourceSettings';
import { updateCopilotProviderSettings } from '../settings';
import { CopilotMCPSignInModal } from './CopilotMCPSignInModal';

const COPILOT_PROVIDER_ID = 'copilot' as const;

const RESOURCES_DESCRIPTION = 'MCP servers and skills this computer offers, for the chat '
  + 'in this vault. Skills in the Git repository containing the vault are enabled by '
  + 'default; turn off individual skills below. Other skills and MCP servers are opt-in. '
  + 'Adding discovery paths does not select resources or restart chats. '
  + 'Choices stay on this computer: Claudian stores the file a server is declared in and its name, never '
  + 'the definition, so a synced vault carries no commands, environment entries, or '
  + 'headers. Selections apply to chat only — the title, inline edit, and instruction '
  + 'runs never start a server or load a skill. Selecting a server does not sign in to it. '
  + 'While Copilot is enabled, selected servers are checked at startup, after MCP settings '
  + 'changes, and when returning to Obsidian after a 15-minute cooldown. Up to three checks '
  + 'run at once. Checks only connect and list tools; authentication requirements produce '
  + 'notifications, never automatic browser sign-in.';

interface ResourceRow {
  readonly detail: string;
  readonly label: string;
  readonly missing: boolean;
  readonly selected: boolean;
  readonly supportsSignIn: boolean;
  readonly reference:
    | { readonly kind: 'mcp'; readonly server: CopilotMcpServerReference }
    | { readonly kind: 'skill'; readonly path: string; readonly repository: boolean };
  toggle(next: boolean): Promise<void>;
}

interface RenderedResourceRow {
  readonly element: HTMLDivElement;
  readonly checkbox: HTMLInputElement;
  readonly name: HTMLElement;
  readonly detail: HTMLElement;
  signIn: HTMLButtonElement | null;
  readiness: { element: HTMLElement; icon: HTMLElement; text: HTMLElement; check: HTMLButtonElement } | null;
  row: ResourceRow;
}

type ResourceMutation = (current: CopilotResourceSettings) => Partial<CopilotResourceSettings>;
type ResourceKindFilter = 'all' | ResourceRow['reference']['kind'];
type SourcePaths = Pick<CopilotResourceSettings, 'additionalMcpConfigPaths' | 'additionalSkillRoots'>;
type ResourceWorkspace = Pick<CopilotWorkspaceServices, 'commandLoader' | 'mcpReadiness' | 'mcpSignIn'>;

export function createCopilotResourceSettingsRenderer(host: ProviderHost, workspace: ResourceWorkspace) {
  const scoped = host.getRuntimeHost(COPILOT_PROVIDER_ID);
  let saveError: unknown;
  let closedViewSave = Promise.resolve(true);
  // Discovery searches these roots. Native sessions resolve selected paths directly.
  const drafts = new DebouncedSettingsWriter<Partial<SourcePaths>>(async collect => {
    const paths: Partial<SourcePaths> = {};
    collect(paths);
    await scoped.updateConfig(config => {
      config.resourcesByHost = updateCopilotHostResources(config, scoped.storage.installationKey, paths);
      return true;
    });
  }, error => {
    saveError = error;
    new Notice(`Copilot resource path update failed: ${error instanceof Error ? error.message : String(error)}`);
  });
  return {
    render(container: HTMLElement) {
      const release = renderCopilotResourceSettings(container, host, workspace, drafts);
      return () => { release(); closedViewSave = drafts.flush(); };
    },
    async drain(): Promise<void> {
      if (!await closedViewSave) throw saveError;
    },
  };
}

/**
 * The Copilot resource surface: discover what this computer offers, then choose from it.
 *
 * Discovery reads the user's own configuration files and skill folders and reports what
 * it found. A discovery that fails, or one that no longer lists something already
 * selected, never edits the selection: the choice is the user's, and a file that is
 * temporarily unreadable is a fault to fix rather than a reason to silently switch a
 * server off.
 */
function renderCopilotResourceSettings(
  container: HTMLElement,
  host: ProviderHost,
  workspace: ResourceWorkspace,
  drafts: DebouncedSettingsWriter<Partial<SourcePaths>>,
): () => void {
  let disposed = false;
  let signInModal: CopilotMCPSignInModal | null = null;
  const scoped = host.getRuntimeHost(COPILOT_PROVIDER_ID);
  const readSelection = () => getCopilotHostResources(scoped.config, scoped.storage.installationKey);
  const readSourcePaths = (): SourcePaths => ({ ...readSelection(), ...drafts.projectDraft({}) });
  let inventory: CopilotResourceInventory | null = null;
  let discoveryFailure: string | null = null;
  let saveFailure: string | null = null;
  let discovering = false;
  let filter = '';
  let kindFilter: ResourceKindFilter = 'all';
  let bulkStatus = '';
  let saving = 0;
  const renderedRows = new Map<string, RenderedResourceRow>();

  new AccessibleSetting(container).setName('Resources').setHeading();
  container.createEl('p', {
    cls: 'setting-item-description',
    text: RESOURCES_DESCRIPTION,
  });

  const persist = async (mutate: ResourceMutation): Promise<void> => {
    if (disposed) return;
    saving += 1;
    renderList();
    renderStatus();
    try {
      await host.applyProviderRuntimeSettings(
        [COPILOT_PROVIDER_ID],
        (settings: ClaudianSettings) => {
          const config = getProviderConfig(settings, COPILOT_PROVIDER_ID);
          const key = scoped.storage.installationKey;
          updateCopilotProviderSettings(settings, {
            resourcesByHost: updateCopilotHostResources(config, key, mutate(getCopilotHostResources(config, key))),
          });
        },
        () => {
          workspace.commandLoader.requestRefresh();
        },
      );
      saveFailure = null;
    } catch (error) {
      saveFailure = error instanceof Error ? error.message : String(error);
      if (disposed) new Notice(`Could not save resource settings: ${saveFailure}`);
    } finally {
      saving -= 1;
    }
    renderList();
    renderStatus();
    if (!disposed && !saveFailure) {
      void workspace.mcpReadiness.ensureChecked().catch(reportReadinessFailure);
    }
  };

  const paths = readSourcePaths();
  renderPathListSetting('additionalMcpConfigPaths', {
    description: 'Absolute paths to MCP configuration files outside the standard '
      + 'locations, one per line. Use this for a configuration Claudian would not '
      + 'otherwise look at.',
    name: 'Additional MCP configuration files',
    placeholder: '/Users/you/private/mcp-config.json',
  });

  renderPathListSetting('additionalSkillRoots', {
    description: 'Absolute paths to skill folders outside the standard locations, one per '
      + 'line. A path may be a folder of skills or one skill folder containing SKILL.md.',
    name: 'Additional skill folders',
    placeholder: '/Users/you/private/skills',
  });

  function renderPathListSetting(key: keyof SourcePaths, options: { name: string; description: string; placeholder: string }): void {
    new AccessibleSetting(container)
      .setName(options.name)
      .setDesc(options.description)
      .addTextArea(text => {
        text.setPlaceholder(options.placeholder).setValue(paths[key].join('\n'));
        text.onChange(value => {
          if (!disposed) drafts.schedule(key, draft => { draft[key] = value.split('\n'); });
        });
        text.inputEl.addEventListener('blur', () => { void drafts.flush(); });
      });
  }

  const controlsEl = container.createDiv({ cls: 'claudian-copilot-resources-controls' });
  const discoverButton = controlsEl.createEl('button', {
    cls: 'claudian-copilot-resources-action',
    text: 'Discover',
  });
  discoverButton.setAttribute('type', 'button');
  discoverButton.setAttribute('aria-label', 'Discover resources');

  const enableAllButton = controlsEl.createEl('button', {
    cls: 'claudian-copilot-resources-action', text: 'Enable all resources', attr: { type: 'button' },
  });
  const disableAllButton = controlsEl.createEl('button', {
    cls: 'claudian-copilot-resources-action', text: 'Disable all resources', attr: { type: 'button' },
  });
  enableAllButton.addEventListener('click', () => { void setAll(true); });
  disableAllButton.addEventListener('click', () => { void setAll(false); });

  const kindsEl = controlsEl.createDiv({
    cls: 'claudian-copilot-resources-kinds',
    attr: { role: 'group', 'aria-label': 'Filter resource type' },
  });
  const kindButtons = new Map<ResourceKindFilter, HTMLButtonElement>();
  for (const [kind, label] of [['all', 'All'], ['mcp', 'MCP servers'], ['skill', 'Skills']] as const) {
    const button = kindsEl.createEl('button', {
      cls: 'claudian-copilot-resources-action claudian-copilot-resources-kind',
      text: label,
      attr: { type: 'button', 'aria-pressed': String(kind === kindFilter) },
    });
    kindButtons.set(kind, button);
    button.addEventListener('click', () => {
      kindFilter = kind;
      bulkStatus = '';
      renderList();
      renderStatus();
    });
  }

  const filterInput = controlsEl.createEl('input', {
    cls: 'claudian-copilot-resources-filter',
  });
  filterInput.type = 'search';
  filterInput.setAttribute('aria-label', 'Filter resources');
  filterInput.placeholder = 'Filter by name, source, or path...';
  filterInput.addEventListener('input', () => {
    filter = filterInput.value.trim().toLowerCase();
    bulkStatus = '';
    renderList();
    renderStatus();
  });

  const rememberSetting = new AccessibleSetting(container)
    .setName(t('settings.copilot.rememberSignIns'))
    .setDesc('On by default for selected HTTP/SSE servers; turn off to prevent future MCP '
      + 'sign-ins from being saved. The Copilot CLI normally uses the OS keychain; if '
      + 'unavailable, it may store plaintext token files outside the vault. Turning this on '
      + 'does not sign in any server by itself, and turning it off does not delete cached tokens.');
  const remember = rememberSetting.controlEl.createEl('input');
  remember.type = 'checkbox';
  remember.setAttribute('aria-label', t('settings.copilot.rememberSignIns'));
  remember.addEventListener('change', () => {
    const selected = remember.checked;
    void persist(() => ({ rememberMcpSignIns: selected }));
  });

  const statusEl = container.createDiv({ cls: 'claudian-copilot-resources-status' });
  statusEl.setAttribute('aria-live', 'polite');
  statusEl.setAttribute('role', 'status');
  const listEl = container.createDiv({ cls: 'claudian-copilot-resources-list' });
  const problemsEl = container.createDiv({ cls: 'claudian-copilot-resources-problems' });

  const setAll = async (enabled: boolean): Promise<void> => {
    const rows = buildRows(readSelection(), inventory, persist);
    const duplicateNames = findCopilotDuplicateNames(rows.map(row => row.label.toLowerCase()));
    let skipped = 0;
    const targets = rows.filter(row => {
      if (!matchesFilter(row, filter, kindFilter)) return false;
      if (enabled && row.missing) return false;
      if (enabled && !row.selected && duplicateNames.has(row.label.toLowerCase())) {
        skipped += 1;
        return false;
      }
      return true;
    });
    bulkStatus = skipped > 0
      ? `Skipped ${skipped} resources with conflicting sources. Select a source individually.`
      : '';
    await persist(current => {
      const servers = new Map(current.selectedMcpServers.map(ref => [
        serverId(ref.configPath, ref.name), ref,
      ]));
      const skills = new Map(current.selectedSkillPaths.map(skillPath => [
        copilotSkillPathKey(skillPath), skillPath,
      ]));
      const disabledRepositorySkills = new Map(current.disabledRepositorySkillPaths?.map(skillPath => [
        copilotSkillPathKey(skillPath), skillPath,
      ]));
      for (const { reference } of targets) {
        if (reference.kind === 'mcp') {
          const ref = reference.server;
          const id = serverId(ref.configPath, ref.name);
          if (enabled) servers.set(id, ref);
          else servers.delete(id);
        } else {
          const key = copilotSkillPathKey(reference.path);
          if (enabled) {
            disabledRepositorySkills.delete(key);
            if (reference.repository) skills.delete(key);
            else skills.set(key, reference.path);
          } else {
            skills.delete(key);
            if (reference.repository) disabledRepositorySkills.set(key, reference.path);
          }
        }
      }
      return {
        selectedMcpServers: [...servers.values()],
        selectedSkillPaths: [...skills.values()],
        disabledRepositorySkillPaths: [...disabledRepositorySkills.values()],
      };
    });
  };

  const discover = async (): Promise<void> => {
    if (disposed) return;
    const refreshing = inventory !== null;
    discovering = true;
    discoveryFailure = null;
    bulkStatus = '';
    renderStatus();
    try {
      const selection = normalizeCopilotResourceSettings(readSourcePaths());
      inventory = await discoverCopilotResources({
        additionalMcpConfigPaths: selection.additionalMcpConfigPaths,
        additionalSkillRoots: selection.additionalSkillRoots,
        homeDirectory: os.homedir(),
        vaultDirectory: scoped.workingDirectory ?? '',
      });
      if (refreshing && !disposed) {
        await persist(() => ({}));
        if (saveFailure) return;
      }
    } catch (error) {
      discoveryFailure = error instanceof Error ? error.message : String(error);
    } finally {
      discovering = false;
      renderList();
      renderStatus();
    }
    if (!disposed && !discoveryFailure) {
      if (refreshing) check();
      else void workspace.mcpReadiness.ensureChecked().catch(reportReadinessFailure);
    }
  };

  discoverButton.addEventListener('click', () => {
    void discover();
  });

  function renderStatus(): void {
    if (disposed) return;
    const selection = readSelection();
    remember.checked = selection.rememberMcpSignIns === true;
    remember.disabled = saving > 0;
    discoverButton.disabled = discovering || saving > 0;
    enableAllButton.disabled = discovering || saving > 0 || inventory === null;
    disableAllButton.disabled = discovering || saving > 0 || inventory === null || renderedRows.size === 0;
    const scope = filter
      ? 'search results'
      : kindFilter === 'skill'
      ? 'all skills'
      : kindFilter === 'mcp'
      ? 'all MCP servers'
      : 'all resources';
    enableAllButton.setText(`Enable ${scope}`);
    disableAllButton.setText(`Disable ${scope}`);
    for (const [kind, button] of kindButtons) {
      button.setAttribute('aria-pressed', String(kind === kindFilter));
    }
    const action = discovering ? 'Discovering...' : inventory ? 'Refresh' : 'Discover';
    discoverButton.setText(action);
    discoverButton.setAttribute(
      'aria-label',
      `${discovering ? 'Discovering' : action} resources`,
    );
    const status = saveFailure
      ? `Could not save resource settings: ${saveFailure}`
      : discovering
      ? 'Reading this computer\'s MCP configurations and skill folders...'
      : discoveryFailure
      ? `Discovery failed: ${discoveryFailure}. Your selections are unchanged.`
      : bulkStatus
      ? bulkStatus
      : inventory
      ? `${inventory.mcpServers.length} MCP ${plural(inventory.mcpServers.length, 'server')}`
        + ` and ${inventory.skills.length} ${plural(inventory.skills.length, 'skill')} found.`
      : 'Select Discover to see what this computer offers.';
    const transportById = new Map((inventory?.mcpServers ?? [])
      .map(server => [serverId(server.configPath, server.name), server.transport]));
    let signInRequired = 0;
    let localAuthRequired = 0;
    for (const reference of selection.selectedMcpServers) {
      const transport = transportById.get(serverId(reference.configPath, reference.name));
      if (!transport || workspace.mcpReadiness.getState(reference).phase !== 'needs-auth') continue;
      if (transport === 'http' || transport === 'sse') signInRequired += 1;
      else localAuthRequired += 1;
    }
    const authGuidance: string[] = [];
    if (signInRequired > 0) {
      authGuidance.push(
        `${signInRequired} selected MCP ${plural(signInRequired, 'server')} `
        + `${signInRequired === 1 ? 'needs' : 'need'} sign-in. `
        + (selection.rememberMcpSignIns
          ? `Use Sign in beside ${signInRequired === 1 ? 'the server' : 'each server'} to connect ${signInRequired === 1 ? 'it' : 'them'}.`
          : `Turn on Remember MCP sign-ins above, then use Sign in beside ${signInRequired === 1 ? 'the server' : 'each server'}.`),
      );
    }
    if (localAuthRequired > 0) {
      authGuidance.push(
        `${localAuthRequired} local MCP ${plural(localAuthRequired, 'server')} `
        + `${localAuthRequired === 1 ? 'needs' : 'need'} authentication in `
        + `${localAuthRequired === 1 ? 'its' : 'their'} source configuration.`,
      );
    }
    const statusText = [status, ...authGuidance].join(' ');
    if (statusEl.textContent !== statusText) statusEl.setText(statusText);
  }

  function renderList(): void {
    if (disposed) return;
    problemsEl.empty();
    const selection = readSelection();
    const rows = buildRows(selection, inventory, persist)
      .filter(row => matchesFilter(row, filter, kindFilter));
    const ids = new Set(rows.map(resourceRowId));
    for (const [id, rendered] of renderedRows) {
      if (!ids.has(id)) {
        rendered.element.remove();
        renderedRows.delete(id);
      }
    }
    listEl.querySelector('.claudian-copilot-resources-empty')?.remove();
    if (rows.length === 0) {
      listEl.createDiv({
        cls: 'claudian-copilot-resources-empty',
        text: inventory
          ? 'Nothing matches this filter.'
          : 'Nothing discovered yet.',
      });
    }
    let previous: HTMLElement | null = null;
    for (const row of rows) {
      const id = resourceRowId(row);
      let rendered = renderedRows.get(id);
      if (!rendered) {
        rendered = renderRow(listEl, row);
        renderedRows.set(id, rendered);
      }
      rendered.row = row;
      rendered.checkbox.checked = row.selected;
      rendered.checkbox.disabled = row.reference.kind === 'skill' && inventory === null;
      if (rendered.name.textContent !== row.label) rendered.name.setText(row.label);
      const detail = row.missing ? `${row.detail} — not found on this computer` : row.detail;
      if (rendered.detail.textContent !== detail) rendered.detail.setText(detail);
      const readiness = row.reference.kind === 'mcp'
        ? workspace.mcpReadiness.getState(row.reference.server) : null;
      if (row.reference.kind === 'mcp' && readiness) {
        if (!rendered.readiness) {
          const reference = row.reference.server;
          const element = rendered.element.createDiv({ cls: 'claudian-copilot-mcp-readiness', attr: { 'aria-live': 'polite' } });
          const icon = element.createSpan({ attr: { 'aria-hidden': 'true' } });
          const text = element.createSpan();
          const checkButton = element.createEl('button', {
            cls: 'claudian-copilot-resources-action', text: 'Check',
            attr: { type: 'button', 'aria-label': `Check ${reference.name} connection` },
          });
          checkButton.addEventListener('click', () => check(reference));
          rendered.readiness = { element, icon, text, check: checkButton };
        }
        const view = rendered.readiness;
        const phase = row.selected ? readiness.phase : 'disabled';
        const text = row.selected ? readinessText(readiness, row.supportsSignIn) : 'Disabled';
        if (view.text.textContent !== text) view.text.setText(text);
        if (view.element.dataset.phase !== phase) {
          view.element.dataset.phase = phase;
          setIcon(view.icon, phase === 'connected' ? 'check' : phase === 'needs-auth' || phase === 'error' ? 'triangle-alert' : 'circle');
        }
        const disabled = !row.selected || row.missing || saving > 0 || phase === 'checking' || phase === 'queued';
        if (view.check.disabled !== disabled) view.check.disabled = disabled;
      }
      if (row.supportsSignIn && row.reference.kind === 'mcp'
        && (readiness?.phase === 'unchecked' || readiness?.phase === 'needs-auth')) {
        if (!rendered.signIn) {
          const reference = row.reference.server;
          rendered.signIn = rendered.element.createEl('button', {
            cls: 'claudian-copilot-resources-action',
            text: 'Sign in',
            attr: { type: 'button', 'aria-label': `Sign in to ${reference.name}` },
          });
          rendered.signIn.addEventListener('click', () => {
            if (disposed || signInModal) return;
            signInModal = new CopilotMCPSignInModal(host.app, workspace.mcpSignIn, reference);
            signInModal.setCloseCallback(() => { signInModal = null; }).open();
          });
        }
        const disabled = saving > 0 || !row.selected || row.missing || selection.rememberMcpSignIns !== true;
        if (rendered.signIn.disabled !== disabled) rendered.signIn.disabled = disabled;
        const title = row.missing
          ? 'This server was not found on this computer. Refresh its configuration.'
          : !row.selected
          ? 'Select this server before signing in.'
          : selection.rememberMcpSignIns !== true
          ? 'Turn on Remember MCP sign-ins above before signing in.'
          : 'Authenticate this server in your browser.';
        if (rendered.signIn.title !== title) rendered.signIn.title = title;
      } else if (rendered.signIn) {
        rendered.signIn.remove();
        rendered.signIn = null;
      }
      const next: Element | null = previous ? previous.nextElementSibling : listEl.firstElementChild;
      if (next !== rendered.element) {
        listEl.insertBefore(rendered.element, next);
      }
      previous = rendered.element;
    }
    for (const problem of inventory?.problems ?? []) {
      problemsEl.createDiv({
        cls: 'claudian-copilot-resources-problem',
        text: problem,
      });
    }
  }

  function check(reference?: CopilotMcpServerReference): void {
    if (disposed) return;
    void workspace.mcpReadiness.check(reference).catch(reportReadinessFailure);
  }

  function reportReadinessFailure(error: unknown): void {
    new Notice(`MCP readiness check failed: ${error instanceof Error ? error.message : String(error)}`);
  }

  const unsubscribeReadiness = workspace.mcpReadiness.subscribe(() => {
    renderList();
    renderStatus();
  });
  renderList();
  void discover();
  return () => {
    if (disposed) return;
    disposed = true;
    unsubscribeReadiness();
    signInModal?.close();
  };
}

function readinessText(state: CopilotMcpReadinessState, supportsSignIn: boolean): string {
  switch (state.phase) {
    case 'unchecked': return 'Not checked';
    case 'queued': return 'Queued';
    case 'checking': return 'Checking...';
    case 'connected': return `Connected (${state.toolCount} ${plural(state.toolCount, 'tool')})`;
    case 'needs-auth': return supportsSignIn
      ? 'Sign-in required'
      : 'Authentication required; check server configuration.';
    case 'error': return `Check failed: ${state.message.split('\n')[0].slice(0, 240)} Retry with Check.`;
  }
}

function renderRow(
  listEl: HTMLElement,
  row: ResourceRow,
): RenderedResourceRow {
  const rowEl = listEl.createDiv({ cls: 'claudian-copilot-resources-row' });
  const label = rowEl.createEl('label', { cls: 'claudian-copilot-resources-row-label' });
  const checkboxEl = label.createEl('input');
  checkboxEl.type = 'checkbox';
  checkboxEl.checked = row.selected;
  const textEl = label.createDiv({ cls: 'claudian-copilot-resources-row-text' });
  const name = textEl.createDiv({
    cls: 'claudian-copilot-resources-row-name',
    text: row.label,
  });
  const detail = textEl.createDiv({
    cls: 'claudian-copilot-resources-row-detail',
    text: row.missing ? `${row.detail} — not found on this computer` : row.detail,
  });
  const rendered: RenderedResourceRow = {
    element: rowEl, checkbox: checkboxEl, name, detail, signIn: null, readiness: null, row,
  };
  checkboxEl.addEventListener('change', () => {
    void rendered.row.toggle(checkboxEl.checked);
  });
  return rendered;
}

function resourceRowId(row: ResourceRow): string {
  return row.reference.kind === 'mcp'
    ? `mcp:${serverId(row.reference.server.configPath, row.reference.server.name)}`
    : `skill:${copilotSkillPathKey(row.reference.path)}`;
}

/**
 * Every row the user can act on: what discovery found, plus anything already selected
 * that it did not find. The second group is what keeps a failed or partial discovery from
 * quietly unselecting a resource.
 */
function buildRows(
  selection: CopilotResourceSettings,
  inventory: CopilotResourceInventory | null,
  persist: (mutate: ResourceMutation) => Promise<void>,
): ResourceRow[] {
  const rows: ResourceRow[] = [];
  const selectedServers = new Set(
    selection.selectedMcpServers.map(reference => serverId(reference.configPath, reference.name)),
  );
  const selectedSkills = new Set(getEnabledCopilotSkillPaths(
    selection,
    (inventory?.skills ?? []).filter(skill => skill.scope === 'repository').map(skill => skill.path),
  ));

  const toggleServer = async (
    reference: { configPath: string; name: string },
    next: boolean,
  ): Promise<void> => {
    await persist((current) => {
      const remaining = current.selectedMcpServers.filter(entry => (
        serverId(entry.configPath, entry.name) !== serverId(reference.configPath, reference.name)
      ));
      return { selectedMcpServers: next ? [...remaining, reference] : remaining };
    });
  };
  const toggleSkill = async (skillPath: string, next: boolean, repository = false): Promise<void> => {
    await persist((current) => {
      const key = copilotSkillPathKey(skillPath);
      const remaining = current.selectedSkillPaths.filter(entry => copilotSkillPathKey(entry) !== key);
      const disabled = (current.disabledRepositorySkillPaths ?? [])
        .filter(entry => copilotSkillPathKey(entry) !== key);
      return {
        selectedSkillPaths: next && !repository ? [...remaining, skillPath] : remaining,
        disabledRepositorySkillPaths: !next && repository ? [...disabled, skillPath] : disabled,
      };
    });
  };

  for (const server of inventory?.mcpServers ?? []) {
    const id = serverId(server.configPath, server.name);
    selectedServers.delete(id);
    rows.push({
      detail: describeServer(server),
      label: `MCP server: ${server.name}`,
      missing: false,
      supportsSignIn: server.transport === 'http' || server.transport === 'sse',
      reference: { kind: 'mcp', server: { configPath: server.configPath, name: server.name } },
      selected: selection.selectedMcpServers.some(entry => (
        serverId(entry.configPath, entry.name) === id
      )),
      toggle: next => toggleServer({ configPath: server.configPath, name: server.name }, next),
    });
  }
  for (const reference of selection.selectedMcpServers) {
    const id = serverId(reference.configPath, reference.name);
    if (!selectedServers.has(id)) {
      continue;
    }
    rows.push({
      detail: inventory ? reference.configPath : `${reference.configPath} | not checked yet`,
      label: `MCP server: ${reference.name}`,
      missing: inventory !== null,
      supportsSignIn: false,
      reference: { kind: 'mcp', server: reference },
      selected: true,
      toggle: next => toggleServer(reference, next),
    });
  }

  for (const skill of inventory?.skills ?? []) {
    const selected = selectedSkills.delete(copilotSkillPathKey(skill.path));
    const source = skill.scope === 'repository'
      ? 'repository skill (enabled by default)'
      : `${skill.scope} skill`;
    rows.push({
      detail: `${source} | ${skill.path}${
        skill.description ? ` | ${skill.description}` : ''
      }`,
      label: `Skill: ${skill.commandName}`,
      missing: false,
      supportsSignIn: false,
      reference: { kind: 'skill', path: skill.path, repository: skill.scope === 'repository' },
      selected,
      toggle: next => toggleSkill(skill.path, next, skill.scope === 'repository'),
    });
  }
  for (const skillPath of selectedSkills) {
    rows.push({
      detail: inventory ? skillPath : `${skillPath} | not checked yet`,
      label: `Skill: ${skillPath.split(/[\\/]/).at(-2) ?? skillPath}`,
      missing: inventory !== null,
      supportsSignIn: false,
      reference: { kind: 'skill', path: skillPath, repository: false },
      selected: true,
      toggle: next => toggleSkill(skillPath, next),
    });
  }
  return rows;
}

function describeServer(server: CopilotDiscoveredMcpServer): string {
  const restriction = server.toolRestriction
    ? ` | tools: ${server.toolRestriction.join(', ') || 'none'}`
    : '';
  return `${server.scope} ${server.transport} | ${server.configPath}${restriction}`;
}

function matchesFilter(row: ResourceRow, filter: string, kind: ResourceKindFilter): boolean {
  if (kind !== 'all' && row.reference.kind !== kind) {
    return false;
  }
  return !filter || `${row.label} ${row.detail}`.toLowerCase().includes(filter);
}

function serverId(configPath: string, name: string): string {
  return `${configPath}::${name}`;
}

function plural(count: number, word: string): string {
  return count === 1 ? word : `${word}s`;
}

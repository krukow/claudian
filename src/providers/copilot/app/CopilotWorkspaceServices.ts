import { Notice } from 'obsidian';

import type { ProviderCommandCatalog } from '@/core/providers/commands/ProviderCommandCatalog';
import { createConfigCatalogStore, type ProviderModelCatalog, ProviderModelCatalogController } from '@/core/providers/models/ProviderModelCatalog';
import type { ProviderHost } from '@/core/providers/ProviderHost';
import { ProviderWorkspaceRegistry } from '@/core/providers/ProviderWorkspaceRegistry';
import type { ProviderWorkspaceRegistration, ProviderWorkspaceServices } from '@/core/providers/types';

import { CopilotCommandCatalog } from '../commands/CopilotCommandCatalog';
import { readCopilotConfig, updateCopilotConfig } from '../config';
import { computeCopilotEnvironmentHash } from '../env/CopilotSettingsReconciler';
import { sameCopilotDiscoveredModels } from '../models';
import { getCopilotHostResources } from '../resources/CopilotHostResources';
import { CopilotBrowserLogin } from '../runtime/CopilotBrowserLogin';
import { CopilotCLIResolver } from '../runtime/CopilotCLIResolver';
import { CopilotModelDiscoveryService } from '../runtime/CopilotModelDiscoveryService';
import { describeError } from '../sdk/CopilotRuntimeError';
import type { CopilotSDKRuntime } from '../sdk/CopilotSDKPort';
import { getCopilotProviderSettings, updateCopilotProviderSettings } from '../settings';
import { createCopilotSettingsTabRenderer } from '../ui/CopilotSettingsTab';
import { CopilotCommandLoader } from './CopilotCommandLoader';
import { CopilotCommandMetadataProbe } from './CopilotCommandMetadataProbe';
import { CopilotConnectionCoordinator } from './CopilotConnectionCoordinator';
import { CopilotMCPReadinessCoordinator } from './CopilotMCPReadinessCoordinator';
import { CopilotMCPSignInCoordinator } from './CopilotMCPSignInCoordinator';

export interface CopilotWorkspaceServices extends ProviderWorkspaceServices {
  cliResolver: CopilotCLIResolver;
  commandCatalog: ProviderCommandCatalog;
  commandLoader: CopilotCommandLoader;
  connection: CopilotConnectionCoordinator;
  mcpSignIn: CopilotMCPSignInCoordinator;
  mcpReadiness: CopilotMCPReadinessCoordinator;
  modelCatalog: ProviderModelCatalog;
}

export interface CopilotWorkspaceServicesOptions {
  readonly commandMetadataProbe?: CopilotCommandMetadataProbe;
  readonly modelDiscoveryService?: Pick<CopilotModelDiscoveryService, 'discoverModels'>;
  readonly runtime?: CopilotSDKRuntime;
}

export function createCopilotWorkspaceServices(
  plugin: ProviderHost,
  options: CopilotWorkspaceServicesOptions = {},
): CopilotWorkspaceServices {
  const host = plugin.getRuntimeHost('copilot');
  const runtimeOptions = { runtime: options.runtime };
  const discovery = options.modelDiscoveryService ?? new CopilotModelDiscoveryService(host, runtimeOptions);
  const probe = options.commandMetadataProbe ?? new CopilotCommandMetadataProbe(host, runtimeOptions);
  const connection = new CopilotConnectionCoordinator(plugin, { ...runtimeOptions, login: new CopilotBrowserLogin() });
  const mcpSignIn = new CopilotMCPSignInCoordinator(plugin, runtimeOptions);
  const mcpReadiness = new CopilotMCPReadinessCoordinator(plugin, runtimeOptions);
  const checkReadiness = () => { void mcpReadiness.ensureChecked().catch(reportReadinessFailure); };
  const selectedServers = () => getCopilotHostResources(host.config, host.storage.installationKey).selectedMcpServers;
  const signInPhases = new Map(selectedServers().map(reference => [
    JSON.stringify([reference.configPath, reference.name]), mcpSignIn.getState(reference).phase,
  ]));
  const unsubscribeSignIn = mcpSignIn.subscribe(() => {
    for (const reference of selectedServers()) {
      const id = JSON.stringify([reference.configPath, reference.name]);
      const phase = mcpSignIn.getState(reference).phase;
      const previous = signInPhases.get(id);
      signInPhases.set(id, phase);
      if (phase === 'connected' && previous !== phase) void mcpReadiness.check(reference).catch(reportReadinessFailure);
    }
  });
  const nativeDiscoveries = new Set<Promise<unknown>>();
  const modelCatalog = new ProviderModelCatalogController({
    providerName: 'Copilot',
    store: createConfigCatalogStore(host, {
      read: raw => {
        const config = readCopilotConfig(raw);
        return {
          enabled: config.enabled,
          aliases: config.modelAliases,
          selectedIds: config.visibleModels,
          models: config.discoveredModels.map(model => ({
            id: model.rawId, name: model.displayName,
            description: [
              model.description,
              model.contextWindow && `${Math.round(model.contextWindow / 1000)}K context`,
              model.supportsReasoning && `reasoning: ${model.reasoningEfforts.join(', ')}`,
            ].filter(Boolean).join(' | '),
          })),
        };
      },
      update: (raw, _selection, patch) => { updateCopilotConfig(raw, patch); },
    }),
    afterSelect: async ids => { if (ids.length) checkReadiness(); },
    async discover(signal) {
      const generation = plugin.executionLifecycleRegistry.getProviderGeneration('copilot');
      const environmentHash = computeCopilotEnvironmentHash(plugin.settings);
      const native = discovery.discoverModels(signal);
      nativeDiscoveries.add(native);
      const result = await native.finally(() => nativeDiscoveries.delete(native));
      if (signal.aborted) return { changed: false };
      if (result.kind === 'failed') return { changed: false, diagnostics: result.message };
      let changed = false;
      await plugin.mutateSettingsConditionally(settings => {
        // The serialized write can run after queued edits, even if discovery finished first.
        if (signal.aborted || plugin.executionLifecycleRegistry.getProviderGeneration('copilot') !== generation
          || computeCopilotEnvironmentHash(settings) !== environmentHash) return false;
        const current = getCopilotProviderSettings(settings);
        if (!current.enabled || (current.environmentHash === environmentHash
          && sameCopilotDiscoveredModels(current.discoveredModels, result.models))) return false;
        updateCopilotProviderSettings(settings, { discoveredModels: result.models, environmentHash });
        changed = true;
        return true;
      });
      if (!changed) return { changed: false };
      host.notifyChatOptionsChanged();
      checkReadiness();
      return { changed: true, persistedSettingsChanged: true };
    },
  });
  let confirmingAtGeneration: number | undefined;
  const unsubscribeConnection = connection.subscribe(state => {
    if (state.phase === 'saving') {
      // The confirmed catalog and future-tab choice commit separately. Protect both from older reads.
      confirmingAtGeneration = plugin.executionLifecycleRegistry.getProviderGeneration('copilot');
      modelCatalog.beginTransition();
    } else if (confirmingAtGeneration !== undefined) {
      const publishedCatalog = state.phase === 'connected'
        && confirmingAtGeneration === plugin.executionLifecycleRegistry.getProviderGeneration('copilot');
      confirmingAtGeneration = undefined;
      modelCatalog.endTransition({ publishedCatalog });
      if (publishedCatalog) void mcpReadiness.check().catch(reportReadinessFailure);
    }
  });
  const unregisterTransition = plugin.executionLifecycleRegistry.registerTransitionHook('copilot', {
    beforeTransition: () => {
      modelCatalog.beginTransition();
      // The settings transaction can itself own this transition. Drain only the native side.
      return drain([probe.beginTransition(), ...nativeDiscoveries], 'Could not release Copilot metadata discovery.');
    },
    afterTransition: () => {
      probe.endTransition();
      modelCatalog.endTransition();
    },
  });

  const services = {
    cliResolver: new CopilotCLIResolver(),
    commandLoader: new CopilotCommandLoader(probe),
    connection, mcpSignIn, mcpReadiness, modelCatalog,
  };
  const settingsTabRenderer = createCopilotSettingsTabRenderer(services, plugin);
  return {
    ...services,
    commandCatalog: new CopilotCommandCatalog(),
    settingsTabRenderer,
    async dispose() {
      unregisterTransition();
      unsubscribeConnection();
      unsubscribeSignIn();
      await drain([
        settingsTabRenderer.dispose(), modelCatalog.dispose(), ...nativeDiscoveries, probe.dispose(),
        connection.dispose(), mcpSignIn.dispose(), mcpReadiness.dispose(),
      ], 'Could not dispose Copilot workspace services.');
    },
  };
}

export const copilotWorkspaceRegistration: ProviderWorkspaceRegistration<CopilotWorkspaceServices> = {
  consumesAgentSkills: true,
  initialize: async ({ plugin }) => {
    const services = createCopilotWorkspaceServices(plugin);
    services.mcpReadiness.start();
    return services;
  },
};

export async function initializeCopilotMcpReadiness(plugin: ProviderHost): Promise<void> {
  if (!getCopilotProviderSettings(plugin.settings).enabled) return;
  const host = plugin.getRuntimeHost('copilot');
  if (getCopilotHostResources(host.config, host.storage.installationKey).selectedMcpServers.length) {
    await ProviderWorkspaceRegistry.ensureInitialized(plugin, 'copilot', 'mcp-readiness');
  }
}

function reportReadinessFailure(error: unknown): void {
  new Notice(`MCP readiness check failed: ${describeError(error)}`);
}

async function drain(work: Iterable<Promise<unknown>>, message: string): Promise<void> {
  const failures: unknown[] = [];
  for (const result of await Promise.allSettled(work)) {
    if (result.status === 'rejected') failures.push(result.reason);
  }
  if (failures.length) throw new AggregateError(failures, message);
}

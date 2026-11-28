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
import { CopilotCliResolver } from '../runtime/CopilotCliResolver';
import { CopilotModelDiscoveryService } from '../runtime/CopilotModelDiscoveryService';
import { describeError } from '../sdk/CopilotRuntimeError';
import type { CopilotSdkRuntime } from '../sdk/CopilotSdkPort';
import { getCopilotProviderSettings, updateCopilotProviderSettings } from '../settings';
import { createCopilotSettingsTabRenderer } from '../ui/CopilotSettingsTab';
import { CopilotCommandLoader } from './CopilotCommandLoader';
import { CopilotCommandMetadataProbe } from './CopilotCommandMetadataProbe';
import { CopilotConnectionCoordinator } from './CopilotConnectionCoordinator';
import { CopilotMcpReadinessCoordinator } from './CopilotMcpReadinessCoordinator';
import { CopilotMcpSignInCoordinator } from './CopilotMcpSignInCoordinator';

export interface CopilotWorkspaceServices extends ProviderWorkspaceServices {
  cliResolver: CopilotCliResolver;
  commandCatalog: ProviderCommandCatalog;
  commandLoader: CopilotCommandLoader;
  connection: CopilotConnectionCoordinator;
  mcpSignIn: CopilotMcpSignInCoordinator;
  mcpReadiness: CopilotMcpReadinessCoordinator;
  modelCatalog: ProviderModelCatalog;
}

export interface CopilotWorkspaceServicesOptions {
  readonly commandMetadataProbe?: CopilotCommandMetadataProbe;
  readonly modelDiscoveryService?: Pick<CopilotModelDiscoveryService, 'discoverModels'>;
  readonly runtime?: CopilotSdkRuntime;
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
  const mcpSignIn = new CopilotMcpSignInCoordinator(plugin, runtimeOptions);
  const mcpReadiness = new CopilotMcpReadinessCoordinator(plugin, runtimeOptions);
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
      const result = await discovery.discoverModels();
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
  const unsubscribeConnection = connection.subscribe(state => {
    if (state.phase === 'connected') {
      modelCatalog.markStale();
      void mcpReadiness.check().catch(reportReadinessFailure);
    }
  });
  const unregisterTransition = plugin.executionLifecycleRegistry.registerTransitionHook('copilot', {
    beforeTransition: () => modelCatalog.beginTransition(),
    afterTransition: () => modelCatalog.endTransition(),
  });

  const services = {
    cliResolver: new CopilotCliResolver(),
    commandLoader: new CopilotCommandLoader(probe),
    connection, mcpSignIn, mcpReadiness, modelCatalog,
  };
  return {
    ...services,
    commandCatalog: new CopilotCommandCatalog(),
    settingsTabRenderer: createCopilotSettingsTabRenderer(services),
    async dispose() {
      unregisterTransition();
      unsubscribeConnection();
      unsubscribeSignIn();
      const results = await Promise.allSettled([
        modelCatalog.dispose(), probe.dispose(), connection.dispose(), mcpSignIn.dispose(), mcpReadiness.dispose(),
      ]);
      const failures: unknown[] = [];
      for (const result of results) {
        if (result.status === 'rejected') failures.push(result.reason);
      }
      if (failures.length) throw new AggregateError(failures, 'Could not dispose Copilot workspace services.');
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

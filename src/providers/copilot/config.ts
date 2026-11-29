import { getInstallationKey } from '@/core/device/InstallationKey';
import { normalizeHostnameStringMap } from '@/core/providers/settings/HostnameStringMap';
import type { HostnameCLIPaths } from '@/core/types/settings';

import {
  type CopilotDiscoveredModel,
  type CopilotReasoningEffort,
  decodeCopilotModelId,
  getCopilotReasoningOptions,
  isCopilotReasoningEffort,
  normalizeCopilotDiscoveredModels,
} from './models';
import { type CopilotResourcesByHost, normalizeCopilotResourcesByHost } from './resources/CopilotResourceSettings';

export type CopilotPermissionMode = 'ask' | 'allow-all' | 'judge';

export interface CopilotProviderSettings {
  cliPath: string;
  cliPathsByHost: HostnameCLIPaths;
  discoveredModels: CopilotDiscoveredModel[];
  enabled: boolean;
  environmentHash: string;
  environmentVariables: string;
  modelAliases: Record<string, string>;
  permissionModesByHost: Record<string, CopilotPermissionMode>;
  preferredReasoningByModel: Record<string, CopilotReasoningEffort>;
  resourcesByHost: CopilotResourcesByHost;
  visibleModels: string[];
}

export const DEFAULT_COPILOT_PROVIDER_SETTINGS: Readonly<CopilotProviderSettings> = Object.freeze({
  cliPath: '', cliPathsByHost: {}, discoveredModels: [], enabled: false, environmentHash: '',
  environmentVariables: '', modelAliases: {}, permissionModesByHost: {}, preferredReasoningByModel: {},
  resourcesByHost: {}, visibleModels: [],
});

export function decodeCopilotPermissionMode(value: unknown): CopilotPermissionMode {
  return value === 'allow-all' || value === 'judge' ? value : 'ask';
}

function rawId(value: unknown): string {
  return typeof value === 'string' ? decodeCopilotModelId(value) ?? value.trim() : '';
}

function entries(value: unknown): [string, unknown][] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value) : [];
}

export function readCopilotConfig(config: Readonly<Record<string, unknown>>): CopilotProviderSettings {
  const discoveredModels = normalizeCopilotDiscoveredModels(config.discoveredModels);
  const models = new Map(discoveredModels.map(model => [model.rawId, model]));
  // Keep the user's explicit order, even while the CLI does not offer a selected model.
  const visibleModels = Array.isArray(config.visibleModels)
    ? [...new Set(config.visibleModels.map(rawId).filter(Boolean))]
    : [];
  const knownIds = new Set([...models.keys(), ...visibleModels]);
  return {
    cliPath: typeof config.cliPath === 'string' ? config.cliPath.trim() : '',
    cliPathsByHost: normalizeHostnameStringMap(config.cliPathsByHost),
    discoveredModels,
    enabled: config.enabled === true,
    environmentHash: typeof config.environmentHash === 'string' ? config.environmentHash.trim() : '',
    environmentVariables: typeof config.environmentVariables === 'string' ? config.environmentVariables : '',
    modelAliases: Object.fromEntries(entries(config.modelAliases).flatMap(([key, alias]) => {
      const id = rawId(key);
      return knownIds.has(id) && typeof alias === 'string' && alias.trim() ? [[id, alias.trim()]] : [];
    })),
    permissionModesByHost: Object.fromEntries(entries(config.permissionModesByHost)
      .map(([key, mode]) => [key, decodeCopilotPermissionMode(mode)])),
    preferredReasoningByModel: Object.fromEntries(entries(config.preferredReasoningByModel).flatMap(([key, value]) => {
      const id = rawId(key);
      const effort = typeof value === 'string' ? value.trim() : '';
      const model = models.get(id);
      return knownIds.has(id) && isCopilotReasoningEffort(effort)
        && (!model || model.reasoningMetadataResolved === false || getCopilotReasoningOptions(model).includes(effort)) ? [[id, effort]] : [];
    })),
    resourcesByHost: normalizeCopilotResourcesByHost(config.resourcesByHost),
    visibleModels,
  };
}

export function updateCopilotConfig(
  config: Record<string, unknown>,
  updates: Partial<CopilotProviderSettings>,
): CopilotProviderSettings {
  const next = readCopilotConfig({ ...config, ...updates });
  if (updates.cliPathsByHost !== undefined && updates.cliPath === undefined) {
    next.cliPath = '';
  } else if ('cliPath' in updates && updates.cliPathsByHost === undefined) {
    if (next.cliPath) next.cliPathsByHost[getInstallationKey()] = next.cliPath;
    else delete next.cliPathsByHost[getInstallationKey()];
    next.cliPath = '';
  }
  Object.assign(config, next);
  return next;
}

export function getEnabledCopilotModels(settings: CopilotProviderSettings): CopilotDiscoveredModel[] {
  const models = new Map(settings.discoveredModels.map(model => [model.rawId, model]));
  return settings.visibleModels.flatMap(id => models.get(id) ?? []);
}

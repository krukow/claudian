import { getInstallationKey } from '@/core/device/InstallationKey';
import { selectModelMetadata } from '@/core/providers/models/selectedModelMetadata';
import { getProviderConfig, setProviderConfig } from '@/core/providers/providerConfig';

import {
  type CopilotPermissionMode,
  type CopilotProviderSettings,
  decodeCopilotPermissionMode,
  getEnabledCopilotModels,
  readCopilotConfig,
  updateCopilotConfig,
} from './config';

export { type CopilotPermissionMode, decodeCopilotPermissionMode, DEFAULT_COPILOT_PROVIDER_SETTINGS, getEnabledCopilotModels } from './config';

export function getCopilotProviderSettings(settings: Record<string, unknown>): CopilotProviderSettings {
  return readCopilotConfig(getProviderConfig(settings, 'copilot'));
}

export function updateCopilotProviderSettings(
  settings: Record<string, unknown>,
  updates: Partial<CopilotProviderSettings>,
): CopilotProviderSettings {
  const config = getProviderConfig(settings, 'copilot');
  const next = updateCopilotConfig(config, updates);
  setProviderConfig(settings, 'copilot', config);
  return next;
}

export function getCopilotPermissionMode(settings: Record<string, unknown>, key: string = getInstallationKey()): CopilotPermissionMode {
  return decodeCopilotPermissionMode(getCopilotProviderSettings(settings).permissionModesByHost[key]);
}

export function setCopilotPermissionMode(
  settings: Record<string, unknown>,
  mode: CopilotPermissionMode,
  key: string = getInstallationKey(),
): void {
  updateCopilotProviderSettings(settings, {
    permissionModesByHost: { ...getCopilotProviderSettings(settings).permissionModesByHost, [key]: mode },
  });
}

export function projectCopilotModelSettings(settings: Record<string, unknown>): Record<string, unknown> {
  const current = getCopilotProviderSettings(settings);
  const selected = new Set(current.visibleModels);
  return {
    ...getProviderConfig(settings, 'copilot'),
    discoveredModels: getEnabledCopilotModels(current),
    modelAliases: selectModelMetadata(current.modelAliases, selected),
    preferredReasoningByModel: selectModelMetadata(current.preferredReasoningByModel, selected),
    visibleModels: current.visibleModels,
  };
}

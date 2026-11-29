import type { InstallationKey } from '@/core/device/InstallationKey';

import {
  type CopilotResourcesByHost,
  type CopilotResourceSettings,
  normalizeCopilotResourcesByHost,
  normalizeCopilotResourceSettings,
} from './CopilotResourceSettings';

/**
 * This computer's explicit selections and repository-skill opt-outs for this vault.
 *
 * A selection names files and directories that exist on one machine, so it is stored per
 * host and never becomes another computer's explicit selection by syncing the vault.
 * Repository defaults are resolved from the vault's filesystem, not persisted here.
 */
export function getCopilotHostResources(
  config: Readonly<Record<string, unknown>>,
  installationKey: InstallationKey,
): CopilotResourceSettings {
  return normalizeCopilotResourcesByHost(config.resourcesByHost)[installationKey]
    ?? normalizeCopilotResourceSettings(undefined);
}

/** The full by-host map with this host's selection updated and every other one kept. */
export function updateCopilotHostResources(
  config: Readonly<Record<string, unknown>>,
  installationKey: InstallationKey,
  updates: Partial<CopilotResourceSettings>,
): CopilotResourcesByHost {
  const current = normalizeCopilotResourcesByHost(config.resourcesByHost);
  return {
    ...current,
    [installationKey]: normalizeCopilotResourceSettings({
      ...current[installationKey],
      ...updates,
    }),
  };
}

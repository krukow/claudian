import { getInstallationKey } from '@/core/device/InstallationKey';
import { parseEnvironmentVariables } from '@/core/process/env';

import { createCLIPathFingerprintInputs } from '../../../core/providers/cli/CLIPathFingerprintInputs';
import { getRuntimeEnvironmentText } from '../../../core/providers/providerEnvironment';
import { createRuntimeInputFingerprint } from '../../../core/providers/settings/RuntimeInputFingerprint';
import type { ProviderSettingsReconciler } from '../../../core/providers/types';
import { decodeCopilotModelId, encodeCopilotModelId } from '../models';
import { resolveCopilotConfigurableEnvironment } from '../runtime/CopilotRuntimeEnvironment';
import { getCopilotProviderSettings, updateCopilotProviderSettings } from '../settings';

/**
 * Inputs that change which Copilot account, CLI, or data directory a session binds to.
 * A change to any of them invalidates the discovered catalog and every live session.
 *
 * The environment reaches the fingerprint resolved rather than as the text it was typed
 * in, because the runtime it names is started from the resolved form: the allow-list
 * decides which entries exist, case decides which of two spellings is the same variable,
 * and order decides which of them wins. Fingerprinting the text instead would give one
 * identity to two settings that start different CLIs, and two identities to settings that
 * start the same one. The resolved entries are therefore the whole environment input, and
 * no raw text is handed to the fingerprint beside them.
 */
export function computeCopilotEnvironmentHash(settings: Record<string, unknown>): string {
  const providerSettings = getCopilotProviderSettings(settings);
  const cliPathInputs = createCLIPathFingerprintInputs(
    providerSettings.cliPathsByHost[getInstallationKey()],
    providerSettings.cliPath,
  );
  const configuredEnvironment = resolveCopilotConfigurableEnvironment(
    parseEnvironmentVariables(getRuntimeEnvironmentText(settings, 'copilot')),
  );
  return createRuntimeInputFingerprint({
    additionalInputs: {
      ...cliPathInputs,
      configuredEnvironment: JSON.stringify(Object.entries(configuredEnvironment)),
    },
    environmentKeys: [],
    environmentText: '',
  });
}

export const copilotSettingsReconciler: ProviderSettingsReconciler = {
  reconcileModelWithEnvironment(settings) {
    if (!getCopilotProviderSettings(settings).enabled) {
      return { changed: false };
    }

    const environmentHash = computeCopilotEnvironmentHash(settings);
    if (getCopilotProviderSettings(settings).environmentHash === environmentHash) {
      return { changed: false };
    }

    updateCopilotProviderSettings(settings, {
      discoveredModels: [],
      environmentHash,
    });
    return { changed: true };
  },

  normalizeModelVariantSettings(settings): boolean {
    let changed = normalizeSelectionAt(settings, 'model');
    changed = normalizeSelectionAt(settings, 'titleGenerationModel') || changed;

    const savedProviderModel = settings.savedProviderModel;
    if (isRecord(savedProviderModel)) {
      changed = normalizeSelectionAt(savedProviderModel, 'copilot') || changed;
    }
    return changed;
  },
};

function normalizeSelectionAt(settings: Record<string, unknown>, key: string): boolean {
  const current = settings[key];
  if (typeof current !== 'string') {
    return false;
  }

  const rawModelId = decodeCopilotModelId(current.trim());
  if (!rawModelId) {
    return false;
  }

  const normalized = encodeCopilotModelId(rawModelId);
  if (normalized === current) {
    return false;
  }
  settings[key] = normalized;
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

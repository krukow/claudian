import type { ProviderModelPolicy } from '@/core/providers/types';

import { getEnabledCopilotModels } from './config';
import {
  decodeCopilotModelId,
  encodeCopilotModelId,
  formatCopilotReasoningLabel,
  getCopilotReasoningOptions,
  isCopilotModelSelectionId,
  isCopilotReasoningEffort,
  resolveCopilotDefaultReasoningEffort,
} from './models';
import { getCopilotProviderSettings, updateCopilotProviderSettings } from './settings';

function enabledModel(model: string, settings: Record<string, unknown>) {
  const rawId = decodeCopilotModelId(model);
  return getEnabledCopilotModels(getCopilotProviderSettings(settings)).find(model => model.rawId === rawId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export const copilotModelPolicy: ProviderModelPolicy = {
  getModelOptions(settings) {
    const config = getCopilotProviderSettings(settings);
    return getEnabledCopilotModels(config).map(model => ({
      value: encodeCopilotModelId(model.rawId),
      label: Object.hasOwn(config.modelAliases, model.rawId) ? config.modelAliases[model.rawId] : model.displayName,
      ...(model.description ? { description: model.description } : {}),
    }));
  },
  getDefaultModel(settings) {
    return this.getModelOptions(settings)[0]?.value ?? null;
  },
  ownsModel: isCopilotModelSelectionId,
  supportsReasoningEffort(model, settings) {
    return getCopilotReasoningOptions(enabledModel(model, settings)).length !== 0;
  },
  getReasoningOptions(model, settings) {
    return getCopilotReasoningOptions(enabledModel(model, settings)).map(value => ({
      label: formatCopilotReasoningLabel(value), value,
    }));
  },
  getDefaultReasoningValue(model, settings) {
    const rawId = decodeCopilotModelId(model);
    if (!rawId) return '';
    return resolveCopilotDefaultReasoningEffort(
      enabledModel(model, settings), getCopilotProviderSettings(settings).preferredReasoningByModel[rawId],
    ) ?? '';
  },
  isDefaultModel: () => false,
  applyModelDefaults(model, settings) {
    if (!isRecord(settings) || !isCopilotModelSelectionId(model)) return;
    settings.model = this.normalizeModelVariant(model, settings);
    this.applyModelProjectionDefaults?.(model, settings);
  },
  applyModelProjectionDefaults(model, settings) {
    if (!isRecord(settings)) return;
    if (isRecord(settings.savedProviderEffort)) delete settings.savedProviderEffort.copilot;
    if (isCopilotModelSelectionId(model)) settings.effortLevel = this.getDefaultReasoningValue(model, settings);
    else delete settings.effortLevel;
  },
  applyReasoningSelection(model, value, settings) {
    if (!isRecord(settings)) return;
    const rawId = decodeCopilotModelId(model);
    if (!rawId) return;
    const preferred = new Map(Object.entries(getCopilotProviderSettings(settings).preferredReasoningByModel));
    if (isCopilotReasoningEffort(value) && getCopilotReasoningOptions(enabledModel(model, settings)).includes(value)) {
      preferred.set(rawId, value);
    } else {
      preferred.delete(rawId);
    }
    updateCopilotProviderSettings(settings, { preferredReasoningByModel: Object.fromEntries(preferred) });
  },
  normalizeModelVariant(model) {
    const rawId = decodeCopilotModelId(model);
    return rawId ? encodeCopilotModelId(rawId) : model;
  },
};

import type { ProviderModelCatalog } from '../../core/providers/models/ProviderModelCatalog';
import type { ProviderId } from '../../core/providers/types';
import { t } from '../../i18n/i18n';
import { type ProviderModelPickerController, renderProviderModelPicker } from './ProviderModelPicker';

export function renderProviderModelsSection(
  container: HTMLElement,
  providerId: ProviderId,
  providerName: string,
  catalog: ProviderModelCatalog,
  onUpdate?: () => void,
  emptyCatalogText?: string,
): ProviderModelPickerController {
  const status = container.createDiv({ attr: { role: 'status', 'aria-live': 'polite' } });
  const view = container.ownerDocument.defaultView;
  const loadingText = t('settings.modelPicker.loadingCatalog', { provider: providerName });
  const emptyText = emptyCatalogText ?? t('settings.modelPicker.emptyCatalog', { provider: providerName });
  let releasePaint: (() => void) | undefined;
  const beforeDiscover = (signal: AbortSignal): Promise<void> => {
    const document = container.ownerDocument;
    if (!view?.requestAnimationFrame || document.hidden || signal.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        view.cancelAnimationFrame(frame);
        document.removeEventListener('visibilitychange', finish);
        signal.removeEventListener('abort', finish);
        releasePaint = undefined;
        resolve();
      };
      // The first frame runs before paint. Use the initiating window even in a popout.
      let frame = view.requestAnimationFrame(() => { frame = view.requestAnimationFrame(finish); });
      signal.addEventListener('abort', finish, { once: true });
      document.addEventListener('visibilitychange', finish, { once: true });
      releasePaint = finish;
    });
  };
  const updateStatus = () => {
    const snapshot = catalog.getSnapshot();
    let text = '';
    if (snapshot.status === 'loading') text = loadingText;
    else if (snapshot.error) text = snapshot.error;
    else if (snapshot.stale) text = t('settings.modelPicker.stale', { provider: providerName });
    else if (snapshot.status === 'ready') {
      text = snapshot.discoveredCount === 0 ? emptyText : t('settings.modelPicker.available', { count: snapshot.discoveredCount });
    }
    status.toggleClass('claudian-provider-model-picker-announcement', snapshot.status === 'loading'
      || (snapshot.status === 'ready' && !snapshot.stale && (snapshot.discoveredCount > 0 || !emptyCatalogText)));
    if (text !== status.textContent) status.setText(text);
  };
  const picker = renderProviderModelPicker({
    container,
    providerName,
    modifier: providerId,
    getState: () => catalog.getSnapshot(),
    emptyCatalogText: emptyCatalogText ? '' : t('settings.modelPicker.emptyCatalog', { provider: providerName }),
    loadingCatalogText: loadingText,
    async loadCatalog(force) {
      await catalog.refresh({ force, beforeDiscover: force ? beforeDiscover : undefined });
    },
    onSelectionChange: change => catalog.changeSelection(change),
    onAliasChange: (modelId, alias) => catalog.setAlias(modelId, alias),
  });
  const refresh = () => {
    updateStatus();
    picker.refresh();
    onUpdate?.();
  };
  const unsubscribe = catalog.observe(refresh);
  refresh();
  return {
    refresh,
    dispose() {
      releasePaint?.();
      unsubscribe();
      picker.dispose();
    },
  };
}

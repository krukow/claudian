import type { TabRuntimeConstructionContext } from '@/features/chat/tabs/runtime/TabRuntimeConstruction';
import {
  cancelSelectedDestinationTurn,
  handleComposerMenuKeydown,
  hasCancellableSelectedWork,
  sendTabInputMessageFromEnterKey,
  sendTabInputMessageFromExplicitEnterShortcut,
} from '@/features/chat/tabs/TabInputEvents';
import type { AssembledTabRuntime } from '@/features/chat/tabs/types';
import { t } from '@/i18n/i18n';

export function buildTabRuntimeInputBindings(
  tab: AssembledTabRuntime,
  options: TabRuntimeConstructionContext,
): void {
  const { controllers, dom, ui } = tab;
  const { plugin } = options;
  const { stopButton } = ui;
  const toolbar = stopButton.parentElement!;
  const refreshStop = (): void => {
    const side = controllers.sideChatController;
    const visible = hasCancellableSelectedWork(tab);
    const sideTarget = side.destination === 'side' ? side.runtime : null;
    const stopping = visible && (sideTarget
      ? sideTarget.isStopping
      : tab.state.isStreaming && tab.state.cancelRequested);
    // An inline question or approval replaces the input box, including its toolbar.
    const parent = (sideTarget?.state ?? tab.state).requiresAction ? dom.inputComposerEl : toolbar;
    if (stopButton.parentElement !== parent) parent.appendChild(stopButton);
    if (stopButton.hidden === !visible && stopButton.disabled === stopping) return;
    stopButton.hidden = !visible;
    stopButton.disabled = stopping;
    stopButton.textContent = t(stopping ? 'chat.responseControl.stopping' : 'chat.responseControl.stop');
  };
  refreshStop();
  const unsubscribe = tab.session.runtime.subscribe(refreshStop);
  const stop = () => { if (options.isRuntimeLive(tab)) cancelSelectedDestinationTurn(tab); };
  stopButton.addEventListener('click', stop);
  options.registerCleanup('tab stop control', () => {
    stopButton.removeEventListener('click', stop);
    unsubscribe();
  });

  const keydownHandler = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && event.defaultPrevented) return;
    if ((event.target as HTMLElement | null)?.closest?.('button, a')) return;
    if (!options.isRuntimeLive(tab)) return;
    if (sendTabInputMessageFromExplicitEnterShortcut(tab, plugin.settings, event)) {
      return;
    }

    if (handleComposerMenuKeydown(tab, event)) return;

    if (event.key === 'Escape' && !event.isComposing) {
      if (cancelSelectedDestinationTurn(tab)) {
        event.preventDefault();
        return;
      }
    }

    if (sendTabInputMessageFromEnterKey(tab, plugin.settings, event)) {
      return;
    }
  };
  dom.inputEl.addEventListener('keydown', keydownHandler, true);
  options.registerCleanup(
    'tab input keydown binding',
    () => dom.inputEl.removeEventListener('keydown', keydownHandler, true),
  );

  const inputHandler = () => {
    tab.session.claimUserOwnership();
    controllers.sideChatController.handleComposerInput();
    ui.composerDropdown.handleInputChange();
  };
  dom.inputEl.addEventListener('input', inputHandler);
  options.registerCleanup(
    'tab input change binding',
    () => dom.inputEl.removeEventListener('input', inputHandler),
  );

  const composerFocusOut = (event: FocusEvent) => {
    const target = event.relatedTarget as Node | null;
    if (target && dom.inputComposerEl.contains(target)) return;
    controllers.conversationController.cancelBranchDraft();
  };
  dom.inputComposerEl.addEventListener('focusout', composerFocusOut);
  options.registerCleanup('tab branch draft focus binding', () => {
    dom.inputComposerEl.removeEventListener('focusout', composerFocusOut);
  });

  // The transcript's follow owner interprets navigation; geometry-only scroll events cannot override it.
  ui.navigationSidebar.setOnScrollIntent(intent => tab.renderer.follow.setNavigationIntent(intent));
  options.registerCleanup('tab scroll navigation binding', () => {
    ui.navigationSidebar.setOnScrollIntent(null);
  });
}

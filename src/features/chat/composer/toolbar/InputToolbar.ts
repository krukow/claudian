import { ContextUsageMeter } from '@/features/chat/composer/toolbar/ContextUsageMeter';
import { PermissionToggle } from '@/features/chat/composer/toolbar/PermissionToggle';
import { ServiceTierToggle } from '@/features/chat/composer/toolbar/ServiceTierToggle';
import type { ToolbarCallbacks } from '@/features/chat/composer/toolbar/types';
import { t } from '@/i18n/i18n';
import { EffortSelector } from '@/shared/toolbar/EffortSelector';
import { ModelSelector } from '@/shared/toolbar/ModelSelector';
import { ToolbarMenuGroup, type ToolbarMenus } from '@/shared/toolbar/ToolbarMenu';

export function createInputToolbar(
  parentEl: HTMLElement,
  callbacks: ToolbarCallbacks,
): {
  modelSelector: ModelSelector;
  effortSelector: EffortSelector;
  contextUsageMeter: ContextUsageMeter;
  menus: ToolbarMenus;
  permissionToggle: PermissionToggle;
  serviceTierToggle: ServiceTierToggle;
  stopButton: HTMLButtonElement;
} {
  const menuGroup = new ToolbarMenuGroup();
  const modelSelector = new ModelSelector(parentEl, callbacks, menuGroup);
  // The read-only context gauge sits right after the model picker.
  const contextUsageMeter = new ContextUsageMeter(parentEl);
  const effortSelector = new EffortSelector(modelSelector, callbacks);
  const serviceTierToggle = new ServiceTierToggle(modelSelector, callbacks);
  // CSS pushes permission and the response control to the toolbar's far end.
  const permissionToggle = new PermissionToggle(parentEl, callbacks, menuGroup);
  const stopButton = parentEl.createEl('button', {
    cls: 'claudian-stop-response',
    text: t('chat.responseControl.stop'),
    attr: {
      type: 'button', 'aria-label': t('chat.responseControl.label'), 'aria-keyshortcuts': 'Escape',
      title: `${t('chat.responseControl.label')} (Esc)`, hidden: '',
    },
  });

  return {
    modelSelector,
    effortSelector,
    serviceTierToggle,
    contextUsageMeter,
    menus: menuGroup,
    permissionToggle,
    stopButton,
  };
}

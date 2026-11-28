import type { ProviderHost } from '@/core/providers/ProviderHost';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import type { ProviderSettingsTabRenderer,ProviderSettingsTabRenderHandle } from '@/core/providers/types';
import type { ClaudianSettings } from '@/core/types';
import { t } from '@/i18n/i18n';
import { AccessibleSetting } from '@/shared/settings/AccessibleSetting';
import { renderEnvironmentSettingsSection } from '@/shared/settings/EnvironmentSettingsSection';
import { renderHostnameCLIPathSetting } from '@/shared/settings/HostnameCLIPathSetting';
import { renderProviderEnablementSetting } from '@/shared/settings/ProviderEnablementSetting';
import { renderLastEnabledProviderWarning, renderProviderModelEnablementWarning } from '@/shared/settings/ProviderModelEnablementWarning';
import { renderProviderModelsSection } from '@/shared/settings/ProviderModelsSection';

import type { CopilotWorkspaceServices } from '../app/CopilotWorkspaceServices';
import { COPILOT_CONFIGURABLE_ENVIRONMENT_KEYS } from '../runtime/CopilotRuntimeEnvironment';
import { getCopilotProviderSettings, getEnabledCopilotModels, updateCopilotProviderSettings } from '../settings';
import { CopilotConnectionModal } from './CopilotConnectionModal';
import { renderCopilotPermissionSettings } from './CopilotPermissionSettings';
import { createCopilotResourceSettingsRenderer } from './CopilotResourceSettingsSection';

const COPILOT_PROVIDER_ID = 'copilot' as const;

export function createCopilotSettingsTabRenderer(
  workspace: Pick<CopilotWorkspaceServices, 'connection' | 'cliResolver' | 'modelCatalog' | 'mcpReadiness' | 'mcpSignIn' | 'commandLoader'>,
  host: ProviderHost,
): ProviderSettingsTabRenderer & { dispose(): Promise<void> } {
  const resources = createCopilotResourceSettingsRenderer(host, workspace);
  let active: ProviderSettingsTabRenderHandle | undefined;
  return {
    render(container, context) {
      active?.dispose();
      const settingsBag = context.plugin.settings;
      const installationKey = context.plugin.storage.installationKey;
      let disposed = false;
      let connectionModal: CopilotConnectionModal | null = null;

      new AccessibleSetting(container)
        .setName(t('settings.copilot.connect'))
        .setDesc('Sign in with GitHub in your browser, discover your models, and choose one to start. No terminal commands are needed.')
        .addButton(button => {
          button.setButtonText(t('settings.copilot.connect'));
          button.buttonEl.setAttribute('type', 'button');
          button.onClick(() => {
            if (disposed || connectionModal) return;
            connectionModal = new CopilotConnectionModal(context.plugin.app, workspace.connection, () => {
              context.notifyProviderModelOptionsChanged(COPILOT_PROVIDER_ID);
              if (!disposed) {
                enablement.toggle.setValue(getCopilotProviderSettings(settingsBag).enabled);
                modelPicker.refresh();
              }
            });
            connectionModal.setCloseCallback(() => { connectionModal = null; }).open();
          });
        });

      const enablement = renderProviderEnablementSetting({
        container,
        description: 'Make the Copilot models you select available in Claudian.',
        getValue: () => getCopilotProviderSettings(settingsBag).enabled,
        name: t('settings.providerEnablement.name', { provider: 'Copilot' }),
        onChange: async (enabled) => {
          if (enabled === getCopilotProviderSettings(settingsBag).enabled) return;
          if (!ProviderSettingsCoordinator.canApplyProviderEnablement(
            settingsBag,
            COPILOT_PROVIDER_ID,
            enabled,
          )) {
            lastProviderWarning.showFor();
            return;
          }

          let accepted = true;
          await context.plugin.runProviderExecutionTransition(
            [COPILOT_PROVIDER_ID],
            async () => context.plugin.mutateSettings((settings) => {
              accepted = ProviderSettingsCoordinator.applyProviderEnablement(
                settings,
                COPILOT_PROVIDER_ID,
                enabled,
              );
            }),
          );
          if (accepted) {
            lastProviderWarning.hide();
          } else {
            lastProviderWarning.showFor();
          }
          modelWarning.context.notifyProviderModelOptionsChanged(COPILOT_PROVIDER_ID);
        },
      });

      const lastProviderWarning = renderLastEnabledProviderWarning(container);

      const modelWarning = renderProviderModelEnablementWarning(container, context, {
        getHasEnabledModels: () => (
          getEnabledCopilotModels(getCopilotProviderSettings(settingsBag)).length > 0
        ),
        getIsEnabled: () => getCopilotProviderSettings(settingsBag).enabled,
        providerId: COPILOT_PROVIDER_ID,
        providerName: 'Copilot',
      });

      renderHostnameCLIPathSetting({
        container,
        description: 'Optional absolute path to the Copilot CLI for this computer. Leave empty to look for `copilot` on this computer\'s own PATH; a PATH entry set under Environment below is never used to find or run the CLI. Claudian never bundles or downloads the CLI.',
        getValue: () => {
          const current = getCopilotProviderSettings(settingsBag);
          return current.cliPathsByHost[installationKey] ?? current.cliPath;
        },
        name: 'CLI path',
        onChange: async (value) => {
          const mutation = (settings: ClaudianSettings): void => {
            const cliPathsByHost = { ...getCopilotProviderSettings(settings).cliPathsByHost };
            if (value) cliPathsByHost[installationKey] = value;
            else delete cliPathsByHost[installationKey];
            updateCopilotProviderSettings(settings, {
              cliPath: '',
              cliPathsByHost,
              discoveredModels: [],
            });
          };
          await context.plugin.applyProviderRuntimeSettings(
            [COPILOT_PROVIDER_ID],
            mutation,
            () => workspace.cliResolver.reset(),
          );
          modelWarning.context.notifyProviderModelOptionsChanged(COPILOT_PROVIDER_ID);
        },
        placeholder: process.platform === 'win32'
          ? 'C:\\Users\\you\\AppData\\Roaming\\npm\\copilot.exe'
          : '/usr/local/bin/copilot',
      });

      new AccessibleSetting(container).setName('Models').setHeading();
      const modelPicker = renderProviderModelsSection(
        container, COPILOT_PROVIDER_ID, 'Copilot', workspace.modelCatalog,
        () => modelWarning.refresh(),
        'No Copilot models discovered yet. Use Connect Copilot above to sign in and choose a model.',
      );

      renderCopilotPermissionSettings(container, context);
      const disposeResources = resources.render(container);

      renderEnvironmentSettingsSection({
        container,
        desc: 'Environment variables passed only to Copilot. Claudian forwards a minimal '
          + 'host environment plus these entries, and accepts only '
          + `${[...COPILOT_CONFIGURABLE_ENVIRONMENT_KEYS].sort().join(', ')} — every other `
          + 'entry is ignored, including PATH, the proxy and certificate settings, and the '
          + 'CLI switches that would let it act without asking. Where the CLI connects and '
          + "which certificates it trusts come from this computer's own environment, "
          + 'because a vault syncs and can be shared. PATH and COPILOT_HOME are managed by '
          + "Claudian: PATH comes from this computer's own environment and the resolved "
          + 'CLI, and COPILOT_HOME points outside the vault. Use Connect Copilot above to sign in. These entries are stored in '
          + 'plain text in .claudian/claudian-settings.json, so never put a token or an API '
          + 'key here.',
        heading: 'Environment',
        name: 'Copilot environment variables',
        placeholder: 'LANG=en_US.UTF-8',
        plugin: context.plugin,
        scope: 'provider:copilot',
      });
      active = {
        refresh: () => modelPicker.refresh(),
        dispose() {
          if (disposed) return;
          disposed = true;
          active = undefined;
          connectionModal?.close();
          lastProviderWarning.hide();
          modelPicker.dispose();
          disposeResources();
        },
      };
      return active;
    },
    async dispose() {
      active?.dispose();
      await resources.drain();
    },
  };
}

import { ProviderTransitionFence } from '@/core/providers/metadata/ProviderTransitionFence';
import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import type { SlashCommand } from '@/core/types';
import { SerialQueue } from '@/utils/SerialQueue';

import { getEnabledCopilotModels, readCopilotConfig } from '../config';
import { getCopilotHostResources } from '../resources/CopilotHostResources';
import { resolveCopilotSelectedResources } from '../resources/CopilotResourceResolver';
import { CopilotClientFactory } from '../sdk/CopilotClientFactory';
import { copilotNativeSilenceError, settleNativeWithin } from '../sdk/CopilotNativeBudget';
import { copilotConfigurationError } from '../sdk/CopilotRuntimeError';
import type { CopilotSdkClient, CopilotSDKRuntime } from '../sdk/CopilotSDKPort';

export interface CopilotCommandMetadataProbeOptions {
  readonly clientFactory?: CopilotClientFactory;
  readonly runtime?: CopilotSDKRuntime;
}

/**
 * Lists the commands the selected skills register, on a runtime of its own.
 *
 * The chat session cannot answer this: it exists only while a conversation is open, and
 * asking it would tie a settings-time listing to whichever turn happens to be running.
 * So a client and a session are started for the listing and released again, and the
 * native session this created is deleted — it is Claudian's own lease, not user history.
 *
 * The probe session carries the selected skills and nothing else: no MCP server, and no
 * tool at all, because listing commands never runs one.
 */
export class CopilotCommandMetadataProbe {
  private readonly clientFactory: CopilotClientFactory;
  private readonly admission = new ProviderTransitionFence();
  private readonly queue = new SerialQueue();
  private readonly releaseFailures: unknown[] = [];

  constructor(
    private readonly host: ProviderRuntimeHost,
    options: CopilotCommandMetadataProbeOptions = {},
  ) {
    this.clientFactory = options.clientFactory ?? new CopilotClientFactory(host, {
      ...(options.runtime ? { runtime: options.runtime } : {}),
    });
  }

  async load(signal?: AbortSignal): Promise<SlashCommand[]> {
    if (this.admission.isUnavailable() && !await this.admission.waitUntilAvailable(signal)) {
      throw new Error('Copilot command discovery is disposed.');
    }
    return this.queue.run(() => this.loadCommands(signal));
  }

  beginTransition(): Promise<void> {
    this.admission.beginTransition();
    return this.drain();
  }

  endTransition(): void {
    this.releaseFailures.length = 0;
    this.admission.endTransition();
  }

  dispose(): Promise<void> {
    this.admission.dispose();
    return this.drain();
  }

  private async drain(): Promise<void> {
    await this.queue.settled();
    if (this.releaseFailures.length) {
      throw new AggregateError([...this.releaseFailures], 'Could not release Copilot skill metadata resources.');
    }
  }

  private checkAdmission(signal?: AbortSignal): void {
    if (this.admission.isUnavailable()) throw new Error('Copilot command discovery is changing or disposed.');
    signal?.throwIfAborted();
  }

  private async loadCommands(signal?: AbortSignal): Promise<SlashCommand[]> {
    this.checkAdmission(signal);
    if (!readCopilotConfig(this.host.config).enabled) return [];
    const vaultDirectory = this.host.workingDirectory;
    const resolution = await resolveCopilotSelectedResources(
      { ...getCopilotHostResources(this.host.config, this.host.storage.installationKey), selectedMcpServers: [] },
      vaultDirectory ?? undefined,
    );
    if (resolution.problems.length > 0) {
      throw copilotConfigurationError(resolution.problems.join('\n'));
    }
    const skillDirectories = resolution.resources?.skillDirectories ?? [];
    if (skillDirectories.length === 0) {
      return [];
    }
    signal?.throwIfAborted();

    const [model] = getEnabledCopilotModels(readCopilotConfig(this.host.config));
    if (!model) {
      throw copilotConfigurationError(
        'Enable a Copilot model before loading the skills it can run.',
      );
    }
    const workingDirectory = vaultDirectory ?? process.cwd();
    const identity = await this.clientFactory.resolveIdentity(workingDirectory);
    this.checkAdmission(signal);
    const client = await this.clientFactory.createClient(identity);
    let commands: SlashCommand[] = [];
    const failures: unknown[] = [];
    try {
      this.checkAdmission(signal);
      commands = await this.listThroughSession(
        client,
        skillDirectories,
        model.rawId,
        workingDirectory,
        signal,
      );
    } catch (error) {
      failures.push(error);
    }
    try {
      await client.stop();
    } catch (error) {
      failures.push(error);
      if (this.admission.isUnavailable()) this.releaseFailures.push(error);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'Copilot skill discovery and shutdown failed.');
    return commands;
  }

  private async listThroughSession(
    client: CopilotSdkClient,
    skillDirectories: readonly string[],
    model: string,
    workingDirectory: string,
    signal?: AbortSignal,
  ): Promise<SlashCommand[]> {
    const session = await client.createSession({
      availableTools: [],
      lifecycle: 'ephemeral',
      model,
      onEvent: () => {},
      onPermissionRequest: async () => ({
        feedback: 'Claudian is listing skills and runs no tool.',
        kind: 'reject',
      }),
      onUserInputRequest: async () => ({ answer: '', wasFreeform: true }),
      resources: { mcpServers: {}, skillDirectories },
      systemMessage: { content: 'Listing Copilot skills.', mode: 'replace' },
      workingDirectory,
    });
    const failures: unknown[] = [];
    let commands: readonly SlashCommand[] = [];
    try {
      signal?.throwIfAborted();
      const listed = await session.listSkillCommands();
      signal?.throwIfAborted();
      commands = listed.map(command => ({
        ...(command.argumentHint ? { argumentHint: command.argumentHint } : {}),
        ...(command.description ? { description: command.description } : {}),
        content: '',
        id: `copilot-skill-${command.name}`,
        kind: 'skill' as const,
        name: command.name,
        source: 'sdk' as const,
        userInvocable: true,
      }));
    } catch (error) {
      failures.push(error);
    }
    for (const [step, release] of [
      ['disconnecting the skill metadata session', () => session.disconnect()],
      ['deleting the skill metadata session', async () => {
        await client.deleteSession(session.sessionId);
      }],
    ] as const) {
      const outcome = await settleNativeWithin(release());
      if (outcome.kind !== 'settled') {
        const error = outcome.kind === 'rejected' ? outcome.error : copilotNativeSilenceError(step);
        failures.push(error);
        if (this.admission.isUnavailable()) this.releaseFailures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Could not complete the Copilot skill metadata session.');
    }
    return [...commands];
  }
}

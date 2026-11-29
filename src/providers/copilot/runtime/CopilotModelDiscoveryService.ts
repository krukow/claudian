import type { ProviderRuntimeHost } from '@/core/providers/ProviderRuntimeHost';
import { toAbortError } from '@/utils/abort';

import {
  type CopilotDiscoveredModel,
  normalizeCopilotDiscoveredModels,
} from '../models';
import { CopilotClientFactory } from '../sdk/CopilotClientFactory';
import { CopilotClientReleaseError } from '../sdk/CopilotClientReleaseError';
import { acquireNativeWithin, copilotNativeSilenceError } from '../sdk/CopilotNativeBudget';
import { describeError, toCopilotRuntimeError } from '../sdk/CopilotRuntimeError';
import type {
  CopilotSdkClient,
  CopilotSdkModel,
  CopilotSDKRuntime,
} from '../sdk/CopilotSDKPort';

export type CopilotModelDiscoveryResult =
  | { readonly kind: 'loaded'; readonly models: CopilotDiscoveredModel[] }
  | { readonly kind: 'failed'; readonly message: string };

export interface CopilotModelDiscoveryServiceOptions {
  readonly runtime?: CopilotSDKRuntime;
}

/**
 * Discovers the models the signed-in account may use.
 *
 * Discovery owns its own short-lived client so it never contends with, or outlives, a
 * chat session. Models the account's policy disables are dropped, because an enabled
 * model in settings must be one the user can actually select.
 */
export class CopilotModelDiscoveryService {
  private readonly clientFactory: CopilotClientFactory;

  constructor(
    private readonly host: ProviderRuntimeHost,
    options: CopilotModelDiscoveryServiceOptions = {},
  ) {
    this.clientFactory = new CopilotClientFactory(host, {
      ...(options.runtime ? { runtime: options.runtime } : {}),
    });
  }

  async discoverModels(signal?: AbortSignal): Promise<CopilotModelDiscoveryResult> {
    const workingDirectory = this.host.workingDirectory ?? process.cwd();
    let identity;
    try {
      identity = await readUntilAborted(() => this.clientFactory.resolveIdentity(workingDirectory), signal);
      signal?.throwIfAborted();
    } catch (error) {
      return { kind: 'failed', message: describeError(error) };
    }

    let client;
    try {
      // Acquisition owns a CLI, unlike the identity lookup. Never abandon its late client.
      client = await this.clientFactory.createClient(identity);
    } catch (error) {
      if (signal?.aborted && error instanceof CopilotClientReleaseError) throw error;
      return { kind: 'failed', message: describeError(error) };
    }

    let result: CopilotModelDiscoveryResult;
    try {
      const models = await this.listModels(client, signal);
      result = {
        kind: 'loaded',
        models: normalizeCopilotDiscoveredModels(
          models.filter(isSelectableModel).map(toDiscoveredModelInput),
        ),
      };
    } catch (error) {
      result = { kind: 'failed', message: describeError(error) };
    }
    try {
      await client.stop('discard');
    } catch (error) {
      // A transition needs proof of release. An ordinary refresh retains the native catalog.
      if (signal?.aborted) throw error;
    }
    return signal?.aborted ? { kind: 'failed', message: describeError(signal.reason) } : result;
  }

  /**
   * Reads the catalog under the shared native release budget.
   *
   * The probe holds the Discover button open until it returns, so a CLI that goes silent
   * on the catalog must not hold it open for as long as it stays silent. Silence is
   * reported as the transport failure it is and the probe's client is shut down either
   * way, so a failed discovery never leaves a CLI running behind it.
   */
  private async listModels(client: CopilotSdkClient, signal?: AbortSignal): Promise<readonly CopilotSdkModel[]> {
    const outcome = await acquireNativeWithin(readUntilAborted(() => client.listModels(), signal));
    switch (outcome.kind) {
      case 'settled':
        return outcome.value;
      case 'rejected':
        throw toCopilotRuntimeError(outcome.error, 'provider');
      case 'timed-out':
        throw copilotNativeSilenceError('listing the Copilot models');
    }
  }
}

/** Only for reads with no acquired resource to hand back; their late answers can be discarded. */
async function readUntilAborted<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return read();
  signal.throwIfAborted();
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(toAbortError(signal, 'Copilot model discovery cancelled.'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([read(), cancelled]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function isSelectableModel(model: CopilotSdkModel): boolean {
  return model.policy?.state !== 'disabled';
}

function toDiscoveredModelInput(model: CopilotSdkModel): Record<string, unknown> {
  return {
    defaultReasoningEffort: model.defaultReasoningEffort,
    id: model.id,
    maxContextWindowTokens: model.capabilities?.limits?.max_context_window_tokens,
    name: model.name,
    supportedReasoningEfforts: model.capabilities?.supports?.reasoningEffort ? (model.supportedReasoningEfforts ?? []) : [],
    supportsVision: model.capabilities?.supports?.vision === true,
  };
}

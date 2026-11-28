import type {
  ProviderExecutionBackend,
  ProviderExecutionSession,
  ProviderSessionConfig,
} from '../../../core/execution';
import type { ProviderRuntimeHost } from '../../../core/providers/ProviderRuntimeHost';
import { CopilotClientFactory } from '../sdk/CopilotClientFactory';
import type { CopilotSdkRuntime } from '../sdk/CopilotSdkPort';
import { CopilotExecutionSession } from './CopilotExecutionSession';

export interface CopilotExecutionBackendOptions {
  /** Injected in tests so the SDK and the `copilot` CLI stay the only mocked boundary. */
  readonly runtime?: CopilotSdkRuntime;
}

export class CopilotExecutionBackend implements ProviderExecutionBackend {
  readonly providerId = 'copilot' as const;
  private readonly clientFactory: CopilotClientFactory;

  constructor(
    private readonly host: ProviderRuntimeHost,
    options: CopilotExecutionBackendOptions = {},
  ) {
    this.clientFactory = new CopilotClientFactory(host, {
      ...(options.runtime ? { runtime: options.runtime } : {}),
    });
  }

  createSession(config: ProviderSessionConfig): ProviderExecutionSession {
    return new CopilotExecutionSession(this.host, config, {
      clientFactory: this.clientFactory,
    });
  }
}

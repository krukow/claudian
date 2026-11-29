import { CopilotRuntimeError, describeError } from './CopilotRuntimeError';
import type { CopilotSdkClient } from './CopilotSDKPort';

/** Acquisition failed and neither native release path confirmed that its CLI exited. */
export class CopilotClientReleaseError extends CopilotRuntimeError {
  constructor(acquisition: CopilotRuntimeError, release: unknown) {
    const releaseFailures: unknown[] = release instanceof AggregateError ? release.errors : [release];
    const errors = [acquisition, ...releaseFailures];
    super(acquisition.category, errors.map(describeError).join('; '), { cause: new AggregateError(errors) });
  }
}

export async function rejectCopilotClientAcquisition(client: CopilotSdkClient, failure: CopilotRuntimeError): Promise<never> {
  try {
    await client.stop('discard');
  } catch (release) {
    throw new CopilotClientReleaseError(failure, release);
  }
  throw failure;
}

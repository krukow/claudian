import * as path from 'node:path';

import type { CopilotPermissionMode } from '../config';
import type { CopilotReasoningEffort } from '../models';
import { isAbsoluteCopilotPath } from '../runtime/CopilotAbsolutePath';
import { canonicalizeCopilotHostPath } from '../runtime/CopilotCanonicalPath';
import {
  acquireNativeWithin,
  copilotNativeSilenceError,
  NATIVE_OPERATION_TIMEOUT_MS,
  NATIVE_OPERATION_TIMEOUT_SECONDS,
  NATIVE_STARTUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_SECONDS,
  settleNativeWithin,
} from './CopilotNativeBudget';
import {
  copilotAuthenticationError,
  copilotConfigurationError,
  copilotMissingSessionError,
  CopilotRuntimeError,
  describeError,
  toCopilotRuntimeError,
  toCopilotSendError,
} from './CopilotRuntimeError';
import type * as copilotSdkModule from './copilotSdkModule';
import type {
  CopilotClientOptions,
  CopilotSession,
  SessionOptionsBase,
} from './copilotSdkModule';
import type {
  CopilotMcpReadiness,
  CopilotSdkClient,
  CopilotSdkClientOptions,
  CopilotSdkEvent,
  CopilotSdkPermissionPrompt,
  CopilotSdkPermissionResult,
  CopilotSdkRuntime,
  CopilotSdkSession,
  CopilotSdkSessionConfig,
  CopilotSdkSessionDeletion,
  CopilotSdkSessionResources,
  CopilotSdkSkillCommand,
  CopilotSdkSkillInvocation,
  CopilotSdkSystemMessage,
} from './CopilotSdkPort';

type CopilotSdkModule = typeof copilotSdkModule;

let sdkModulePromise: Promise<CopilotSdkModule> | null = null;

/**
 * Deferred so importing the Copilot provider does not pull the SDK's JSON-RPC and
 * process-spawn graph into plugin startup. The first client creation pays for it.
 */
function loadCopilotSdk(): Promise<CopilotSdkModule> {
  sdkModulePromise ??= import('./copilotSdkModule');
  return sdkModulePromise;
}

/**
 * The single place `@microsoft/copilot-sdk` is constructed.
 *
 * The client runs in the SDK's `coding-agent` mode, because that is the only
 * mode which leaves the CLI able to reach its own credential store. `mode: 'empty'` writes
 * `COPILOT_DISABLE_KEYTAR=1` into the environment the CLI is spawned with — after the
 * caller's own environment, so nothing can take it back out — and a CLI that cannot open
 * its keychain reports itself signed out however recently the user signed in. Claudian
 * owns no GitHub credential and offers nowhere to keep one, so the CLI's own sign-in is
 * the only thing that can answer the auth gate: no token is handed to the SDK, and the
 * `gh` CLI is not a fallback Claudian promises.
 *
 * What empty mode used to supply is therefore supplied here instead. Every capability
 * Claudian does not support is stated on each session rather than defaulted: session
 * telemetry, the shared embedding cache and its retrieval, MCP servers and apps,
 * remote sessions and remote export, the built-in session
 * store, host git operations, long-term memory, infinite sessions, scheduling, skills,
 * file hooks, plugin directories, custom instructions and their on-demand discovery,
 * runtime configuration discovery, experimental features, the commit co-author trailer,
 * and the runtime's own description of the host it is running on. The CLI is always the
 * user-installed executable passed as an absolute path.
 *
 * A session's installed plugins are the one thing that cannot be stated: the SDK exposes
 * them only through the patch it sends in empty mode. They are read from the runtime's
 * `COPILOT_HOME`, which is why {@link CopilotSdkClientOptions.baseDirectory} must be a
 * per-vault directory of Claudian's own and is checked before a CLI is started.
 *
 * The start is bounded here rather than by the caller, because it is the one native call
 * made while the raw SDK client is still private to this module. A caller was handed
 * nothing it could stop, so a start that never answers is ended here and the CLI it
 * spawned is killed; no client is ever returned once that has happened.
 *
 * Opening a session is bounded here for a related reason: ending the CLI that went silent
 * on one is something only the module that owns the client can do, so the layer above is
 * given a bounded call and a terminated process rather than an unbounded request it would
 * have to wrap a deadline around and could not clean up after.
 *
 * Resuming can replay a long transcript on a fresh CLI. It gets the startup budget,
 * independently of the shorter deadline for creating an empty session or releasing one.
 */
export const copilotSdkRuntime: CopilotSdkRuntime = {
  async createClient(options: CopilotSdkClientOptions): Promise<CopilotSdkClient> {
    if (!isAbsoluteCopilotPath(options.baseDirectory)) {
      throw copilotConfigurationError(
        'The Copilot CLI was given no usable data directory of its own. `COPILOT_HOME` '
        + 'must name an absolute per-vault directory: an empty one leaves it unset, so '
        + 'the CLI writes this vault\'s agent state into the user\'s shared '
        + '`~/.copilot` and reads that install\'s plugins and configuration, and a '
        + 'relative one is resolved against the vault the CLI is spawned in, so that '
        + 'state lands inside the notes it is meant to stay out of.',
      );
    }

    const { CopilotClient, RuntimeConnection } = await loadCopilotSdk();
    const client = new CopilotClient({
      github: { useLoggedInUser: true },
      mode: 'coding-agent',
      observability: { logLevel: 'error' },
      runtime: RuntimeConnection.forSpawnedStdio({
        baseDirectory: options.baseDirectory,
        env: { ...options.environment },
        path: options.cliPath,
        workingDirectory: options.workingDirectory,
      }),
    } satisfies CopilotClientOptions);

    const outcome = await settleNativeWithin(client.start(), NATIVE_STARTUP_TIMEOUT_MS);
    if (outcome.kind === 'settled') {
      return new SdkBackedClient(client);
    }

    await stopQuietly(client);
    throw outcome.kind === 'rejected'
      ? toCopilotRuntimeError(outcome.error, 'transport')
      : copilotNativeSilenceError(
        'starting the Copilot CLI',
        NATIVE_STARTUP_TIMEOUT_SECONDS,
      );
  },
};

class SdkBackedClient implements CopilotSdkClient {
  constructor(private readonly client: InstanceType<CopilotSdkModule['CopilotClient']>) {}

  async getAuthStatus(): Promise<{ isAuthenticated: boolean; statusMessage?: string }> {
    try {
      const status = await this.client.getAuthStatus();
      return {
        isAuthenticated: status.isAuthenticated,
        ...(status.statusMessage ? { statusMessage: status.statusMessage } : {}),
      };
    } catch (error) {
      throw toCopilotRuntimeError(error, 'authentication');
    }
  }

  async listModels() {
    try {
      return await this.client.listModels();
    } catch (error) {
      throw toCopilotRuntimeError(error, 'provider');
    }
  }

  async createSession(config: CopilotSdkSessionConfig): Promise<CopilotSdkSession> {
    const permissions = config.permissionMode === 'judge'
      ? new SdkPermissionResponder(config.onPermissionRequest)
      : undefined;
    try {
      const disabledMcpServers = await this.excludeAmbientMcpServers(config);
      const session = await this.openSession(
        this.client.createSession(toSessionConfig(config, disabledMcpServers, permissions)),
        'open a session',
        NATIVE_OPERATION_TIMEOUT_MS,
      );
      return await this.prepareSession(session, config, true, permissions);
    } catch (error) {
      permissions?.dispose();
      throw toCopilotRuntimeError(error, 'provider');
    }
  }

  async resumeSession(
    providerSessionId: string,
    config: CopilotSdkSessionConfig,
  ): Promise<CopilotSdkSession> {
    const permissions = config.permissionMode === 'judge'
      ? new SdkPermissionResponder(config.onPermissionRequest)
      : undefined;
    try {
      const disabledMcpServers = await this.excludeAmbientMcpServers(config);
      const session = await this.openSession(
        this.client.resumeSession(
          providerSessionId,
          toSessionConfig(config, disabledMcpServers, permissions),
        ),
        'resume the session',
        NATIVE_STARTUP_TIMEOUT_MS,
      );
      return await this.prepareSession(session, config, false, permissions);
    } catch (error) {
      permissions?.dispose();
      const runtimeError = toCopilotRuntimeError(error, 'provider');
      throw runtimeError.category === 'provider-session-missing'
        ? copilotMissingSessionError(runtimeError.message, providerSessionId)
        : runtimeError;
    }
  }

  /**
   * Names every MCP server the CLI would otherwise start on its own, so the session can
   * refuse them by name.
   *
   * A session that states no servers still gets the ones its `COPILOT_HOME` configuration
   * and its plugins declare: an empty map is not a replacement, and neither
   * `enableConfigDiscovery: false` nor an empty tool list stops the process from being
   * launched and authenticated. Only `disabledMcpServers` does, and it takes exact names,
   * which is what this enumeration is for. A caller's own selection is left out of the
   * list, because those are the servers it asked for.
   *
   * An enumeration that fails leaves no list, and a session opened without one would run
   * whatever the CLI's home holds. That is the single thing this boundary promises it does
   * not do, so nothing is opened.
   */
  private async excludeAmbientMcpServers(
    config: CopilotSdkSessionConfig,
  ): Promise<readonly string[]> {
    const selected = new Set(Object.keys(config.resources?.mcpServers ?? {}));
    const outcome = await acquireNativeWithin(
      this.client.rpc.mcp.discover({ workingDirectory: config.workingDirectory }),
    );
    switch (outcome.kind) {
      case 'settled':
        return outcome.value.servers
          .map(server => server.name)
          .filter(name => !selected.has(name));
      case 'rejected':
        throw outcome.error;
      case 'timed-out':
        await stopQuietly(this.client);
        throw copilotNativeSilenceError('listing the MCP servers this computer configures');
    }
  }

  private async prepareSession(
    session: CopilotSession,
    config: CopilotSdkSessionConfig,
    unpublished: boolean,
    permissions?: SdkPermissionResponder,
  ): Promise<CopilotSdkSession> {
    permissions?.attach(session);
    const cancellation = new AbortController();
    let lastStep = 'starting session preparation';
    const call: ResourceSetupCall = async (operation, step) => {
      cancellation.signal.throwIfAborted();
      lastStep = step;
      const result = await operation();
      cancellation.signal.throwIfAborted();
      return result;
    };
    const preparation = call(() => session.rpc.remote.disable(), 'disabling remote session export')
      .then(() => applyNativePermissionMode(session, config.permissionMode ?? 'ask', call))
      .then(() => prepareSessionResources(session, config, call));
    const outcome = await acquireNativeWithin(
      permissions ? permissions.withFailure(preparation) : preparation,
      undefined,
      NATIVE_STARTUP_TIMEOUT_MS,
    );
    if (outcome.kind === 'settled') {
      return new SdkBackedSession(
        session,
        config,
        outcome.value.resourceDiagnostics,
        outcome.value.skillCommandNames,
        permissions,
      );
    }
    const error = outcome.kind === 'rejected'
      ? outcome.error
      : new CopilotRuntimeError(
        'transport',
        `Timed out after ${NATIVE_STARTUP_TIMEOUT_SECONDS} seconds `
        + `${config.resources ? 'preparing selected Copilot resources' : 'configuring Copilot permissions'}. `
        + `Last step: ${lastStep}`,
      );
    cancellation.abort(error);
    permissions?.dispose();

    const failures: unknown[] = [error];
    const disconnected = await settleNativeWithin(session.disconnect());
    if (disconnected.kind !== 'settled') {
      failures.push(disconnected.kind === 'rejected'
        ? disconnected.error
        : copilotNativeSilenceError('disconnecting an unprepared Copilot session'));
    }
    // No caller or turn has ever owned a fresh session whose preparation failed.
    if (unpublished) {
      const deleted = await settleNativeWithin(this.client.deleteSession(session.sessionId));
      if (deleted.kind !== 'settled') {
        failures.push(deleted.kind === 'rejected'
          ? deleted.error
          : copilotNativeSilenceError('deleting an unpublished Copilot session'));
      }
    }
    if (outcome.kind === 'timed-out' || failures.length > 1) {
      await stopQuietly(this.client);
      throw new CopilotRuntimeError(
        'transport',
        `${failures.map(describeError).join('; ')}. The Copilot CLI was terminated.`,
        { cause: new AggregateError(failures, 'Copilot resource preparation failed.') },
      );
    }
    throw error;
  }

  /**
   * Bounds native session acquisition, including history restoration on resume.
   *
   * A CLI that went silent cannot be asked anything else, so it is stopped and killed
   * rather than handed back as a client whose next call waits out the same silence, and
   * the caller is told what happened to it. A session that arrives afterwards belongs to
   * nobody — the caller already has its failure and the process is gone — so it is
   * disconnected where it arrives rather than left open, and neither its arrival nor its
   * refusal replaces the failure that was already reported.
   */
  private async openSession(
    opening: Promise<CopilotSession>,
    step: string,
    timeoutMs: number,
  ): Promise<CopilotSession> {
    const outcome = await acquireNativeWithin(
      opening,
      session => session.disconnect(),
      timeoutMs,
    );
    switch (outcome.kind) {
      case 'settled':
        return outcome.value;
      case 'rejected':
        throw outcome.error;
      case 'timed-out':
        await stopQuietly(this.client);
        throw new CopilotRuntimeError(
          'transport',
          `Copilot did not ${step} within ${timeoutMs / 1_000} seconds. `
          + 'The CLI was terminated; retry to start a fresh one.',
        );
    }
  }

  async deleteSession(providerSessionId: string): Promise<CopilotSdkSessionDeletion> {
    try {
      await this.client.deleteSession(providerSessionId);
      return 'deleted';
    } catch (error) {
      const failure = toCopilotRuntimeError(error, 'provider');
      if (failure.category === 'provider-session-missing') {
        return 'missing';
      }
      throw failure;
    }
  }

  /**
   * Shuts the CLI down under the shared native release budget, escalating to a forced
   * stop when the graceful one does not fully succeed, and reporting what it could not do.
   *
   * `CopilotClient.stop` resolves with the errors it hit rather than rejecting, so a
   * shutdown that closed neither a session nor its connection looks like a clean one to a
   * caller that only awaits it, and a CLI that stopped answering never resolves it at
   * all. All three mean the same thing here: the CLI was killed instead of shut down, and
   * the caller records that rather than reporting a runtime it released cleanly.
   */
  async stop(): Promise<void> {
    const failure = await this.stopGracefully();
    if (!failure) {
      return;
    }
    await this.forceStopQuietly();
    throw failure;
  }

  /** Returns what the graceful stop could not do, or null when it did all of it. */
  private async stopGracefully(): Promise<CopilotRuntimeError | null> {
    const shutdown = this.client.stop();
    const outcome = await settleNativeWithin(shutdown.then(() => undefined));
    switch (outcome.kind) {
      case 'settled':
        return describeShutdownErrors(await shutdown);
      case 'rejected':
        return toCopilotRuntimeError(outcome.error, 'transport');
      case 'timed-out':
        return shutdownTimeoutError();
    }
  }

  /**
   * A forced stop that failed adds nothing the caller can act on: the graceful failure
   * already says the CLI could not be shut down, and it is the one that is reported. It
   * is bounded too, so a runtime that stopped answering cannot hold the escalation open
   * after it already held the shutdown open.
   */
  private async forceStopQuietly(): Promise<void> {
    await settleNativeWithin(this.client.forceStop());
  }

  async forceStop(): Promise<void> {
    const outcome = await settleNativeWithin(this.client.forceStop());
    if (outcome.kind === 'settled') {
      return;
    }
    throw outcome.kind === 'rejected'
      ? toCopilotRuntimeError(outcome.error, 'transport')
      : shutdownTimeoutError();
  }
}

async function applyNativePermissionMode(
  session: CopilotSession,
  permissionMode: CopilotPermissionMode,
  call: ResourceSetupCall,
): Promise<void> {
  const input = permissionMode === 'judge' ? 'assisted' : permissionMode === 'ask' ? 'default' : 'allow-all';
  try {
    const updated = await call(() => session.rpc.options.update({
      experiments: { flags: { AUTO_APPROVAL: permissionMode === 'judge' } },
      tools: { filterPrecedence: 'excluded' },
    }), 'applying Copilot approval settings');
    if (!updated.success) {
      throw copilotConfigurationError('The CLI did not apply the approval feature setting.');
    }
    const result = await call(
      () => session.rpc.commands.invoke({ name: 'permissions', input }),
      'configuring Copilot permissions',
    );
    if (result.kind !== 'text') {
      throw copilotConfigurationError('The CLI did not complete the permission-mode command.');
    }
  } catch (error) {
    const failure = toCopilotRuntimeError(error, 'configuration');
    throw new CopilotRuntimeError(
      failure.category,
      `Could not configure permission mode (${permissionMode}). Check that the Copilot CLI `
      + `supports the /permissions command: ${failure.message}`,
      { cause: error },
    );
  }
}

interface PendingPermission {
  readonly cancellation: AbortController;
  readonly turn: object | null;
}

/** Judge mode uses the event request ID to fence cancellation and deliver one response. */
class SdkPermissionResponder {
  private session: CopilotSession | null = null;
  private turn: object | null = null;
  private readonly pending = new Map<string, PendingPermission>();
  private readonly seen = new Set<string>();
  private readonly failure: Promise<CopilotRuntimeError>;
  private fail!: (error: CopilotRuntimeError) => void;

  constructor(private readonly handler: CopilotSdkSessionConfig['onPermissionRequest']) {
    this.failure = new Promise(resolve => { this.fail = resolve; });
  }

  attach(session: CopilotSession): void {
    this.session = session;
  }

  sdkCallback(): Promise<CopilotSdkPermissionResult> {
    return Promise.resolve(this.session ? { kind: 'no-result' } : noActivePermissionTurn());
  }

  beginTurn(): object {
    const turn = {};
    this.turn = turn;
    return turn;
  }

  endTurn(turn?: object): void {
    if (turn && this.turn !== turn) return;
    this.turn = null;
    for (const pending of this.pending.values()) pending.cancellation.abort();
    this.pending.clear();
  }

  dispose(): void {
    this.endTurn();
    this.session = null;
    this.seen.clear();
    this.fail(new CopilotRuntimeError('transport', 'The Copilot permission responder was disconnected.'));
  }

  withFailure<T>(work: Promise<T>): Promise<T> {
    return Promise.race([work, this.failure.then(error => { throw error; })]);
  }

  onEvent(event: CopilotSdkEvent): void {
    const session = this.session;
    if (!session) return;
    if (event.type === 'permission.completed') {
      this.pending.get(event.data.requestId)?.cancellation.abort();
      this.pending.delete(event.data.requestId);
      this.seen.add(event.data.requestId);
      return;
    }
    if (event.type !== 'permission.requested' || event.data.resolvedByHook) return;
    const { requestId } = event.data;
    if (this.seen.has(requestId)) return;
    this.seen.add(requestId);
    const pending = { cancellation: new AbortController(), turn: this.turn };
    this.pending.set(requestId, pending);
    void this.respond(session, pending, event.data).catch(error => {
      if (this.session === session && this.turn === pending.turn) {
        this.fail(new CopilotRuntimeError(
          'transport',
          `Could not deliver the Copilot permission response: ${describeError(error)}`,
          { cause: error },
        ));
      }
    });
  }

  private async respond(
    session: CopilotSession,
    pending: PendingPermission,
    data: Extract<CopilotSdkEvent, { type: 'permission.requested' }>['data'],
  ): Promise<void> {
    let result: CopilotSdkPermissionResult;
    try {
      result = pending.turn
        ? await this.handler(data.permissionRequest, {
          ...decodePermissionPrompt(data.promptRequest),
          signal: pending.cancellation.signal,
        })
        : noActivePermissionTurn();
    } catch (error) {
      result = { kind: 'reject', feedback: `Copilot approval failed: ${describeError(error)}` };
    }
    if (
      this.session !== session || this.turn !== pending.turn
      || this.pending.get(data.requestId) !== pending || result.kind === 'no-result'
    ) return;
    const outcome = await acquireNativeWithin(session.rpc.permissions.handlePendingPermissionRequest({
      requestId: data.requestId,
      result,
    }));
    this.pending.delete(data.requestId);
    pending.cancellation.abort();
    if (outcome.kind === 'rejected') throw outcome.error;
    if (outcome.kind === 'timed-out') {
      throw copilotNativeSilenceError('responding to a Copilot permission request');
    }
  }
}

function noActivePermissionTurn(): CopilotSdkPermissionResult {
  return { kind: 'reject', feedback: 'No Copilot turn is accepting approvals.' };
}

function decodePermissionPrompt(value: unknown): CopilotSdkPermissionPrompt {
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { canOfferSessionApproval: false };
  const prompt = value as Record<string, unknown>;
  const result: CopilotSdkPermissionPrompt = {
    ...(prompt.kind === 'commands' || prompt.kind === 'write' || 'canOfferSessionApproval' in prompt
      ? { canOfferSessionApproval: prompt.canOfferSessionApproval === true }
      : {}),
    ...(prompt.managedApprovalRequired !== undefined && prompt.managedApprovalRequired !== false
      ? { managedApprovalRequired: true }
      : {}),
  };
  // Older transcripts and runtimes can name the assessment autoApproval.
  const auto = prompt.assistedApproval ?? prompt.autoApproval;
  if (!auto || typeof auto !== 'object' || Array.isArray(auto)) return result;
  const recommendation = auto as Record<string, unknown>;
  const { model, reason, failureReason } = recommendation;
  if (
    (model !== undefined && typeof model !== 'string')
    || (reason !== undefined && typeof reason !== 'string')
    || (failureReason !== undefined && !isJudgeFailureReason(failureReason))
    || (recommendation.recommendation === 'approve' && failureReason !== undefined)
  ) return result;
  switch (recommendation.recommendation) {
    case 'approve':
    case 'requireApproval':
    case 'excluded':
    case 'error':
      return {
        ...result,
        autoApproval: {
          recommendation: recommendation.recommendation,
          ...(model !== undefined ? { model } : {}),
          ...(reason !== undefined ? { reason } : {}),
          ...(failureReason !== undefined ? { failureReason } : {}),
        },
      };
    default:
      return result;
  }
}

function isJudgeFailureReason(
  value: unknown,
): value is NonNullable<CopilotSdkPermissionPrompt['autoApproval']>['failureReason'] {
  return value === 'timeout' || value === 'abort' || value === 'empty_response'
    || value === 'model_error' || value === 'parse_error';
}

class SdkBackedSession implements CopilotSdkSession {
  private disconnected = false;
  private sendSettled?: Promise<void>;

  constructor(
    private readonly session: CopilotSession,
    private readonly config: CopilotSdkSessionConfig,
    readonly resourceDiagnostics: readonly string[],
    /** Command names the selected skills answer to, lowercased for the runtime's match. */
    private readonly skillCommandNames: ReadonlySet<string>,
    private readonly permissions?: SdkPermissionResponder,
  ) {}

  get sessionId(): string {
    return this.session.sessionId;
  }

  async send(prompt: string): Promise<void> {
    const turn = this.permissions?.beginTurn();
    // SDK 2.0.1 defaults an omitted timeout to 60s and re-arms long timers in chunks.
    // Infinity keeps its request-correlated wait until completion, abort, or disconnect.
    const timeoutMs = this.config.lifecycle === 'persistent' ? Infinity : AUXILIARY_TURN_TIMEOUT_MS;
    let refusal: string | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      unsubscribe = this.session.on('session.warning', event => {
        if (!event.agentId && event.data.warningType === 'policy_blocked') {
          refusal = event.data.message || 'The Copilot CLI blocked this prompt by policy.';
        }
      });
      const sending = this.session.sendAndWait(prompt, timeoutMs);
      // Stop and detach can be acknowledged before the SDK releases its wait. The send caller owns its error.
      this.sendSettled = sending.then(() => undefined, () => undefined);
      const response = await (this.permissions ? this.permissions.withFailure(sending) : sending);
      // A blocked prompt reaches idle without a user or assistant message.
      if (!response && refusal !== undefined) throw new CopilotRuntimeError('provider', refusal);
    } catch (error) {
      throw toCopilotSendError(error, timeoutMs);
    } finally {
      unsubscribe?.();
      this.permissions?.endTurn(turn);
    }
  }

  /**
   * The commands the selected skills registered.
   *
   * The runtime also lists its own builtin skills, which no selection covers, so the
   * listing is narrowed to the commands the selected packages answer to. Builtin and
   * client commands are excluded at the request itself.
   */
  async listSkillCommands(): Promise<readonly CopilotSdkSkillCommand[]> {
    if (this.skillCommandNames.size === 0) {
      return [];
    }
    const listing = await this.acquire(
      this.session.rpc.commands.list({
        includeBuiltins: false,
        includeClientCommands: false,
        includeSkills: true,
      }),
      'listing the Copilot skill commands',
    );
    return listing.commands
      .filter(command => (
        command.kind === 'skill' && this.skillCommandNames.has(command.name.toLowerCase())
      ))
      .map(command => ({
        ...(command.description ? { description: command.description } : {}),
        ...(command.input?.hint ? { argumentHint: command.input.hint } : {}),
        name: command.name,
      }));
  }

  async invokeSkillCommand(
    name: string,
    input: string,
  ): Promise<CopilotSdkSkillInvocation> {
    const result = await this.acquire(
      this.session.rpc.commands.invoke({ ...(input ? { input } : {}), name }),
      `invoking the Copilot skill command ${name}`,
    );
    if (result.kind === 'agent-prompt') {
      return {
        displayPrompt: result.displayPrompt,
        kind: 'prompt',
        ...(result.notice ? { notice: result.notice } : {}),
        prompt: result.prompt,
      };
    }
    if (result.kind === 'text') {
      return { kind: 'text', text: result.text };
    }
    throw copilotConfigurationError(
      `The Copilot skill command ${name} answered with something Claudian cannot run `
      + `(${result.kind}). Send the request as an ordinary message instead.`,
    );
  }

  async signInMcpServer(serverName: string): Promise<{ authorizationUrl?: string }> {
    const servers = this.config.resources?.mcpServers;
    if (!servers || !Object.hasOwn(servers, serverName)) {
      throw copilotConfigurationError(`The MCP server ${serverName} is not selected for this session.`);
    }
    return this.acquire(
      this.session.rpc.mcp.oauth.login({
        serverName,
        clientName: 'Claudian',
        callbackSuccessMessage: 'Return to Claudian to finish connecting this server.',
      }),
      `starting sign-in for the MCP server ${serverName}`,
      NATIVE_STARTUP_TIMEOUT_MS,
    );
  }

  async checkMcpServer(serverName: string): Promise<CopilotMcpReadiness> {
    if (!Object.hasOwn(this.config.resources?.mcpServers ?? {}, serverName)) {
      throw copilotConfigurationError(`The MCP server ${serverName} is not selected for this session.`);
    }
    const states = await this.acquire(
      readMcpServerStates(this.session, [serverName]), 'checking the MCP connection',
    );
    const state = states.get(serverName);
    if (state?.status === 'needs-auth') return { phase: 'needs-auth' };
    if (state?.status !== 'connected') {
      return {
        phase: 'error',
        message: state?.failure ?? `Server is ${state?.status ?? 'unavailable'}. Check its configuration and retry.`,
      };
    }
    const listing = await this.acquire(
      this.session.rpc.mcp.listTools({ serverName }), 'listing the MCP server tools',
    );
    return { phase: 'connected', toolCount: listing.tools.length };
  }

  async abort(): Promise<void> {
    this.permissions?.endTurn();
    try {
      // The SDK convenience method discards a negative acknowledgement.
      const result = await this.session.rpc.abort({});
      if (!result.success) {
        throw new CopilotRuntimeError('transport', result.error || 'The Copilot CLI did not confirm the abort.');
      }
      await this.sendSettled;
    } catch (error) {
      throw toCopilotRuntimeError(error, 'transport');
    }
  }

  async setModel(model: string, reasoningEffort?: CopilotReasoningEffort): Promise<void> {
    try {
      await this.session.setModel(
        model,
        reasoningEffort ? { reasoningEffort } : undefined,
      );
      if (this.disconnected) {
        throw new CopilotRuntimeError('transport', 'The Copilot session was disconnected during its model change.');
      }
    } catch (error) {
      throw toCopilotRuntimeError(error, 'configuration');
    }
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    this.permissions?.dispose();
    try {
      await this.session.disconnect();
      await this.sendSettled;
    } catch (error) {
      throw toCopilotRuntimeError(error, 'transport');
    }
  }

  /** One bounded operation against a runtime that is already up. */
  private async acquire<T>(
    work: Promise<T>,
    context: string,
    timeoutMs = NATIVE_OPERATION_TIMEOUT_MS,
  ): Promise<T> {
    const outcome = await acquireNativeWithin(work, undefined, timeoutMs);
    switch (outcome.kind) {
      case 'settled':
        return outcome.value;
      case 'rejected':
        throw toCopilotRuntimeError(outcome.error, 'provider');
      case 'timed-out':
        throw copilotNativeSilenceError(context, timeoutMs / 1_000);
    }
  }
}

interface PreparedSessionResources {
  readonly resourceDiagnostics: readonly string[];
  readonly skillCommandNames: ReadonlySet<string>;
}

/**
 * Brings a freshly opened session down to exactly the resources it was given, before its
 * caller can run a turn on it.
 *
 * Two things survive the session configuration and have to be answered here. The runtime
 * loads its own builtin skills whenever skills are enabled at all, so every skill that is
 * not one of the selected packages is disabled by name. And a selected MCP server's tools
 * are only knowable once it has connected, so the session's allow-list is widened to the
 * exact `mcp:<server>-<tool>` names it offers — never `mcp:*`, which would carry every
 * tool of every server the runtime ever loads.
 *
 * A server that has not connected contributes no tools and is reported instead, because a
 * turn that ran as though it had would be answering without the resource the user asked
 * for. Anything that leaves the session unable to reach that state releases it: a session
 * whose unselected skills are still loaded is not the session the caller asked for.
 */
async function prepareSessionResources(
  session: CopilotSession,
  config: CopilotSdkSessionConfig,
  call: ResourceSetupCall,
): Promise<PreparedSessionResources> {
  const resources = config.resources;
  if (!resources) {
    return { resourceDiagnostics: [], skillCommandNames: new Set() };
  }
  const skillCommandNames = await selectNativeSkills(session, resources, call);
  const mcp = await collectSelectedMcpTools(session, config, resources, call);
  if (mcp.tools.length > 0) {
    await call(() => session.rpc.options.update({
      tools: { availableTools: [...config.availableTools, ...mcp.tools] },
    }), 'enabling selected MCP tools');
  }
  return { resourceDiagnostics: mcp.diagnostics, skillCommandNames };
}

type ResourceSetupCall = <T>(operation: () => Promise<T>, step: string) => Promise<T>;

/** Disables every loaded skill outside the selection, and names those that stay. */
async function selectNativeSkills(
  session: CopilotSession,
  resources: CopilotSdkSessionResources,
  call: ResourceSetupCall,
): Promise<ReadonlySet<string>> {
  if (resources.skillDirectories.length === 0) {
    return new Set();
  }
  const selectedDirectories = new Set(resources.skillDirectories.flatMap(directory => [
    path.normalize(directory),
    canonicalizeCopilotHostPath(directory, process.platform),
  ].filter((value): value is string => Boolean(value))));
  await call(() => session.rpc.skills.ensureLoaded(), 'loading selected skills');
  const listed = await call(() => session.rpc.skills.list(), 'listing loaded skills');
  const commandNames = new Set<string>();
  for (const skill of listed.skills) {
    if (isSelectedSkill(skill.path, selectedDirectories)) {
      if (skill.userInvocable) {
        commandNames.add((skill.commandName ?? skill.name).toLowerCase());
      }
      continue;
    }
    await call(
      () => session.rpc.skills.disable({ name: skill.name }),
      `disabling unselected skill ${skill.name}`,
    );
  }
  return commandNames;
}

/**
 * Whether a loaded skill is one of the selected packages.
 *
 * The runtime reports the path it reached a skill through, which need not be the spelling
 * the directory was selected under: macOS reaches every temporary directory through
 * `/var`, a link to `/private/var`, and a vault kept on an external disk or in a synced
 * folder is commonly a link itself. So the spelling is asked first and the name the
 * filesystem gives both sides second — two spellings that resolve to one directory are
 * one skill package, and a skill with no path at all is one the runtime supplied rather
 * than one that was selected.
 */
function isSelectedSkill(
  skillPath: string | undefined,
  selectedDirectories: ReadonlySet<string>,
): boolean {
  if (!skillPath) {
    return false;
  }
  const directory = path.dirname(skillPath);
  if (selectedDirectories.has(path.normalize(directory))) {
    return true;
  }
  const canonical = canonicalizeCopilotHostPath(directory, process.platform);
  return canonical !== null && selectedDirectories.has(canonical);
}

/** The exact MCP tool names the session may use, and what could not be asked. */
async function collectSelectedMcpTools(
  session: CopilotSession,
  config: CopilotSdkSessionConfig,
  resources: CopilotSdkSessionResources,
  call: ResourceSetupCall,
): Promise<{ diagnostics: string[]; tools: string[] }> {
  const serverNames = Object.keys(resources.mcpServers);
  if (serverNames.length === 0) {
    return { diagnostics: [], tools: [] };
  }
  const diagnostics: string[] = [];
  const tools: string[] = [];
  const browserSignInRequired: string[] = [];
  const localAuthenticationRequired: string[] = [];
  const states = await settleMcpConnections(session, serverNames, call);
  /**
   * Selecting a server says which servers this session may reach, not that it has tools.
   * An empty allow-list is the port's deny-all, and widening it here would turn a
   * tool-free caller — the command-metadata probe, or any other session opened only to
   * ask the runtime something — into one that can call an MCP server because a selection
   * happened to exist. The base list is the grant; the selection only narrows what a
   * granted session may reach.
   */
  const grantsTools = config.availableTools.length > 0;

  for (const serverName of serverNames) {
    const state = states.get(serverName);
    if (state?.status === 'needs-auth' && !state.failure) {
      const server = resources.mcpServers[serverName];
      if (server.type === 'http' || server.type === 'sse') {
        browserSignInRequired.push(serverName);
      } else {
        localAuthenticationRequired.push(serverName);
      }
      continue;
    }
    const unavailable = describeUnavailableServer(serverName, state);
    if (unavailable) {
      diagnostics.push(unavailable);
      continue;
    }
    if (!grantsTools) {
      continue;
    }
    const server = resources.mcpServers[serverName];
    const allowed = server.tools && !server.tools.includes('*')
      ? new Set(server.tools)
      : null;
    try {
      const listing = await call(
        () => session.rpc.mcp.listTools({ serverName }),
        `listing tools for MCP server ${serverName}`,
      );
      for (const tool of listing.tools) {
        if (!allowed || allowed.has(tool.name)) {
          tools.push(`mcp:${serverName}-${tool.name}`);
        }
      }
    } catch (error) {
      diagnostics.push(
        `The MCP server ${serverName} did not answer with its tools, so none of them are `
        + `available in this session: ${describeError(error)}`,
      );
    }
  }
  if (localAuthenticationRequired.length > 0) {
    const count = localAuthenticationRequired.length;
    const names = localAuthenticationRequired.join(', ');
    diagnostics.unshift(
      `The local MCP server${count === 1 ? '' : 's'} ${names} `
      + `${count === 1 ? 'requires' : 'require'} authentication. `
      + `${count === 1 ? 'Its' : 'Their'} tools are unavailable in this session. Check the credentials in the `
      + 'server configuration; browser Sign in is only available for HTTP/SSE servers.',
    );
  }
  if (browserSignInRequired.length > 0) {
    const count = browserSignInRequired.length;
    diagnostics.unshift(
      `${count} selected MCP server${count === 1 ? '' : 's'} `
      + `${count === 1 ? 'needs' : 'need'} sign-in: ${browserSignInRequired.join(', ')}. `
      + `${count === 1 ? 'Its' : 'Their'} tools are unavailable in this session. Open Settings > Claudian > `
      + 'Providers > Copilot > Resources, '
      + (resources.mcpOAuthTokenStorage === 'persistent'
        ? `then use Sign in beside ${count === 1 ? 'that server' : 'each server'}.`
        : `turn on Remember MCP sign-ins, then use Sign in beside ${count === 1 ? 'that server' : 'each server'}.`),
    );
  }
  return { diagnostics, tools };
}

/** How often the runtime is asked again about a server it is still connecting. */
const MCP_CONNECTION_POLL_MS = 250;

/**
 * Waits until no selected server is still connecting, and reports where each one ended up.
 *
 * A server is a process the runtime spawns and handshakes with while the session is
 * opening, so asking for its tools immediately would ask a server that has not answered
 * yet. That wait runs on the startup budget rather than the release one for the same
 * reason starting the CLI does: it is cold work a first launch, a package download, or a
 * slow disk stretches well past what a running runtime takes to answer.
 *
 * A server missing from a successful state listing is resolved through its tool listing.
 * A failed state request is a setup error, not evidence that the server is available.
 */
async function settleMcpConnections(
  session: CopilotSession,
  serverNames: readonly string[],
  call: ResourceSetupCall,
): Promise<Map<string, McpServerState>> {
  let pending: readonly string[] = [];
  for (;;) {
    const states = await call(
      () => readMcpServerStates(session, serverNames),
      `reading MCP connection states${pending.length ? ` (waiting for ${pending.join(', ')})` : ''}`,
    );
    pending = serverNames.filter(name => states.get(name)?.status === 'pending');
    if (pending.length === 0) {
      return states;
    }
    await call(
      () => new Promise(resolve => window.setTimeout(resolve, MCP_CONNECTION_POLL_MS)),
      `waiting for MCP servers: ${pending.join(', ')}`,
    );
  }
}

interface McpServerState {
  readonly failure?: string;
  readonly status: string;
}

/** Selected server states reported by the pinned runtime. */
async function readMcpServerStates(
  session: CopilotSession,
  serverNames: readonly string[],
): Promise<Map<string, McpServerState>> {
  const states = new Map<string, McpServerState>();
  const listing = await session.rpc.mcp.list();
  for (const server of listing.servers) {
    if (!serverNames.includes(server.name)) {
      continue;
    }
    const failure = server.error ?? listing.host?.failedServers?.[server.name]?.message;
    states.set(server.name, {
      ...(failure ? { failure } : {}),
      status: server.status,
    });
  }
  return states;
}

/** Why a selected server offers nothing, or null when it is one the session may ask. */
function describeUnavailableServer(
  serverName: string,
  state: McpServerState | undefined,
): string | null {
  if (!state || state.status === 'connected') {
    return null;
  }
  const detail = state.failure ? `: ${state.failure}` : '';
  const status = state.status === 'needs-auth' ? 'requires authentication' : `is ${state.status}`;
  return `The MCP server ${serverName} ${status}, so none of its tools are `
    + `available in this session${detail}.`;
}

const AUXILIARY_TURN_TIMEOUT_MS = 600_000;

/**
 * The session Claudian asks for, stated in full.
 *
 * Nothing here is left to a runtime default. The SDK only fills these in for a client in
 * empty mode, which is the mode that shuts the CLI out of its keychain, so a session that
 * omitted them would inherit the coding agent's own behaviour: telemetry on, an embedding
 * cache shared on disk between sessions, persistent native MCP OAuth tokens, a
 * commit co-author trailer, and whatever instruction, skill, plugin, and MCP sources the
 * runtime discovers around the vault.
 *
 * The caller chooses tools, a model, directories, an approval mode, and the handlers.
 * MCP credential persistence follows the resolved resource choice, which is on by
 * default for selected servers but absent for a host that turned it off; other ambient
 * integrations remain fixed at this boundary.
 */
function toSessionConfig(
  config: CopilotSdkSessionConfig,
  disabledMcpServers: readonly string[],
  permissions?: SdkPermissionResponder,
): SessionOptionsBase {
  const resources = config.resources;
  return {
    agents: { localDiscoveryOnly: true },
    clientName: 'Claudian',
    enableConfigDiscovery: false,
    events: {
      includeSubAgentStreamingEvents: false,
      onEvent: permissions
        ? event => {
          permissions.onEvent(event);
          config.onEvent(event);
        }
        : config.onEvent,
      streaming: true,
    },
    experiments: { enableExperimentalMode: false },
    ...(config.additionalDirectories?.length
      ? { filesystem: { additionalDirectories: [...config.additionalDirectories] } }
      : {}),
    git: { coauthorEnabled: false, enableHostGitOperations: false },
    github: { telemetryEnabled: false },
    hooks: { enableRepositoryHooks: false },
    ...(config.reasoningEffort ? { inference: { reasoningEffort: config.reasoningEffort } } : {}),
    instructions: { onDemandDiscovery: false, skipCustomInstructions: true },
    interaction: { onUserInputRequest: request => config.onUserInputRequest(request) },
    mcp: {
      disabledServers: [...disabledMcpServers],
      enableApps: false,
      oauthTokenStorage: resources?.mcpOAuthTokenStorage ?? 'in-memory',
      servers: { ...resources?.mcpServers },
    },
    model: config.model,
    permissions: {
      onRequest: (request, invocation) => permissions
        ? permissions.sdkCallback()
        : config.onPermissionRequest(request, decodePermissionPrompt(invocation.promptRequest)),
    },
    plugins: { directories: [] },
    skills: {
      ...(resources?.skillDirectories.length ? { directories: [...resources.skillDirectories] } : {}),
      enabled: (resources?.skillDirectories.length ?? 0) > 0,
    },
    state: {
      embeddingCacheStorage: 'in-memory',
      enableCrossSessionStore: false,
      infiniteSessions: { enabled: false },
      memory: { enabled: false },
      skipEmbeddingRetrieval: true,
    },
    systemMessage: toSystemMessageConfig(config.systemMessage),
    tools: {
      availableTools: [...config.availableTools],
      ...(config.excludedTools?.length ? { excludedTools: [...config.excludedTools] } : {}),
      manageScheduleEnabled: false,
    },
    workingDirectory: config.workingDirectory,
  };
}

/**
 * The system message as the runtime receives it, with its own account of the host removed.
 *
 * A replaced message has no runtime sections left to strip. An appended one keeps every
 * section the CLI would build for its own coding agent, `environment_context` among them,
 * which describes the machine Claudian's session is running on. Asking for the removal by
 * name is what empty mode used to do on Claudian's behalf; the appended content itself is
 * unchanged, because the runtime appends it as additional instructions either way.
 */
function toSystemMessageConfig(
  systemMessage: CopilotSdkSystemMessage,
): SessionOptionsBase['systemMessage'] {
  return systemMessage.mode === 'replace'
    ? { content: systemMessage.content, mode: 'replace' }
    : {
      content: systemMessage.content,
      mode: 'customize',
      sections: { environment_context: { action: 'remove' } },
    };
}

/**
 * Shuts down a client no caller will ever be handed, and therefore no caller can ever be
 * told about. Nothing can check on it later, so the graceful stop is always followed by a
 * forced one: an orphaned CLI process outlives the vault, while a forced stop on a runtime
 * that already exited does nothing. Both run under the shared release budget, so a CLI
 * that stopped answering cannot hold client creation open instead.
 */
async function stopQuietly(
  client: InstanceType<CopilotSdkModule['CopilotClient']>,
): Promise<void> {
  await settleNativeWithin(client.stop().then(() => undefined));
  await settleNativeWithin(client.forceStop());
}

/** The shutdown a CLI never answered, told as the cleanup failure it is. */
function shutdownTimeoutError(): CopilotRuntimeError {
  return new CopilotRuntimeError(
    'transport',
    'The Copilot CLI did not shut down within '
    + `${NATIVE_OPERATION_TIMEOUT_SECONDS} seconds and was terminated.`,
  );
}

/**
 * Turns the errors `CopilotClient.stop` reports into one categorized failure. An empty
 * list is a clean shutdown and produces none.
 */
function describeShutdownErrors(errors: readonly Error[]): CopilotRuntimeError | null {
  if (errors.length === 0) {
    return null;
  }
  const described = errors.map(error => describeError(error)).join('; ');
  return new CopilotRuntimeError(
    'transport',
    `The Copilot CLI did not shut down cleanly: ${described}`,
    { cause: errors.length === 1 ? errors[0] : new AggregateError(errors) },
  );
}

/**
 * Refuses a client whose CLI is not signed in, and says which sign-in would fix it.
 *
 * Claudian hands the CLI a `COPILOT_HOME` of this vault's own, so that this vault's agent
 * state, plugins, and configuration stay out of the user's shared install. The credential
 * itself is shared — the CLI keeps one per host in the OS keychain — but the record of
 * which account it belongs to lives in the home it was signed in with, and without that
 * record the CLI never opens the keychain. A home nobody has signed in to is therefore the
 * ordinary first failure. The settings connection flow signs in to this same home.
 *
 * What the CLI said is kept rather than replaced: "Not authenticated" adds nothing, but an
 * expiry or a single-sign-on refusal is the whole answer.
 */
export function assertAuthenticated(
  status: { isAuthenticated: boolean; statusMessage?: string },
  baseDirectory: string,
): void {
  if (status.isAuthenticated) {
    return;
  }
  throw copilotAuthenticationError(
    `The Copilot CLI is not signed in for this vault${
      status.statusMessage ? ` (it reports: ${status.statusMessage})` : ''
    }. Open Settings > Claudian > Copilot and select Connect Copilot to sign in through `
    + `your browser. This vault's private \`COPILOT_HOME\` is \`${baseDirectory}\`; `
    + 'your shared Copilot configuration is unchanged.',
  );
}

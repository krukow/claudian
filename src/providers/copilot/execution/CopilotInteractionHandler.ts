import { randomUUID } from 'node:crypto';

import type { ProviderApprovalChoice, ProviderInteractionPort, ProviderToolPolicy } from '../../../core/execution';
import { resolveApprovalChoice } from '../../../core/execution/ProviderInteractionPort';
import { t } from '../../../i18n/i18n';
import type { CopilotPermissionMode } from '../config';
import type {
  CopilotSdkPermissionPrompt,
  CopilotSdkPermissionRequest,
  CopilotSdkPermissionResult,
  CopilotSdkUserInputRequest,
  CopilotSdkUserInputResponse,
} from '../sdk/CopilotSDKPort';
import { COPILOT_READ_ONLY_PERMISSION_KINDS } from './CopilotBuiltinTools';

export interface CopilotInteractionHandlerOptions {
  readonly interactionPort: ProviderInteractionPort;
  readonly sessionInstanceId: string;
  /**
   * Turn context for the run the named native session is currently serving, or null when
   * that session no longer owns a run: a session Claudian dropped, or one whose run has
   * ended, has no turn to attach an approval or a question to.
   */
  readonly getActiveTurn: (
    sessionToken: object,
  ) => { readonly signal: AbortSignal; readonly turnId: string } | null;
  readonly getToolPolicy: () => ProviderToolPolicy | null;
  readonly getPermissionMode?: () => CopilotPermissionMode;
}

/** The pair of native callbacks one acquired session is wired with. */
export interface CopilotSessionInteractionHandlers {
  readonly handlePermissionRequest: (
    request: CopilotSdkPermissionRequest,
    prompt?: CopilotSdkPermissionPrompt,
  ) => Promise<CopilotSdkPermissionResult>;
  readonly handleUserInputRequest: (
    request: CopilotSdkUserInputRequest,
  ) => Promise<CopilotSdkUserInputResponse>;
}

/**
 * Routes Copilot's approval and question requests to the Claudian interaction surface.
 *
 * The policy is fail-closed at both ends: a request that arrives with no live turn, or
 * one the active tool policy forbids, is rejected without ever reaching the user.
 * Managed and elevated requests require a one-time decision from the on-screen prompt.
 *
 * Handlers are bound per acquired session rather than shared, because a CLI session
 * Claudian dropped can still be running. Its late approval must be refused on its own
 * terms instead of being answered by whichever turn happens to be live.
 */
export class CopilotInteractionHandler {
  constructor(private readonly options: CopilotInteractionHandlerOptions) {}

  /** Wires the callbacks one native session is created with to that session's identity. */
  bind(sessionToken: object): CopilotSessionInteractionHandlers {
    return {
      handlePermissionRequest: (request, prompt) => (
        this.handlePermissionRequest(sessionToken, request, prompt)
      ),
      handleUserInputRequest: request => this.handleUserInputRequest(sessionToken, request),
    };
  }

  private async handlePermissionRequest(
    sessionToken: object,
    request: CopilotSdkPermissionRequest,
    prompt?: CopilotSdkPermissionPrompt,
  ): Promise<CopilotSdkPermissionResult> {
    const active = this.options.getActiveTurn(sessionToken);
    if (!active || active.signal.aborted || prompt?.signal?.aborted) {
      return { kind: 'reject', feedback: 'No Copilot turn is accepting approvals.' };
    }

    const policy = this.options.getToolPolicy();
    if (!policy || isBlockedByToolPolicy(policy, request.kind)) {
      return {
        kind: 'reject',
        feedback: `Blocked by the current Claudian tool policy (${policy?.kind ?? 'unknown'}).`,
      };
    }

    const humanOnce = request.managedApprovalRequired === true || prompt?.managedApprovalRequired === true
      || ('requestSandboxBypass' in request && request.requestSandboxBypass === true);
    if (
      this.options.getPermissionMode?.() === 'judge'
      && policy.kind === 'provider-default'
      && !humanOnce
      && prompt?.autoApproval?.recommendation === 'approve'
    ) {
      return { kind: 'approve-once' };
    }

    const signal = prompt?.signal
      ? AbortSignal.any([active.signal, prompt.signal])
      : active.signal;
    const choices: ProviderApprovalChoice<CopilotSdkPermissionResult>[] = [
      {
        option: { value: 'reject', decision: 'deny', label: t('chat.approval.deny') },
        reply: { kind: 'reject', feedback: 'Denied by the user.' },
      },
      {
        option: { value: 'approve-once', decision: 'allow', label: t('chat.approval.allowOnce') },
        reply: { kind: 'approve-once' },
      },
    ];
    const standing = !humanOnce && prompt?.canOfferSessionApproval !== false && sessionApproval(request);
    if (standing) choices.push({
      option: { value: standing.kind, decision: 'allow-always', label: t('chat.approval.allowForSession') },
      reply: standing,
    });
    const interactionId = randomUUID();
    const decisionReason = humanOnce ? 'Approval in the Claudian prompt is required.' : undefined;
    const response = await this.options.interactionPort.requestApproval({
      decisionOptions: choices.map(choice => choice.option),
      description: `Copilot requests permission for ${request.kind}.`,
      decisionReason,
      localDetails: { description: describePermission(request), decisionReason: permissionReason(request, decisionReason) },
      input: {},
      interactionId,
      kind: 'approval',
      sessionInstanceId: this.options.sessionInstanceId,
      toolName: request.kind,
      turnId: active.turnId,
    }, signal);

    const current = this.options.getActiveTurn(sessionToken);
    if (response.interactionId !== interactionId || signal.aborted || current?.turnId !== active.turnId || current.signal !== active.signal) {
      return { kind: 'reject', feedback: 'The Copilot turn is no longer accepting approvals.' };
    }

    const reply = resolveApprovalChoice(choices, response.value);
    if (reply?.kind === 'approve-once') {
      if (response.fromUserGesture === true) return { ...reply, approvedInteractively: true };
      if (humanOnce) return { kind: 'reject', feedback: 'This request requires approval in the Claudian prompt.' };
    }
    return reply ?? {
      kind: 'reject', feedback: response.value === null ? 'Cancelled by the user.' : 'Denied by the user.',
    };
  }

  private async handleUserInputRequest(
    sessionToken: object,
    request: CopilotSdkUserInputRequest,
  ): Promise<CopilotSdkUserInputResponse> {
    const active = this.options.getActiveTurn(sessionToken);
    if (!active || active.signal.aborted) {
      return { answer: '', wasFreeform: true };
    }

    const choices = request.choices ?? [];
    const interactionId = randomUUID();
    const response = await this.options.interactionPort.askUserQuestion({
      input: {
        questions: [{
          header: 'Copilot',
          isOther: request.allowFreeform !== false,
          multiSelect: false,
          options: choices.map(choice => ({ description: '', label: choice, value: choice })),
          question: request.question,
        }],
      },
      interactionId,
      kind: 'question',
      nativeContext: request,
      sessionInstanceId: this.options.sessionInstanceId,
      turnId: active.turnId,
    }, active.signal);

    const current = this.options.getActiveTurn(sessionToken);
    if (response.interactionId !== interactionId || active.signal.aborted || current?.turnId !== active.turnId || current.signal !== active.signal) {
      return { answer: '', wasFreeform: true };
    }
    const answered = response.answers?.[request.question];
    const answer = Array.isArray(answered) ? answered[0] ?? '' : answered ?? '';
    return { answer, wasFreeform: !choices.includes(answer) };
  }
}

/**
 * A read-only turn names the permission kinds it still allows. Every other kind the CLI
 * defines, and every kind a later release adds, is rejected without reaching the user.
 */
function isBlockedByToolPolicy(policy: ProviderToolPolicy, kind: string): boolean {
  return policy.kind !== 'provider-default'
    && (policy.kind !== 'read-only' || !COPILOT_READ_ONLY_PERMISSION_KINDS.has(kind));
}

function sessionApproval(request: CopilotSdkPermissionRequest): Extract<CopilotSdkPermissionResult, { kind: 'approve-for-session' }> | null {
  const kind = 'approve-for-session' as const;
  switch (request.kind) {
    case 'shell': {
      if (request.canOfferSessionApproval !== true || !request.commands?.length) return null;
      const commandIdentifiers = request.commands.map(command => command.identifier);
      return { kind, approval: { kind: 'commands', commandIdentifiers } };
    }
    case 'write':
      return request.canOfferSessionApproval === true ? { kind, approval: { kind: 'write' } } : null;
    case 'read':
      return { kind, approval: { kind: 'read' } };
    case 'url':
      return { kind };
    case 'mcp':
      return request.serverName && request.toolName
        ? { kind, approval: { kind: 'mcp', serverName: request.serverName, toolName: request.toolName } }
        : null;
    default:
      return null;
  }
}

function describePermission(request: CopilotSdkPermissionRequest): string {
  switch (request.kind) {
    case 'shell': {
      // Do not copy inline environment assignments or credential arguments into the prompt.
      if (hasSensitiveArguments(request.fullCommandText)) {
        const names = request.commands.slice(0, 4).map(command => command.identifier)
          .filter(name => /^[\w./-]{1,80}$/.test(name)).join(', ');
        return `Run ${names || 'shell command'} (arguments hidden).`;
      }
      return `Run: ${preview(request.fullCommandText)}`;
    }
    case 'write':
      return `Write: ${preview(request.fileName)}`;
    case 'read':
      return `Read: ${preview(request.path)}`;
    case 'mcp':
      return `Invoke MCP tool: ${preview(request.serverName)} / ${preview(request.toolName)}`;
    case 'url':
      return 'Copilot wants to access a URL.';
    default:
      return `Copilot requests permission for ${request.kind}.`;
  }
}

function permissionReason(request: CopilotSdkPermissionRequest, decisionReason: string | undefined): string | undefined {
  const parts: string[] = [];
  if ('requestSandboxBypass' in request && request.requestSandboxBypass) {
    parts.push(request.kind === 'shell' && request.requestSandboxPermissive
      ? 'Retry in permissive sandbox mode. File and process violations are recorded, not blocked. Network policy stays enforced.'
      : 'Allow this action outside the sandbox.');
    if (request.requestSandboxBypassReason) parts.push(preview(request.requestSandboxBypassReason));
  }
  if (decisionReason) parts.push(decisionReason);
  if ('intention' in request && request.intention) parts.push(preview(request.intention));
  return parts.join(' ') || undefined;
}

function hasSensitiveArguments(text: string): boolean {
  return /[\w-]\s*=|\b(?:authorization:|bearer\s|basic\s)|--?(?:password|token|secret|api-key)\b|:\/\/[^\s/]+@/i.test(text);
}

function preview(text: string): string {
  if (hasSensitiveArguments(text)) return '[details hidden]';
  return text.length > 1024 ? `${text.slice(0, 1024)}…` : text;
}

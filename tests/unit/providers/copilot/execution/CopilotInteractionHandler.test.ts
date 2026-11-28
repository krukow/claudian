import type {
  ProviderApprovalInteractionRequest,
  ProviderInteractionPort,
  ProviderQuestionInteractionRequest,
  ProviderToolPolicy,
} from '@/core/execution';
import {
  CopilotInteractionHandler,
  type CopilotSessionInteractionHandlers,
} from '@/providers/copilot/execution/CopilotInteractionHandler';
import type {
  CopilotSdkPermissionPrompt,
  CopilotSdkPermissionRequest,
  CopilotSdkUserInputRequest,
} from '@/providers/copilot/sdk/CopilotSdkPort';
import type { CopilotPermissionMode } from '@/providers/copilot/settings';

import { createDeferred } from '../sdk/FakeCopilotSdkRuntime';

interface HandlerHarness {
  readonly approvalRequests: ProviderApprovalInteractionRequest[];
  readonly approvalSignals: AbortSignal[];
  readonly dismissals: Array<{ interactionId: string; reason: string }>;
  readonly handler: CopilotSessionInteractionHandlers;
  readonly questionRequests: ProviderQuestionInteractionRequest[];
  /** Callbacks for a session the handler no longer recognizes. */
  readonly staleHandler: CopilotSessionInteractionHandlers;
  cancelTurn(): void;
  startNextTurn(): void;
}

/** Stands in for the acquired session the handler currently recognizes. */
const LIVE_SESSION_TOKEN = {};

function createHarness(options: {
  readonly answers?: Record<string, string | string[]> | null;
  readonly value?: string | null;
  readonly staleIdentity?: boolean;
  readonly hasActiveTurn?: boolean;
  readonly permissionMode?: CopilotPermissionMode;
  readonly approvalResponse?: Promise<string>;
  readonly toolPolicy?: ProviderToolPolicy;
} = {}): HandlerHarness {
  const approvalRequests: ProviderApprovalInteractionRequest[] = [];
  const approvalSignals: AbortSignal[] = [];
  const questionRequests: ProviderQuestionInteractionRequest[] = [];
  const dismissals: Array<{ interactionId: string; reason: string }> = [];
  let abortController = new AbortController();
  let turnId = 'turn-1';

  const interactionPort: ProviderInteractionPort = {
    askUserQuestion: async (request) => {
      questionRequests.push(request);
      return {
        answers: options.answers === undefined ? {} : options.answers,
        interactionId: request.interactionId,
      };
    },
    dismissInteraction: (interactionId, reason) => {
      dismissals.push({ interactionId, reason });
    },
    requestApproval: async (request, signal) => {
      approvalRequests.push(request);
      approvalSignals.push(signal);
      return {
        value: options.approvalResponse ? await options.approvalResponse
          : options.value === undefined ? 'approve-once' : options.value,
        interactionId: options.staleIdentity ? 'another-request' : request.interactionId,
      };
    },
  };

  const handler = new CopilotInteractionHandler({
    getActiveTurn: sessionToken => (
      options.hasActiveTurn === false || sessionToken !== LIVE_SESSION_TOKEN
        ? null
        : { signal: abortController.signal, turnId }
    ),
    getPermissionMode: () => options.permissionMode ?? 'ask',
    getToolPolicy: () => options.toolPolicy ?? { kind: 'provider-default' },
    interactionPort,
    sessionInstanceId: 'session-instance-1',
  });

  return {
    approvalRequests,
    approvalSignals,
    dismissals,
    handler: handler.bind(LIVE_SESSION_TOKEN),
    questionRequests,
    staleHandler: handler.bind({}),
    cancelTurn: () => abortController.abort(),
    startNextTurn: () => {
      abortController = new AbortController();
      turnId = 'turn-2';
    },
  };
}

function permissionRequest(kind: string): CopilotSdkPermissionRequest {
  if (kind === 'shell') {
    return {
      kind, canOfferSessionApproval: true, commands: [{ identifier: 'ls', readOnly: true }],
      fullCommandText: 'ls notes', hasWriteFileRedirection: false, intention: 'List notes.', possiblePaths: [], possibleUrls: [],
    };
  }
  if (kind === 'write') {
    return { kind, canOfferSessionApproval: true, diff: '', fileName: 'note.md', intention: 'Edit note.' };
  }
  return { command: 'rm -rf /', kind } as unknown as CopilotSdkPermissionRequest;
}

describe('CopilotInteractionHandler approvals', () => {
  it('cancels the human prompt when its native permission request is completed elsewhere', async () => {
    const nativeRequest = new AbortController();
    const decision = createDeferred<string>();
    const harness = createHarness({ approvalResponse: decision.promise, permissionMode: 'judge' });
    const response = harness.handler.handlePermissionRequest(permissionRequest('read'), {
      signal: nativeRequest.signal,
    });

    nativeRequest.abort();
    decision.resolve('approve-once');

    expect(await response).toMatchObject({ kind: 'reject' });
    expect(harness.approvalSignals[0].aborted).toBe(true);
  });

  it('refuses a completed native request before considering its judge recommendation', async () => {
    const nativeRequest = new AbortController();
    const harness = createHarness({ permissionMode: 'judge' });
    nativeRequest.abort();

    const response = await harness.handler.handlePermissionRequest(permissionRequest('read'), {
      autoApproval: { recommendation: 'approve' },
      signal: nativeRequest.signal,
    });

    expect(response).toMatchObject({ kind: 'reject' });
    expect(harness.approvalRequests).toEqual([]);
  });

  it('accepts an explicit judge approval without attributing it to a human', async () => {
    const harness = createHarness({ permissionMode: 'judge' });

    const result = await harness.handler.handlePermissionRequest(
      permissionRequest('shell'),
      { autoApproval: { recommendation: 'approve' } },
    );

    expect(result).toEqual({ kind: 'approve-once' });
    expect(harness.approvalRequests).toEqual([]);
  });

  it.each<[CopilotSdkPermissionPrompt | undefined]>([
    [undefined],
    [{}],
    [{ autoApproval: { recommendation: 'requireApproval' } }],
    [{ autoApproval: { recommendation: 'excluded' } }],
    [{ autoApproval: { recommendation: 'error', failureReason: 'timeout' } }],
    [{ autoApproval: { recommendation: 'error', failureReason: 'model_error' } }],
  ])('asks the user when the judge has no usable approval (%j)', async (prompt) => {
    const harness = createHarness({ value: 'reject', permissionMode: 'judge' });

    const result = await harness.handler.handlePermissionRequest(permissionRequest('shell'), prompt);

    expect(result).toEqual({ kind: 'reject', feedback: 'Denied by the user.' });
    expect(harness.approvalRequests[0]).toMatchObject({ toolName: 'shell', turnId: 'turn-1' });
  });

  it.each(['ask', 'allow-all'] as const)(
    'keeps the native callback human-driven in %s mode',
    async (permissionMode) => {
      const harness = createHarness({ value: 'reject', permissionMode });

      const result = await harness.handler.handlePermissionRequest(
        permissionRequest('shell'),
        { autoApproval: { recommendation: 'approve' } },
      );

      expect(result).toEqual({ kind: 'reject', feedback: 'Denied by the user.' });
      expect(harness.approvalRequests[0]).toMatchObject({ toolName: 'shell' });
    },
  );

  it.each(['request', 'prompt'] as const)(
    'requires a human when managed approval is flagged on the %s',
    async (source) => {
      const harness = createHarness({ value: 'reject', permissionMode: 'judge' });
      const request = {
        ...permissionRequest('shell'),
        ...(source === 'request' ? { managedApprovalRequired: true } : {}),
      };

      const result = await harness.handler.handlePermissionRequest(request, {
        autoApproval: { recommendation: 'approve' },
        ...(source === 'prompt' ? { managedApprovalRequired: true } : {}),
      });

      expect(result).toEqual({ kind: 'reject', feedback: 'Denied by the user.' });
      expect(harness.approvalRequests[0]).toMatchObject({ toolName: 'shell' });
    },
  );

  it.each<ProviderToolPolicy>([
    { kind: 'passive' },
    { kind: 'read-only' },
  ])('applies the %j policy before a judge approval', async (toolPolicy) => {
    const harness = createHarness({ permissionMode: 'judge', toolPolicy });

    const result = await harness.handler.handlePermissionRequest(
      permissionRequest('shell'),
      { autoApproval: { recommendation: 'approve' } },
    );

    expect(result).toMatchObject({ kind: 'reject', feedback: expect.stringContaining('tool policy') });
    expect(harness.approvalRequests).toEqual([]);
  });

  it.each<ProviderToolPolicy>([
    { kind: 'read-only' },
  ])('does not automatically approve an allowed read under %j', async (toolPolicy) => {
    const harness = createHarness({ value: 'reject', permissionMode: 'judge', toolPolicy });

    const result = await harness.handler.handlePermissionRequest(
      permissionRequest('read'),
      { autoApproval: { recommendation: 'approve' } },
    );

    expect(result).toEqual({ kind: 'reject', feedback: 'Denied by the user.' });
    expect(harness.approvalRequests[0]).toMatchObject({ toolName: 'read' });
  });

  it('does not approve a request after cancellation', async () => {
    const harness = createHarness({ permissionMode: 'judge' });
    harness.cancelTurn();

    const result = await harness.handler.handlePermissionRequest(
      permissionRequest('shell'),
      { autoApproval: { recommendation: 'approve' } },
    );

    expect(result).toMatchObject({ kind: 'reject' });
    expect(harness.approvalRequests).toEqual([]);
  });

  it.each(['cancel', 'replace'] as const)(
    'does not apply a delayed human approval when its turn is %s',
    async (transition) => {
      const decision = createDeferred<string>();
      const harness = createHarness({
        approvalResponse: decision.promise,
        permissionMode: 'judge',
      });
      const response = harness.handler.handlePermissionRequest(permissionRequest('shell'));
      if (transition === 'cancel') harness.cancelTurn();
      else harness.startNextTurn();
      decision.resolve('approve-once');

      expect(await response).toMatchObject({ kind: 'reject' });
      expect(harness.approvalRequests[0]).toMatchObject({ turnId: 'turn-1' });
    },
  );

  it('routes an approval to the user and maps allow to a single-use approval', async () => {
    const harness = createHarness({ value: 'approve-once' });

    await expect(harness.handler.handlePermissionRequest(permissionRequest('shell')))
      .resolves.toEqual({ approvedInteractively: true, kind: 'approve-once' });
    expect(harness.approvalRequests[0]).toMatchObject({
      description: 'Copilot wants to run a shell command.',
      decisionOptions: [
        { value: 'reject', decision: 'deny' },
        { value: 'approve-once', decision: 'allow' },
        { value: 'approve-for-session', decision: 'allow-always' },
      ],
      kind: 'approval',
      sessionInstanceId: 'session-instance-1',
      toolName: 'shell',
      turnId: 'turn-1',
    });

  });

  it('refuses an affirmative answer for a different interaction', async () => {
    const harness = createHarness({ staleIdentity: true });
    await expect(harness.handler.handlePermissionRequest(permissionRequest('write')))
      .resolves.toMatchObject({ kind: 'reject' });
  });

  it('maps allow-always to a session approval', async () => {
    const harness = createHarness({ value: 'approve-for-session' });

    await expect(harness.handler.handlePermissionRequest(permissionRequest('write')))
      .resolves.toEqual({ kind: 'approve-for-session', approval: { kind: 'write' } });
  });

  it.each([
    { canOfferSessionApproval: false }, { managedApprovalRequired: true }, { requestSandboxBypass: true },
  ])('does not offer or accept standing consent for a one-shot command: %j', async restriction => {
    const request = { ...permissionRequest('shell'), ...restriction };
    const harness = createHarness({ value: 'approve-for-session' });
    await expect(harness.handler.handlePermissionRequest(request)).resolves.toMatchObject({ kind: 'reject' });
    expect(harness.approvalRequests[0].decisionOptions.map(option => option.value)).toEqual(['reject', 'approve-once']);
  });

  it('scopes a standing MCP approval to the named server and tool', async () => {
    const harness = createHarness({ value: 'approve-for-session' });
    await expect(harness.handler.handlePermissionRequest({
      kind: 'mcp', readOnly: true, serverName: 'notes', toolName: 'getNote', toolTitle: 'Get note',
    })).resolves.toEqual({ kind: 'approve-for-session', approval: { kind: 'mcp', serverName: 'notes', toolName: 'getNote' } });
  });

  it('respects a native prompt that narrows the raw command request to one shot', async () => {
    const harness = createHarness({ value: 'approve-for-session' });
    await expect(harness.handler.handlePermissionRequest(permissionRequest('shell'), { canOfferSessionApproval: false }))
      .resolves.toMatchObject({ kind: 'reject' });
    expect(harness.approvalRequests[0].decisionOptions.map(option => option.value)).toEqual(['reject', 'approve-once']);
  });

  it.each<[string | null, string]>([
    ['reject', 'Denied by the user.'],
    ['unknown', 'Denied by the user.'],
    [null, 'Cancelled by the user.'],
  ])('rejects when the user answers %s', async (value, feedback) => {
    const harness = createHarness({ value });

    await expect(harness.handler.handlePermissionRequest(permissionRequest('shell')))
      .resolves.toEqual({ feedback, kind: 'reject' });
  });

  it('rejects without prompting when no turn is accepting approvals', async () => {
    const harness = createHarness({ hasActiveTurn: false });

    const result = await harness.handler.handlePermissionRequest(permissionRequest('shell'));

    expect(result).toMatchObject({ kind: 'reject' });
    expect(harness.approvalRequests).toHaveLength(0);
  });

  it('rejects every request under a passive tool policy', async () => {
    const harness = createHarness({ toolPolicy: { kind: 'passive' } });

    const result = await harness.handler.handlePermissionRequest(permissionRequest('read'));

    expect(result).toMatchObject({ kind: 'reject' });
    expect(harness.approvalRequests).toHaveLength(0);
  });

  /**
   * The CLI's permission kinds, named independently of the provider constant. Only `read`
   * and `url` leave nothing changed behind them.
   */
  it('rejects every permission kind a read-only turn cannot allow', async () => {
    const harness = createHarness({ toolPolicy: { kind: 'read-only' } });

    for (const kind of [
      'custom-tool',
      'extension-management',
      'extension-permission-access',
      'factory',
      'hook',
      'mcp',
      'memory',
      'shell',
      'write',
      'a-kind-added-later',
    ]) {
      await expect(harness.handler.handlePermissionRequest(permissionRequest(kind)))
        .resolves.toMatchObject({ kind: 'reject' });
    }
    expect(harness.approvalRequests).toHaveLength(0);
  });

  it('still prompts for the read-only permission kinds', async () => {
    const harness = createHarness({ toolPolicy: { kind: 'read-only' } });

    for (const kind of ['read', 'url']) {
      await expect(harness.handler.handlePermissionRequest(permissionRequest(kind)))
        .resolves.toMatchObject({ kind: 'approve-once' });
    }
    expect(harness.approvalRequests).toHaveLength(2);
  });

  it('still asks the user under the provider-default policy', async () => {
    const harness = createHarness({ toolPolicy: { kind: 'provider-default' } });

    await harness.handler.handlePermissionRequest(permissionRequest('shell'));

    expect(harness.approvalRequests).toHaveLength(1);
  });

  it('describes every permission kind it forwards', async () => {
    const harness = createHarness();

    for (const kind of ['shell', 'write', 'read', 'mcp', 'url', 'memory']) {
      await harness.handler.handlePermissionRequest(permissionRequest(kind));
    }

    expect(harness.approvalRequests.map(request => request.description)).toEqual([
      'Copilot wants to run a shell command.',
      'Copilot wants to write files.',
      'Copilot wants to read files outside its current permission scope.',
      'Copilot wants to invoke an MCP tool.',
      'Copilot wants to access a URL.',
      'Copilot requests permission for memory.',
    ]);
  });
});

describe('CopilotInteractionHandler user questions', () => {
  const question: CopilotSdkUserInputRequest = {
    choices: ['Yes', 'No'],
    question: 'Continue?',
  };

  it('forwards the question with its choices and returns the selection', async () => {
    const harness = createHarness({ answers: { 'Continue?': 'Yes' } });

    await expect(harness.handler.handleUserInputRequest(question))
      .resolves.toEqual({ answer: 'Yes', wasFreeform: false });
    expect(harness.questionRequests[0].input).toEqual({
      questions: [{
        header: 'Copilot',
        isOther: true,
        multiSelect: false,
        options: [
          { description: '', label: 'Yes', value: 'Yes' },
          { description: '', label: 'No', value: 'No' },
        ],
        question: 'Continue?',
      }],
    });
  });

  it('reports a freeform answer that is not one of the choices', async () => {
    const harness = createHarness({ answers: { 'Continue?': 'Maybe later' } });

    await expect(harness.handler.handleUserInputRequest(question))
      .resolves.toEqual({ answer: 'Maybe later', wasFreeform: true });
  });

  it('takes the first value when the surface answers with a list', async () => {
    const harness = createHarness({ answers: { 'Continue?': ['No', 'Yes'] } });

    await expect(harness.handler.handleUserInputRequest(question))
      .resolves.toEqual({ answer: 'No', wasFreeform: false });
  });

  it('answers empty when the user dismisses the question', async () => {
    const harness = createHarness({ answers: null });

    await expect(harness.handler.handleUserInputRequest(question))
      .resolves.toEqual({ answer: '', wasFreeform: true });
  });

  it('answers empty without prompting when no turn is active', async () => {
    const harness = createHarness({ hasActiveTurn: false });

    await expect(harness.handler.handleUserInputRequest(question))
      .resolves.toEqual({ answer: '', wasFreeform: true });
    expect(harness.questionRequests).toHaveLength(0);
  });

  it('disables freeform input when the request opts out', async () => {
    const harness = createHarness({ answers: { 'Continue?': 'Yes' } });

    await harness.handler.handleUserInputRequest({ ...question, allowFreeform: false });

    expect(harness.questionRequests[0].input).toMatchObject({
      questions: [expect.objectContaining({ isOther: false })],
    });
  });
});

/**
 * A CLI session Claudian dropped can still be running. Its callbacks answer on their own
 * session's terms, so a late approval or question is refused instead of being handed to
 * whichever turn is live now.
 */
describe('CopilotInteractionHandler session scoping', () => {
  it('refuses a judge approval from an obsolete session', async () => {
    const harness = createHarness({ permissionMode: 'judge' });

    const result = await harness.staleHandler.handlePermissionRequest(
      permissionRequest('shell'),
      { autoApproval: { recommendation: 'approve' } },
    );

    expect(result).toMatchObject({ kind: 'reject' });
    expect(harness.approvalRequests).toEqual([]);
  });

  it('rejects an approval from a session it no longer recognizes', async () => {
    const harness = createHarness({ value: 'approve-once' });

    await expect(harness.staleHandler.handlePermissionRequest(permissionRequest('shell')))
      .resolves.toMatchObject({ kind: 'reject' });
    expect(harness.approvalRequests).toHaveLength(0);
  });

  it('answers empty to a question from a session it no longer recognizes', async () => {
    const harness = createHarness({ answers: { 'Continue?': 'Yes' } });

    await expect(harness.staleHandler.handleUserInputRequest({
      allowFreeform: true,
      question: 'Continue?',
    } as unknown as CopilotSdkUserInputRequest))
      .resolves.toEqual({ answer: '', wasFreeform: true });
    expect(harness.questionRequests).toHaveLength(0);
  });
});

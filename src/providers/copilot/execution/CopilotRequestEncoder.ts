import { createHash } from 'node:crypto';

import type {
  ProviderExecutionRequest,
  ProviderSessionLifecycle,
  ProviderToolPolicy,
} from '../../../core/execution';
import { appendExecutionContext } from '../../../core/prompt/promptContext';
import type { CopilotPermissionMode } from '../config';
import type { CopilotReasoningEffort } from '../models';
import type {
  CopilotSdkSessionResources,
  CopilotSdkSystemMessage,
} from '../sdk/CopilotSdkPort';
import {
  COPILOT_READ_ONLY_TOOL_FILTERS,
  COPILOT_UNSUPPORTED_TOOL_FILTERS,
} from './CopilotBuiltinTools';

export interface CopilotToolSelection {
  /**
   * Explicit allow-list. An empty array denies every tool.
   *
   * Stated for every policy, because the port requires it: a session without one asks the
   * CLI for its own ambient defaults, which is the behaviour the whole runtime is built
   * to keep out.
   */
  readonly availableTools: readonly string[];
  readonly excludedTools?: readonly string[];
}

/** Every builtin the CLI registers, and nothing an MCP server or custom agent added. */
const COPILOT_EVERY_BUILTIN_FILTER = 'builtin:*';

/**
 * Translates the provider-neutral tool policy into the SDK's tool selection.
 *
 * Every branch names what it allows: `passive` denies every tool, `read-only` names the
 * tools it allows rather than the ones it denies — so a builtin this Copilot release
 * added, a platform-specific shell, or any MCP or custom tool is unavailable instead of
 * permitted — and the default policy names the widest pattern
 * the SDK defines for one source rather than by staying silent. No branch ever passes
 * `--allow-all` or an equivalent global bypass. Permission modes are separate from tool
 * availability, so Allow all cannot make an unavailable tool available.
 *
 * Only the default policy needs a deny-list, because
 * `builtin:*` matches the background-agent and workflow tools the narrower policies never
 * name. Claudian surfaces neither, so a turn that started one would run work the user can
 * neither watch nor stop.
 */
export function encodeToolSelection(policy: ProviderToolPolicy): CopilotToolSelection {
  switch (policy.kind) {
    case 'passive':
      return { availableTools: [] };
    case 'read-only':
      return { availableTools: COPILOT_READ_ONLY_TOOL_FILTERS };
    case 'provider-default':
      return {
        availableTools: [COPILOT_EVERY_BUILTIN_FILTER],
        excludedTools: COPILOT_UNSUPPORTED_TOOL_FILTERS,
      };
    default:
      return { availableTools: [] };
  }
}

/**
 * Builds the session's system message. An explicit instruction set replaces the CLI's own
 * prompt; the provider-default path appends Claudian's shared main-agent prompt.
 */
export function encodeSystemMessage(
  request: ProviderExecutionRequest,
): CopilotSdkSystemMessage {
  const instructions = request.configuration.systemInstructions;
  return {
    content: instructions.instructions,
    mode: instructions.kind === 'explicit' ? 'replace' : 'append',
  };
}

/**
 * Flattens the request's input blocks into the prompt text the CLI receives, followed by
 * the context the turn was sent with.
 *
 * The CLI reads the vault itself, but only the prompt says which note the question is
 * about and what the user had selected when they asked it, so the same context every
 * other provider carries is written in the same shared format.
 */
export function encodePrompt(request: ProviderExecutionRequest): string {
  const prompt = request.input
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
    .trim();

  return appendExecutionContext(prompt, request.context);
}

/**
 * Names the input a Copilot turn cannot carry, or null when all of it fits.
 *
 * The CLI receives a text prompt and `COPILOT_PROVIDER_CAPABILITIES` advertises no image
 * support, so an attached image reaches nothing. Sending the turn anyway without saying
 * so would answer a question about a picture the model never saw, which reads as a wrong
 * answer rather than a missing capability.
 */
export function describeUnsupportedInput(
  request: ProviderExecutionRequest,
): string | null {
  const images = request.input
    .filter((block): block is Extract<typeof block, { type: 'image' }> => (
      block.type === 'image'
    ))
    .map(block => block.image.name)
    .filter(name => name);
  if (images.length === 0) {
    return null;
  }
  return `Copilot cannot read image attachments, so ${images.join(', ')} `
    + `${images.length === 1 ? 'was' : 'were'} not sent with this message.`;
}

export function encodeReasoningEffort(
  request: ProviderExecutionRequest,
  isSupported: (effort: string) => effort is CopilotReasoningEffort,
): CopilotReasoningEffort | undefined {
  const reasoning = request.configuration.reasoning?.trim();
  return reasoning && isSupported(reasoning) ? reasoning : undefined;
}

/**
 * The inputs that a live SDK session is bound to. A change requires a new session,
 * because the CLI fixes them when the session is created.
 *
 * The resources are named by a digest rather than by their definitions: an MCP server is
 * defined with the environment entries and headers it is reached with, and this key is
 * held in memory beside a session for as long as it lives.
 */
export function encodeSessionIdentity(input: {
  readonly permissionMode?: CopilotPermissionMode;
  readonly resources?: CopilotSdkSessionResources;
  readonly toolSelection: CopilotToolSelection;
  readonly systemMessage: CopilotSdkSystemMessage;
  readonly workingDirectory: string;
}): string {
  return JSON.stringify({
    availableTools: [...input.toolSelection.availableTools].sort(),
    excludedTools: input.toolSelection.excludedTools
      ? [...input.toolSelection.excludedTools].sort()
      : null,
    permissionMode: input.permissionMode ?? 'ask',
    resources: encodeCopilotResourceDigest(input.resources),
    systemMessage: input.systemMessage,
    workingDirectory: input.workingDirectory,
  });
}

export function encodeCopilotPermissionMode(
  lifecycle: ProviderSessionLifecycle,
  policy: ProviderToolPolicy,
  mode: CopilotPermissionMode,
): CopilotPermissionMode {
  return lifecycle === 'persistent'
    && policy.kind === 'provider-default'
    ? mode
    : 'ask';
}

/**
 * Names a set of resources without spelling it out. The definitions carry the environment
 * entries and headers their servers are reached with, and this is held in memory beside a
 * session and compared for as long as one lives.
 */
export function encodeCopilotResourceDigest(
  resources: CopilotSdkSessionResources | null | undefined,
): string | null {
  if (!resources) {
    return null;
  }
  const canonical = JSON.stringify({
    mcpOAuthTokenStorage: resources.mcpOAuthTokenStorage ?? 'in-memory',
    mcpServers: Object.keys(resources.mcpServers).sort().map(name => [
      name,
      resources.mcpServers[name],
    ]),
    skillDirectories: [...resources.skillDirectories].sort(),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/**
 * Whether a session may run the MCP servers and skills the user selected.
 *
 * Only a persistent chat session can: the title, inline edit, and instruction-refinement
 * runs are ephemeral leases nobody selected a server for, and every narrowed tool policy
 * exists to hold a turn to a small set of builtins, which a server's tools would widen.
 */
export function allowsCopilotResources(
  lifecycle: ProviderSessionLifecycle,
  policy: ProviderToolPolicy,
): boolean {
  return lifecycle === 'persistent' && policy.kind === 'provider-default';
}

/**
 * The skill command a message asks for, or null when it is ordinary text.
 *
 * Only a message whose first line is a single slash-prefixed word can be one, so a note
 * that happens to start with a path is left alone.
 */
export function decodeSkillCommandInput(
  prompt: string,
): { readonly input: string; readonly name: string } | null {
  const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(prompt.trim());
  if (!match) {
    return null;
  }
  return { input: match[2]?.trim() ?? '', name: match[1] };
}

import type { ProviderExecutionRequest } from '@/core/execution';
import {
  describeUnsupportedInput,
  encodeCopilotResourceDigest,
  encodePrompt,
  encodeReasoningEffort,
  encodeSessionIdentity,
  encodeSystemMessage,
  encodeToolSelection,
} from '@/providers/copilot/execution/CopilotRequestEncoder';
import { isCopilotReasoningEffort } from '@/providers/copilot/models';

function createRequest(
  overrides: Partial<ProviderExecutionRequest> = {},
): ProviderExecutionRequest {
  return {
    configuration: {
      model: 'copilot/gpt-5',
      systemInstructions: { kind: 'main-agent', instructions: 'Resolved vault instructions.' },
    },
    input: [{ text: 'Summarize this note.', type: 'text' }],
    signal: new AbortController().signal,
    toolPolicy: { kind: 'provider-default' },
    ...overrides,
  };
}

describe('encodeToolSelection', () => {
  it('denies every tool for a passive turn', () => {
    expect(encodeToolSelection({ kind: 'passive' })).toEqual({ availableTools: [] });
  });

  /**
   * Named independently of the provider catalog: these are the tools Copilot CLI 1.0.83
   * registers for a Claudian session that cannot change anything.
   */
  it('allows only the read-only builtins for a read-only turn', () => {
    const selection = encodeToolSelection({ kind: 'read-only' });

    expect([...(selection.availableTools ?? [])].sort()).toEqual([
      'builtin:ask_user',
      'builtin:glob',
      'builtin:grep',
      'builtin:list_bash',
      'builtin:read_bash',
      'builtin:view',
      'builtin:web_fetch',
    ]);
    expect(selection.excludedTools).toBeUndefined();
  });

  it('leaves every mutating builtin out of a read-only turn', () => {
    const allowed = new Set(encodeToolSelection({ kind: 'read-only' }).availableTools ?? []);

    for (const name of [
      'bash',
      'create',
      'dynamic_workflows_manage',
      'edit',
      'factories_manage',
      'run_dynamic_workflow',
      'run_factory',
      'sql',
      'stop_bash',
      'task',
      'write_agent',
    ]) {
      expect(allowed.has(`builtin:${name}`)).toBe(false);
    }
  });

  it('denies a tool the captured catalog does not know about', () => {
    const allowed = new Set(encodeToolSelection({ kind: 'read-only' }).availableTools ?? []);

    for (const name of ['builtin:powershell', 'builtin:apply_patch', 'mcp:anything']) {
      expect(allowed.has(name)).toBe(false);
    }
  });

  it.each(['allow-list', 'unrestricted'])('fails closed for the retired %s policy', kind => {
    const policy = { kind, names: ['view', 'mcp:*', 'task'] } as unknown as ProviderExecutionRequest['toolPolicy'];
    expect(encodeToolSelection(policy)).toEqual({ availableTools: [] });
  });

  it('grants builtins only, and excludes unsupported agents and workflows across all sources', () => {
    const selection = encodeToolSelection({ kind: 'provider-default' });
    expect(selection.availableTools).toEqual(['builtin:*']);
    expect([...(selection.excludedTools ?? [])].sort()).toEqual([
      'dynamic_workflows_manage', 'factories_manage', 'list_agents', 'read_agent',
      'run_dynamic_workflow', 'run_factory', 'task', 'write_agent',
    ]);
  });

  it('leaves the task and factory families out of a read-only turn', () => {
    const allowed = new Set(encodeToolSelection({ kind: 'read-only' }).availableTools ?? []);

    for (const name of [
      'dynamic_workflows_manage',
      'factories_manage',
      'list_agents',
      'read_agent',
      'run_dynamic_workflow',
      'run_factory',
      'task',
      'write_agent',
    ]) {
      expect(allowed.has(`builtin:${name}`)).toBe(false);
      expect(allowed.has(name)).toBe(false);
    }
  });
});

describe('encodeSystemMessage', () => {
  it('replaces the CLI prompt for explicit instructions', () => {
    expect(encodeSystemMessage(createRequest({
      configuration: {
        model: 'copilot/gpt-5',
        systemInstructions: { instructions: 'Only answer in French.', kind: 'explicit', purpose: 'inline-edit' },
      },
    }))).toEqual({ content: 'Only answer in French.', mode: 'replace' });
  });

  it('appends the resolved main-agent instructions without rebuilding them', () => {
    expect(encodeSystemMessage(createRequest())).toEqual({
      mode: 'append', content: 'Resolved vault instructions.',
    });
  });
});

describe('encodePrompt', () => {
  it('joins text blocks and ignores non-text input', () => {
    expect(encodePrompt(createRequest({
      input: [
        { text: 'First line', type: 'text' },
        { image: { data: '', id: 'i', mediaType: 'image/png', name: 'a', size: 0, source: 'file' }, type: 'image' },
        { text: 'Second line', type: 'text' },
      ],
    }))).toBe('First line\nSecond line');
  });

  it('returns an empty prompt when there is no text', () => {
    expect(encodePrompt(createRequest({ input: [] }))).toBe('');
  });

  /**
   * The turn carries the note it was sent from, and the selection the user had open,
   * exactly as every other provider does: the CLI reads the vault itself, but only a
   * prompt says which note the question is about.
   */
  it('carries the linked note and the editor selection into the prompt', () => {
    const prompt = encodePrompt(createRequest({
      context: {
        selections: [{ kind: 'editor', selection: {
          mode: 'selection',
          notePath: 'Notes/Daily.md',
          selectedText: 'the selected sentence',
        } }],
        linkedContent: { path: 'Notes/Daily.md' },
      },
    }));

    expect(prompt).toContain('Summarize this note.');
    expect(prompt).toContain('Notes/Daily.md');
    expect(prompt).toContain('the selected sentence');
  });

  it('carries the browser and canvas selections into the prompt', () => {
    const prompt = encodePrompt(createRequest({
      context: {
        selections: [{ kind: 'browser', selection: {
          selectedText: 'a quoted page',
          source: 'browser',
          title: 'Page',
          url: 'https://example.test',
        } }, { kind: 'canvas', selection: { canvasPath: 'Boards/Plan.canvas', nodeIds: ['node-1'] } }],
        sessionReferences: [{ id: 'previous-chat', title: 'Prior chat', providerId: 'copilot', updatedAt: 'now' }],
      },
    }));

    expect(prompt).toContain('https://example.test');
    expect(prompt).toMatch(/https:\/\/example.test[\s\S]*Boards\/Plan.canvas[\s\S]*previous-chat/);
  });
});

describe('describeUnsupportedInput', () => {
  /**
   * `COPILOT_PROVIDER_CAPABILITIES` advertises no image support and the CLI receives a
   * text prompt, so an attached image cannot reach the turn. Dropping it silently would
   * answer a question about a picture the model never saw.
   */
  it('names the images a turn could not send', () => {
    const notice = describeUnsupportedInput(createRequest({
      input: [
        { text: 'What is in these?', type: 'text' },
        { image: { data: 'x', id: 'i1', mediaType: 'image/png', name: 'chart.png', size: 1, source: 'file' }, type: 'image' },
        { image: { data: 'y', id: 'i2', mediaType: 'image/png', name: 'photo.png', size: 1, source: 'paste' }, type: 'image' },
      ],
    }));

    expect(notice).toContain('chart.png');
    expect(notice).toContain('photo.png');
    expect(notice).toContain('Copilot');
  });

  it('says nothing about a turn whose input is entirely text', () => {
    expect(describeUnsupportedInput(createRequest())).toBeNull();
  });
});

describe('encodeReasoningEffort', () => {
  it('passes through an effort the SDK union accepts', () => {
    expect(encodeReasoningEffort(createRequest({
      configuration: {
        model: 'copilot/gpt-5',
        reasoning: ' high ',
        systemInstructions: { kind: 'main-agent', instructions: 'Fixture.' },
      },
    }), isCopilotReasoningEffort)).toBe('high');
  });

  it('drops an effort the SDK union does not declare', () => {
    expect(encodeReasoningEffort(createRequest({
      configuration: {
        model: 'copilot/gpt-5',
        reasoning: 'ultra',
        systemInstructions: { kind: 'main-agent', instructions: 'Fixture.' },
      },
    }), isCopilotReasoningEffort)).toBeUndefined();
  });
});

describe('encodeSessionIdentity', () => {
  const base = {
    systemMessage: { content: 'prompt', mode: 'append' } as const,
    toolSelection: { availableTools: ['builtin:read'] },
    workingDirectory: '/vault',
  };

  it('is stable across argument ordering', () => {
    expect(encodeSessionIdentity({
      ...base,
      toolSelection: { availableTools: ['builtin:grep', 'builtin:view'] },
    })).toBe(encodeSessionIdentity({
      ...base,
      toolSelection: { availableTools: ['builtin:view', 'builtin:grep'] },
    }));
  });

  describe('encodeCopilotResourceDigest', () => {
    const resources = {
      mcpServers: { notes: { type: 'http' as const, url: 'https://mcp.example.test' } },
      skillDirectories: [],
    };

    it('gives explicit and default in-memory token storage the same resource identity', () => {
      expect(encodeCopilotResourceDigest(resources)).toBe(encodeCopilotResourceDigest({
        ...resources, mcpOAuthTokenStorage: 'in-memory',
      }));
    });

    it('changes resource identity when native token persistence is enabled', () => {
      expect(encodeCopilotResourceDigest({
        ...resources, mcpOAuthTokenStorage: 'persistent',
      })).not.toBe(encodeCopilotResourceDigest(resources));
    });
  });

  it('changes when a session-bound input changes', () => {
    const identity = encodeSessionIdentity(base);

    expect(encodeSessionIdentity({ ...base, workingDirectory: '/other' })).not.toBe(identity);
    expect(encodeSessionIdentity({
      ...base,
      systemMessage: { content: 'other', mode: 'append' },
    })).not.toBe(identity);
    expect(encodeSessionIdentity({
      ...base,
      toolSelection: { availableTools: [] },
    })).not.toBe(identity);
  });
});

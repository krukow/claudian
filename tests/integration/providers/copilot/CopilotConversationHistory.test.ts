// @test-ci {"inputs":["tests/fixtures/copilot/history-tools.jsonl"]}
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { createHarness, createSubmission } from '@test/helpers/ChatExecutionHarness';
import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { createProviderHostFixture } from '@test/helpers/providerRuntimeHost';
import { Notice } from 'obsidian';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { SessionMetadataLoader } from '@/app/conversations/SessionMetadataLoader';
import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import { migrateSessionSidecars } from '@/app/storage/migrateSessionSidecars';
import { getDeviceSessionsPath, SESSIONS_PATH } from '@/core/bootstrap/storagePaths';
import { buildContextFromHistory } from '@/core/prompt/historyContext';
import { getUserDisplayText } from '@/core/prompt/promptContext';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { CopilotExecutionBackend } from '@/providers/copilot/execution/CopilotExecutionBackend';
import { CopilotExecutionSession } from '@/providers/copilot/execution/CopilotExecutionSession';
import { copilotProviderRegistration } from '@/providers/copilot/registration';
import { resolveCopilotHomeDirectory } from '@/providers/copilot/runtime/CopilotRuntimeEnvironment';
import { updateCopilotProviderSettings } from '@/providers/copilot/settings';

import { FakeCopilotSDKRuntime } from '../../../unit/providers/copilot/sdk/FakeCopilotSDKRuntime';

registerProviderModules([claudeProviderRegistration, copilotProviderRegistration]);

describe('Copilot history after reloading Claudian metadata', () => {
  const sessionId = 'copilot-session-1';
  const id = 'saved-chat';
  const device = `device-${'c'.repeat(64)}`;
  const inputsPath = `${SESSIONS_PATH}/${id}.inputs.json`;
  // The fork wrote this accepted input under sessions/, not beside the device metadata.
  const input = {
    schemaVersion: 1,
    id: 'accepted-input',
    state: 'accepted',
    userTurnOrdinal: 1,
    timestamp: Date.parse('2026-11-02T07:00:01.000Z'),
    rawDisplayText: 'Summarize this note.',
    canonicalText: 'Summarize this note.',
    context: { linkedContent: { path: 'garden.md' } },
    images: [],
    contentDigest: '05e73eae84ca7e9be5a94f666f39a84ab4d08c42bacd92e7f8aa09cafec62939',
  };
  const inputs = JSON.stringify({ schemaVersion: 1, conversationId: id, records: [input] }, null, 2);
  const loadWarning = 'Could not load legacy linked content. The native conversation history is still available.';
  let directory: string;
  let vault: DesktopVault;
  let transcriptPath: string;
  let transcript: string;
  let persistence: ConversationPersistenceStore;
  let repository: ConversationRepository;

  beforeEach(async () => {
    vi.mocked(Notice).mockClear();
    directory = await mkdtemp(path.join(os.tmpdir(), 'copilot-reload-'));
    for (const key of ['HOME', 'LOCALAPPDATA', 'XDG_STATE_HOME']) vi.stubEnv(key, directory);
    vault = await DesktopVault.create();
    transcriptPath = path.join(resolveCopilotHomeDirectory(vault.root), 'session-state', sessionId, 'events.jsonl');
    transcript = await readFile(path.join(__dirname, '../../../fixtures/copilot/history-tools.jsonl'), 'utf8');
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, transcript);
    await vault.write(`${getDeviceSessionsPath(device)}/${id}.meta.json`, JSON.stringify({
      id, providerId: 'copilot', title: 'Garden notes', createdAt: 1, lastActivityAt: 1,
      sessionId, selectedModel: 'copilot/gpt-5.3-codex',
    }, null, 2));
    await vault.write(inputsPath, inputs);
    await reload();
  });

  async function reload() {
    await migrateSessionSidecars(vault.files);
    persistence = new ConversationPersistenceStore(vault.files, device);
    repository = new ConversationRepository({
      getSettings: () => ({}), getVaultPath: () => vault.root, persistence,
      providers: ProviderRegistry, providerSettings: ProviderSettingsCoordinator, onConversationDeleted: async () => {},
    });
    const loader = new SessionMetadataLoader({
      sessions: persistence.metadataReader, conversations: repository,
      isUnloading: () => false, whenLayoutReady: () => {}, onConversationListChanged: () => {},
    });
    await loader.ensureLoaded([id]);
    await loader.dispose();
  }

  afterEach(async () => {
    vi.unstubAllEnvs();
    await vault.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  it('restores the linked input on upgrade and reload without changing the journal or input file', async () => {
    for (let launch = 0; launch < 2; launch++) {
      if (launch) await reload();
      expect(repository.getSync(id)?.messages).toEqual([]);
      const conversation = await repository.switchTo(id);
      expect(conversation?.linkedContentPath).toBeUndefined();
      expect(conversation?.messages.map(message => message.role === 'user' ? getUserDisplayText(message) : message.content)).toEqual([
        'Summarize this note.', 'Let me read it.The note describes a garden.', 'What grows there?', 'Roses and mint.',
      ]);
      expect(conversation?.messages[0]).toMatchObject({
        content: 'Summarize this note.', userMessageId: 'user-1', displayLinkedContentPath: 'garden.md',
      });
      expect(buildContextFromHistory([conversation!.messages[0]], { preserveCapturedContext: true }))
        .toBe('User: Summarize this note.');
      expect(conversation?.messages[2]).not.toHaveProperty('displayLinkedContentPath');
      expect(await persistence.metadataReader.loadMetadata(id)).not.toHaveProperty('messages');
    }
    expect(await readFile(transcriptPath, 'utf8')).toBe(transcript);
    expect(await vault.read(inputsPath)).toBe(inputs);
  });

  it('keeps restored linked content out of a follow-up provider request without losing native history', async () => {
    const restored = (await repository.switchTo(id))!;
    const snapshot = structuredClone(restored.messages);
    const { host, settings } = await createProviderHostFixture({
      vault, overrides: { getResolvedProviderCliPath: async () => '/fixture/copilot' },
    });
    updateCopilotProviderSettings(settings, {
      enabled: true, visibleModels: ['gpt-5.3-codex'],
      discoveredModels: [{ rawId: 'gpt-5.3-codex', displayName: 'Codex', reasoningEfforts: [], supportsReasoning: false, supportsVision: false }],
    });
    const runtime = new FakeCopilotSDKRuntime();
    const backend = new CopilotExecutionBackend(host.getRuntimeHost('copilot'), { runtime });
    const { coordinator, registry } = createHarness({ workingDirectory: vault.root, resolveBackend: () => backend });
    const execute = vi.spyOn(CopilotExecutionSession.prototype, 'execute');
    try {
      await coordinator.bindConversation({ providerId: restored.providerId, conversationId: id, resumeSeed: { providerSessionId: sessionId } });
      await coordinator.execute(createSubmission({
        rawDisplayText: 'Continue.', canonicalText: 'Continue.', context: undefined,
        configuration: { model: 'copilot/gpt-5.3-codex', systemInstructions: { kind: 'main-agent', instructions: 'Fixture.' } },
        conversationHistory: restored.messages,
      }));
      expect(runtime.lastClient?.lastSession?.prompts).toEqual(['Continue.']);
      const { displayLinkedContentPath, ...nativePrompt } = snapshot[0];
      expect(displayLinkedContentPath).toBe('garden.md');
      const history = execute.mock.calls[0][0].conversationHistory!;
      expect(history[0]).not.toHaveProperty('displayLinkedContentPath');
      expect(history).toEqual([nativePrompt, ...snapshot.slice(1)]);
      expect(restored.messages).toEqual(snapshot);
    } finally {
      execute.mockRestore();
      await coordinator.dispose();
      await registry.dispose();
    }
  });

  it.each([
    ['future format', JSON.stringify({ schemaVersion: 2, conversationId: id, records: [input] })],
    ['foreign conversation', JSON.stringify({ schemaVersion: 1, conversationId: 'other', records: [input] })],
    ['unmatched digest', inputs.replace(input.contentDigest, 'a'.repeat(64))],
    ['unconfirmed input', inputs.replace('"accepted"', '"staged"')],
    ['conflicting native id', JSON.stringify({ schemaVersion: 1, conversationId: id, records: [{ ...input, providerUserMessageId: 'user-2' }] })],
    ['wrong native id role', JSON.stringify({ schemaVersion: 1, conversationId: id, records: [{ ...input, providerAssistantMessageId: 'user-1' }] })],
    ['ambiguous inputs', JSON.stringify({ schemaVersion: 1, conversationId: id, records: [input, { ...input, id: 'alternative' }] })],
  ])('retains %s without attaching context to a native turn', async (_label, original) => {
    await vault.write(inputsPath, original);
    const conversation = await repository.switchTo(id);
    expect(conversation?.messages).toHaveLength(4);
    expect(conversation?.messages[0]).not.toHaveProperty('displayLinkedContentPath');
    expect(await vault.read(inputsPath)).toBe(original);
    expect(Notice).not.toHaveBeenCalledWith(loadWarning);
  });

  it.each(['invalid JSON', 'permission denied'])('reports %s without exposing input data or blocking history', async failure => {
    const original = failure === 'invalid JSON' ? '{"private note text":' : inputs;
    await vault.write(inputsPath, original);
    if (failure === 'permission denied') {
      const read = vault.app.vault.adapter.read.bind(vault.app.vault.adapter);
      vi.spyOn(vault.app.vault.adapter, 'read').mockImplementation(file => file === inputsPath
        ? Promise.reject(new Error('Permission denied: private path')) : read(file));
    }
    const conversation = await repository.switchTo(id);
    expect(conversation?.messages).toHaveLength(4);
    expect(conversation?.messages[0]).not.toHaveProperty('displayLinkedContentPath');
    expect(vi.mocked(Notice).mock.calls).toEqual([[loadWarning]]);
    expect(await vault.read(inputsPath)).toBe(original);
  });

  it('uses a matching native checkpoint when the local submission clock differs', async () => {
    const confirmed = { ...input, providerAssistantMessageId: 'assistant-1', timestamp: input.timestamp - 500 };
    const original = JSON.stringify({ schemaVersion: 1, conversationId: id, records: [confirmed] });
    await vault.write(inputsPath, original);
    expect((await repository.switchTo(id))?.messages[0]).toHaveProperty('displayLinkedContentPath', 'garden.md');
    expect(await vault.read(inputsPath)).toBe(original);
  });

  it('loads ordinary native history without creating a missing legacy input file', async () => {
    await vault.remove(inputsPath);
    const conversation = await repository.switchTo(id);
    expect(conversation?.messages).toHaveLength(4);
    expect(conversation?.messages[0]).not.toHaveProperty('displayLinkedContentPath');
    await repository.rename(id, 'Renamed');
    expect(await vault.exists(inputsPath)).toBe(false);
    expect(Notice).not.toHaveBeenCalledWith(loadWarning);
    expect(await readFile(transcriptPath, 'utf8')).toBe(transcript);
  });

  it('does not attach or delete a shared input when another device also owns metadata for the id', async () => {
    const otherMetadata = `${getDeviceSessionsPath(`device-${'d'.repeat(64)}`)}/${id}.meta.json`;
    await vault.write(otherMetadata, await vault.read(`${getDeviceSessionsPath(device)}/${id}.meta.json`));
    const conversation = await repository.switchTo(id);
    expect(conversation?.messages[0]).not.toHaveProperty('displayLinkedContentPath');
    await repository.delete(id);
    expect(await vault.read(inputsPath)).toBe(inputs);
    expect(await vault.exists(otherMetadata)).toBe(true);
    expect(await readFile(transcriptPath, 'utf8')).toBe(transcript);
  });

  it('retries failed hydration without deleting or resetting the conversation', async () => {
    await rm(transcriptPath);
    await expect(repository.switchTo(id)).rejects.toThrow('Could not read');
    expect(repository.getSync(id)?.sessionId).toBe(sessionId);
    expect((await persistence.metadataReader.loadMetadata(id))?.sessionId).toBe(sessionId);
    await writeFile(transcriptPath, transcript);
    expect((await repository.switchTo(id))?.messages).toHaveLength(4);
  });
});

// @test-ci {"inputs":["tests/fixtures/copilot/history-tools.jsonl"]}
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { DesktopVault } from '@test/helpers/core/DesktopVault';
import { testDate } from '@test/helpers/testClock';

import { ConversationRepository } from '@/app/conversations/ConversationRepository';
import { SessionMetadataLoader } from '@/app/conversations/SessionMetadataLoader';
import { ConversationPersistenceStore } from '@/app/storage/ConversationPersistenceStore';
import { getDeviceSessionsPath } from '@/core/bootstrap/storagePaths';
import { extractUserPromptContext, getUserDisplayText } from '@/core/prompt/promptContext';
import { ProviderRegistry } from '@/core/providers/ProviderRegistry';
import { ProviderSettingsCoordinator } from '@/core/providers/ProviderSettingsCoordinator';
import { registerProviderModules } from '@/core/providers/registerProviderModules';
import { claudeProviderRegistration } from '@/providers/claude/registration';
import { copilotProviderRegistration } from '@/providers/copilot/registration';
import { resolveCopilotHomeDirectory } from '@/providers/copilot/runtime/CopilotRuntimeEnvironment';

registerProviderModules([claudeProviderRegistration, copilotProviderRegistration]);

describe('Copilot history after reloading Claudian metadata', () => {
  const sessionId = 'copilot-session-1';
  const id = 'saved-chat';
  const device = `device-${'c'.repeat(64)}`;
  let directory: string;
  let vault: DesktopVault;
  let transcriptPath: string;
  let transcript: string;
  let persistence: ConversationPersistenceStore;
  let repository: ConversationRepository;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'copilot-reload-'));
    for (const key of ['HOME', 'LOCALAPPDATA', 'XDG_STATE_HOME']) vi.stubEnv(key, directory);
    vault = await DesktopVault.create();
    transcriptPath = path.join(resolveCopilotHomeDirectory(vault.root), 'session-state', sessionId, 'events.jsonl');
    const native = await readFile(path.join(__dirname, '../../../fixtures/copilot/history-tools.jsonl'), 'utf8');
    transcript = native.replace('"content":"Summarize this note."', `"content":${JSON.stringify('Summarize this note.\n\n<linked_content path="garden.md" />')}`);
    await mkdir(path.dirname(transcriptPath), { recursive: true });
    await writeFile(transcriptPath, transcript);
    await vault.write(`${getDeviceSessionsPath(device)}/${id}.meta.json`, JSON.stringify({
      id, providerId: 'copilot', title: 'Garden notes', createdAt: testDate().getTime(), lastActivityAt: testDate().getTime(),
      sessionId, selectedModel: 'copilot/gpt-5.3-codex', currentNote: 'garden.md',
    }));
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
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await vault.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  it('restores native turns and linked content without changing the transcript during migration', async () => {
    expect(await persistence.metadataReader.loadMetadata(id)).not.toHaveProperty('messages');
    expect(repository.getSync(id)?.messages).toEqual([]);
    const conversation = await repository.switchTo(id);
    expect(conversation?.linkedContentPath).toBe('garden.md');
    expect(conversation?.messages.map(message => message.role === 'user' ? getUserDisplayText(message) : message.content)).toEqual([
      'Summarize this note.', 'Let me read it.The note describes a garden.', 'What grows there?', 'Roses and mint.',
    ]);
    expect(conversation?.messages[0].userMessageId).toBe('user-1');
    expect(extractUserPromptContext(conversation!.messages[0].content)).toBe('<linked_content path="garden.md" />');
    expect((await repository.switchTo(id))?.messages).toHaveLength(4);
    expect(await readFile(transcriptPath, 'utf8')).toBe(transcript);
    expect(await persistence.metadataReader.loadMetadata(id)).toMatchObject({ sessionId, linkedContentPath: 'garden.md' });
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

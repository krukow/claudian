import type {
  ProviderConversationHistoryService,
  ProviderConversationSessionAvailability,
  ProviderHistoryInput,
  ProviderHistoryUpdate,
} from '../../../core/providers/types';
import { CopilotHistoryError, CopilotHistoryStore } from './CopilotHistoryStore';

export class CopilotConversationHistoryService implements ProviderConversationHistoryService {
  private readonly history = new CopilotHistoryStore();

  resolveSessionIdForConversation(conversation: ProviderHistoryInput | null): string | null {
    return conversation?.sessionId ?? null;
  }

  /**
   * A readable transcript does not prove that the CLI can resume the session.
   */
  async getConversationSessionAvailability(
    conversation: ProviderHistoryInput,
  ): Promise<ProviderConversationSessionAvailability> {
    return this.resolveSessionIdForConversation(conversation) ? 'unknown' : 'missing';
  }

  async readNativeHistoryRevision(
    conversation: ProviderHistoryInput,
    vaultPath: string | null,
  ): Promise<string | null> {
    const sessionId = this.resolveSessionIdForConversation(conversation);
    return sessionId && vaultPath ? this.history.revision(sessionId, vaultPath) : null;
  }

  async hydrateConversationHistory(
    conversation: ProviderHistoryInput,
    vaultPath: string | null,
  ): Promise<ProviderHistoryUpdate> {
    const sessionId = this.resolveSessionIdForConversation(conversation);
    if (!sessionId || conversation.messages.length > 0) return {};
    if (!vaultPath) {
      throw new CopilotHistoryError('A vault path is required to restore Copilot history.');
    }
    return { messages: await this.history.load(sessionId, vaultPath) };
  }

  isPendingForkConversation(): boolean {
    return false;
  }

  buildForkProviderState(): Record<string, unknown> {
    throw new Error('Copilot does not support forking a conversation.');
  }
}

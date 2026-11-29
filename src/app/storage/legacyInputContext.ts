import { createHash } from 'node:crypto';

import { Notice } from 'obsidian';

import { DEVICE_SESSIONS_PATH, SESSIONS_PATH } from '@/core/bootstrap/storagePaths';
import { normalizeLinkedContentPath } from '@/core/path/LinkedContentPath';
import { extractUserDisplayContent } from '@/core/prompt/promptContext';
import type { VaultFileAdapter } from '@/core/storage/VaultFileAdapter';
import { type ChatMessage, isCanonicalUserMessage } from '@/core/types';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** V1 inputs lived in the shared folder, even when their metadata belonged to one device. */
async function readLegacyInputs(adapter: VaultFileAdapter, id: string, metadataPath: string): Promise<unknown> {
  const file = `${SESSIONS_PATH}/${id}.inputs.json`;
  try {
    if (!await adapter.exists(file)) return;
    if (await adapter.exists(`${SESSIONS_PATH}/${id}.assigned.json`)) return;
    const devices = await adapter.exists(DEVICE_SESSIONS_PATH)
      ? (await adapter.listManagedFolder(DEVICE_SESSIONS_PATH)).folders : [];
    const folders = [SESSIONS_PATH, ...devices];
    if (!folders.includes(metadataPath.slice(0, metadataPath.lastIndexOf('/')))) return;
    const unambiguous = await Promise.all(folders.map(async folder => {
      const path = `${folder}/${id}.meta.json`;
      return !await adapter.exists(`${folder}/${id}.deleted.json`)
        && (await adapter.exists(path)) === (path === metadataPath);
    }));
    if (!unambiguous.every(Boolean)) return;
    return JSON.parse(await adapter.readManagedFile(file));
  } catch {
    new Notice('Could not load legacy linked content. The native conversation history is still available.');
    return;
  }
}

export async function projectLegacyInputContext(
  adapter: VaultFileAdapter, id: string, metadataPath: string, messages: ChatMessage[],
): Promise<ChatMessage[]> {
  const inputs = await readLegacyInputs(adapter, id, metadataPath);
  if (!isRecord(inputs) || inputs.schemaVersion !== 1 || inputs.conversationId !== id || !Array.isArray(inputs.records)) return messages;

  const byOrdinal = new Map<number, Record<string, unknown> | null>();
  const recordIds = new Set<string>();
  for (const record of inputs.records) {
    if (!isRecord(record) || record.schemaVersion !== 1 || typeof record.id !== 'string' || !record.id
      || recordIds.has(record.id) || typeof record.userTurnOrdinal !== 'number'
      || !Number.isSafeInteger(record.userTurnOrdinal) || record.userTurnOrdinal < 1) return messages;
    recordIds.add(record.id);
    byOrdinal.set(record.userTurnOrdinal, byOrdinal.has(record.userTurnOrdinal) ? null : record);
  }

  // Never infer a binding from text or ordinal alone: both can recur after a rewind or provider handoff.
  const nativeTurns = new Map<string, ChatMessage | null>();
  let user: ChatMessage | undefined;
  for (const message of messages) {
    const keys: string[] = [];
    if (isCanonicalUserMessage(message)) {
      user = message;
      keys.push(`time:${message.timestamp}`);
      if (message.userMessageId) keys.push(`user:${message.userMessageId}`);
    } else if (message.role === 'user') {
      user = undefined;
    } else if (!message.isAutomaticResponse && message.assistantMessageId) {
      keys.push(`assistant:${message.assistantMessageId}`);
    }
    if (!user) continue;
    for (const key of keys) {
      nativeTurns.set(key, nativeTurns.has(key) ? null : user);
    }
  }
  let ordinal = 0;
  return messages.map(message => {
    if (!isCanonicalUserMessage(message)) return message;
    const record = byOrdinal.get(++ordinal);
    if (!record || record.state !== 'accepted' || typeof record.timestamp !== 'number' || !Number.isFinite(record.timestamp)
      || record.canonicalText !== message.content || record.rawDisplayText !== (message.displayContent ?? message.content)
      || !Array.isArray(record.images) || record.images.length || message.images?.length
      || message.executionInput || message.linkedContentPath || message.currentNote || message.sessionMessage
      || extractUserDisplayContent(message.content) !== undefined || !isRecord(record.context)) return message;

    const { providerUserMessageId, providerAssistantMessageId } = record;
    if (providerUserMessageId !== undefined && (typeof providerUserMessageId !== 'string'
      || nativeTurns.get(`user:${providerUserMessageId}`) !== message)) return message;
    if (providerAssistantMessageId !== undefined && (typeof providerAssistantMessageId !== 'string'
      || nativeTurns.get(`assistant:${providerAssistantMessageId}`) !== message)) return message;
    if (providerUserMessageId === undefined && providerAssistantMessageId === undefined
      && nativeTurns.get(`time:${record.timestamp}`) !== message) return message;

    const linked = 'linkedContent' in record.context ? record.context.linkedContent : record.context.currentNote;
    const path = isRecord(linked) && (linked.content === undefined || typeof linked.content === 'string')
      ? normalizeLinkedContentPath(linked.path) : null;
    if (!path) return message;
    const digest = createHash('sha256').update(JSON.stringify({
      schemaVersion: 1, visibleText: record.rawDisplayText.replace(/\r\n?/g, '\n').normalize('NFC'), attachmentHashes: [],
    })).digest('hex');
    return digest === record.contentDigest ? { ...message, displayLinkedContentPath: path } : message;
  });
}

import type { Artifact, Chat, ChatPage, ClientEvent, Item, ServerEvent } from '@acobot/shared';
import { ownerOf } from './machines';

export function mergeItems(earlier: Item[], later: Item[]) {
  return [...new Map([...earlier, ...later].map((item) => [item.id, item])).values()].sort((a, b) => a.at - b.at);
}

const NONE: Artifact[] = [];
export type Snapshot = Extract<ServerEvent, { type: 'items' }>;

// Only the timeline and the activity panel subscribe. A partial word never redraws the inbox or composer.
// `saved` is a chat kept from the last visit, shown until the server sends it again.
export function createFeed(saved?: Snapshot) {
  let send: ((event: ClientEvent) => void) | undefined;
  const listeners = new Set<() => void>();
  const cache = new Map<string, Snapshot>();
  if (saved) cache.set(saved.chatId, saved);
  let current: string | null = null;
  let page: ChatPage | null = null;
  let tools: Item[] = [];
  let artifacts = NONE;
  const publish = (next: ChatPage | null, toolsChanged = true) => {
    if (toolsChanged) tools = next?.items.filter((i) => i.kind === 'tool') ?? [];
    page = next;
    for (const fn of listeners) fn();
  };
  let frame: number | undefined;
  const words = new Map<string, string>();
  function clearWords() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    words.clear();
  }
  function flush() {
    frame = undefined;
    if (!page || !words.size) return;
    const items = page.items.map((item) =>
      item.kind === 'message' && words.has(item.id) ? { ...item, text: item.text + words.get(item.id) } : item,
    );
    clearWords();
    publish({ ...page, items }, false);
  }
  function put(item: Item) {
    if (!page) return;
    const items = page.items.slice();
    const index = items.findIndex((i) => i.id === item.id);
    if (index >= 0) items[index] = item;
    else if (!items.length || item.at >= items.at(-1)!.at) items.push(item);
    else
      items.splice(
        items.findIndex((i) => i.at > item.at),
        0,
        item,
      );
    publish({ ...page, items }, item.kind === 'tool');
  }

  return {
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    read: (id: string) => (current === id ? page : null),
    // Keep the activity snapshot stable through streamed text.
    tools: (id: string) => (current === id ? tools : null),
    artifacts: (id?: string) => (current === id ? artifacts : NONE),
    onScreen: (): Snapshot | undefined =>
      current !== null && page ? { type: 'items', chatId: current, ...page } : undefined,
    reset() {
      send = undefined;
      cache.clear();
      clearWords();
    },
    // `owner` is the machine that connected. The others did not go away, so what is kept of their chats is still right.
    connect(write: (event: ClientEvent) => void, owner = '') {
      send = write;
      for (const id of cache.keys()) if (ownerOf(id) === owner) cache.delete(id);
      if (!current || ownerOf(current) !== owner) return;
      // The saved chat may have grown by a lot since, so that one starts again from its latest messages.
      const from = page && page !== saved ? (page.before ?? 0) : undefined;
      send({ type: 'open', chatId: current, from });
    },
    preview(chat: Chat) {
      if (chat.status === 'idle' && chat.id !== current && !cache.has(chat.id))
        send?.({ type: 'open', chatId: chat.id, preview: true });
    },
    open(chatId: string | null) {
      clearWords();
      if (chatId !== current) artifacts = NONE;
      current = chatId;
      const saved = chatId ? cache.get(chatId) : undefined;
      publish(saved ?? null);
      send?.({ type: 'open', chatId, known: saved?.version });
    },
    // Only the open chat can update the screen. A preview only fills the cache.
    receive(event: ServerEvent, size: number) {
      if (event.type === 'deleted') cache.delete(event.id);
      if (event.type === 'chat') cache.delete(event.chat.id);
      if (!('chatId' in event)) return;
      const { chatId } = event;
      if (event.type === 'artifacts') {
        if (current !== chatId) return;
        artifacts = event.artifacts;
        for (const fn of listeners) fn();
        return;
      }
      cache.delete(chatId);
      if (event.type === 'items') {
        if (event.version !== undefined && size <= 512000) {
          cache.set(chatId, event);
          if (cache.size > 12) cache.delete(cache.keys().next().value!);
        }
        if (!event.preview && current === chatId) {
          clearWords();
          publish(event);
        }
      } else if (current === chatId && page) {
        if (event.type === 'delta') {
          words.set(event.itemId, (words.get(event.itemId) ?? '') + event.text);
          frame ??= requestAnimationFrame(flush);
        } else {
          // A completed message already includes all its deltas.
          words.delete(event.item.id);
          put(event.item);
        }
      }
    },
  };
}

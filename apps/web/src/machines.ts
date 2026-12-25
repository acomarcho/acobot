import { createContext, useContext } from 'react';
import type { Chat, ClientEvent, ServerEvent } from '@acobot/shared';

// Keep old links and drafts local. Only the browser sees qualified chat IDs.
export const ownerOf = (id: string) => (id.includes(':') ? id.split(':')[0] : '');
export const scoped = (owner: string, id: string) => (owner ? `${owner}:${id}` : id);
export const localId = (id: string) => id.slice(id.indexOf(':') + 1);
export const endpoint = (owner: string, path: string) => (owner ? `/api/remote/${owner}${path}` : path);
export const Owner = createContext('');
export const useOwner = () => useContext(Owner);
export const ownedChat = (owner: string, chat: Chat) =>
  owner
    ? {
        ...chat,
        id: scoped(owner, chat.id),
        groupId: chat.groupId ? scoped(owner, chat.groupId) : null,
      }
    : chat;
export function chatPath(path: string) {
  return path.replace(/^\/api\/chats\/([\da-f-]+):([^/]+)/, (_, owner, id) => endpoint(owner, `/api/chats/${id}`));
}
export function forOwner(owner: string, event: ClientEvent): ClientEvent | undefined {
  if (!event.chatId || ownerOf(event.chatId) !== owner)
    return event.preview ? undefined : { type: 'open', chatId: null };
  return { ...event, chatId: owner ? event.chatId.slice(owner.length + 1) : event.chatId };
}
export function qualify(owner: string, event: ServerEvent): ServerEvent {
  if (!owner) return event;
  if ('chatId' in event) return { ...event, chatId: scoped(owner, event.chatId) };
  if (event.type === 'chat') return { ...event, chat: ownedChat(owner, event.chat) };
  if (event.type === 'deleted') return { ...event, id: scoped(owner, event.id) };
  return event;
}

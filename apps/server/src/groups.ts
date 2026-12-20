import { CHAT_TITLE_MAX, type Access } from '@acobot/shared';
import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { chatCols, type Db } from './db.ts';
import type { Hub } from './hub.ts';
import { chats, groups } from './schema.ts';

const name = z
  .string()
  .trim()
  .min(1)
  .max(CHAT_TITLE_MAX)
  .regex(/^[^\r\n]+$/);
const group = z.string().min(1).describe('Group ID from list_groups on this machine.');
const targets = z
  .array(z.string().min(1))
  .min(1)
  .optional()
  .describe('Chat IDs from list_chats. Omit for this chat. For remote chats pass machine and full machine:chat IDs.');

// One input contract for both engines and the receiving end of a paired connection.
export const groupTools = {
  list_groups: z.strictObject({}).describe('List groups and their chats.'),
  create_group: z.strictObject({ name }).describe('Create an empty chat group.'),
  rename_group: z.strictObject({ group, name }).describe('Rename a chat group.'),
  move_chat: z.strictObject({ group, chats: targets }).describe('Move chats into a group on their own machine.'),
  remove_chat_from_group: z
    .strictObject({ chats: targets })
    .describe('Return chats to the top level without deleting them.'),
  delete_group: z
    .strictObject({ group, deleteChats: z.boolean().optional() })
    .describe(
      'Remove a group, keeping its chats. Only set deleteChats to true when asked to permanently delete every member, including this chat if inside.',
    ),
};

export function openGroups(db: Db, hub: Hub, remove: (id: string) => Promise<boolean>) {
  const list = () => db.select().from(groups).all();
  const publish = () => hub.toAll({ type: 'groups', groups: list() });
  // Stopping sessions yields to other tool calls. Keep the checked membership fixed until it finishes.
  const deleting = new Set<string>();
  const changing = new Set<string>();
  function available(id: string | null) {
    if (id && deleting.has(id)) throw new Error('Group deletion in progress.');
  }
  function checkChat(chat: Pick<typeof chats.$inferSelect, 'id' | 'groupId'>) {
    available(chat.groupId);
    if (changing.has(chat.id)) throw new Error('Chat deletion or access change in progress.');
  }
  // A pending permission change or individual deletion must finish before a group can claim the chat.
  async function exclusive<T>(chat: typeof chats.$inferSelect, change: () => Promise<T>) {
    checkChat(chat);
    changing.add(chat.id);
    try {
      return await change();
    } finally {
      changing.delete(chat.id);
    }
  }
  function requireGroup(id: unknown) {
    if (typeof id !== 'string' || !db.select().from(groups).where(eq(groups.id, id)).get())
      throw new Error('Group not found on this machine.');
    available(id);
    return id;
  }
  async function run(tool: string, input: unknown, access: Access, caller: string, owner?: string) {
    if (!Object.hasOwn(groupTools, tool)) throw new Error('Unknown group operation.');
    const args = groupTools[tool as keyof typeof groupTools].parse(input);
    const prefix = owner ? `${owner}:` : '';
    function check(target: Access) {
      if (owner && target !== access) throw new Error('Remote chats need matching access.');
      if (access === 'ask' && target === 'full') throw new Error('Ask first chats cannot change full access chats.');
    }
    if (tool === 'list_groups') {
      const all = list().map(({ id, name }) => ({ group: id, name, chats: [] as { chat: string; title: string }[] }));
      const members = new Map(all.map((g) => [g.group, g.chats]));
      const rows = db.select({ id: chats.id, title: chats.title, groupId: chats.groupId }).from(chats).all();
      for (const row of rows)
        if (row.groupId) members.get(row.groupId)?.push({ chat: prefix + row.id, title: row.title });
      return all;
    }
    const id = 'group' in args ? requireGroup(args.group) : null;
    if ('name' in args) {
      const { name } = args;
      const group = id ?? randomUUID();
      if (id) db.update(groups).set({ name }).where(eq(groups.id, id)).run();
      else db.insert(groups).values({ id: group, name, createdAt: Date.now() }).run();
      publish();
      return { group, name };
    }
    if (tool === 'delete_group' && id) {
      const members = db.select(chatCols).from(chats).where(eq(chats.groupId, id)).all();
      for (const member of members) {
        checkChat(member);
        check(member.access);
      }
      const destroy = 'deleteChats' in args && args.deleteChats;
      if (destroy) {
        deleting.add(id);
        try {
          const ordered = members.sort((a, b) => Number(a.id === caller) - Number(b.id === caller));
          for (const member of ordered)
            if (!(await remove(member.id))) throw new Error('Could not delete a group member.');
        } finally {
          deleting.delete(id);
        }
      }
      db.delete(groups).where(eq(groups.id, id)).run();
      // ON DELETE SET NULL frees surviving chats without changing their activity times.
      if (!destroy) for (const chat of members) hub.toAll({ type: 'chat', chat: { ...chat, groupId: null } });
      publish();
      return { group: id, deleted: true, deletedChats: destroy ? members.length : 0 };
    }
    const requested = 'chats' in args ? args.chats : undefined;
    if (owner && !requested) throw new Error('Cannot move the current chat to another machine.');
    const ids = new Set(
      (requested ?? [caller]).map((address) => {
        if (!address.startsWith(prefix) || address.slice(prefix.length).includes(':'))
          throw new Error('Chats and group must be on the same machine.');
        return address.slice(prefix.length);
      }),
    );
    const selected = inArray(chats.id, [...ids]);
    const rows = db
      .select({ id: chats.id, access: chats.access, groupId: chats.groupId })
      .from(chats)
      .where(selected)
      .all();
    if (rows.length !== ids.size) throw new Error('Chat not found on this machine.');
    for (const row of rows) {
      check(row.access);
      checkChat(row);
    }
    const moved = db.update(chats).set({ groupId: id }).where(selected).returning(chatCols).all();
    for (const chat of moved) hub.toAll({ type: 'chat', chat });
    return { group: id, chats: moved.map((chat) => prefix + chat.id) };
  }
  return { list, run, requireGroup, checkChat, exclusive };
}
export type Groups = ReturnType<typeof openGroups>;

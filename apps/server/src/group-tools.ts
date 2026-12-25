// Apart from groups.ts so the CLI, which only needs these, starts without loading the database.
import { CHAT_TITLE_MAX } from '@acobot/shared';
import { z } from 'zod';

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

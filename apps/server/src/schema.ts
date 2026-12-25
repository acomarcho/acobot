// Database tables. After changing this file, run `pnpm db:generate` to create a migration.
import type { Access, Comment, Engine, Item, Status } from '@acobot/shared';
import { sql } from 'drizzle-orm';
import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

// A bot is a name and a prompt that is added to every chat it is in.
export const bots = sqliteTable('bots', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  prompt: text('prompt').notNull(),
  createdAt: integer('created_at').notNull(),
});

// A message sent to a bot in a fresh chat at set times. See automations.ts.
export const automations = sqliteTable('automations', {
  speed: text('speed').notNull().default(''),
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  text: text('text').notNull(),
  botId: text('bot_id')
    .notNull()
    .references(() => bots.id),
  engine: text('engine').$type<Engine>().notNull().default('opencode'),
  model: text('model').notNull(),
  // The model's reasoning level, or '' for its own default.
  reasoning: text('reasoning').notNull().default(''),
  access: text('access').$type<Access>().notNull(),
  // When it runs, as a cron expression on the server's clock.
  cron: text('cron').notNull(),
  on: integer('on', { mode: 'boolean' }).notNull(),
  // The moment it runs next. Empty while it is paused.
  nextAt: integer('next_at'),
  createdAt: integer('created_at').notNull(),
});

export const groups = sqliteTable('groups', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  createdAt: integer('created_at').notNull(),
});

export const chats = sqliteTable('chats', {
  speed: text('speed').notNull().default(''),
  plan: integer('plan', { mode: 'boolean' }).notNull().default(false),
  id: text('id').primaryKey(),
  botId: text('bot_id')
    .notNull()
    .references(() => bots.id),
  // The bot's prompt and memory as the chat started. Claude Code and Codex need it again when resuming a session.
  brief: text('brief'),
  pending: text('pending', { mode: 'json' }).$type<string[]>(),
  sessionId: text('session_id').notNull().unique(),
  title: text('title').notNull(),
  // The start of the last thing said, or of the error it ended on, shown under the title in the list.
  preview: text('preview').notNull().default(''),
  access: text('access').$type<Access>().notNull(),
  engine: text('engine').$type<Engine>().notNull().default('opencode'),
  model: text('model').notNull().default(''),
  // The model's reasoning level, or '' for its own default.
  reasoning: text('reasoning').notNull().default(''),
  // What the model's latest call took: what it read plus what it wrote. Empty until it answers once.
  contextUsed: integer('context_used'),
  // How many tokens the model keeps in view, as Claude Code or Codex last reported it. Empty until it does.
  contextWindow: integer('context_window'),
  status: text('status').$type<Status>().notNull(),
  // When the status last changed, so the list can show how long a chat has been working or waiting.
  statusAt: integer('status_at').notNull().default(0),
  unread: integer('unread', { mode: 'boolean' }).notNull().default(false),
  failed: integer('failed', { mode: 'boolean' }).notNull().default(false),
  // The automation that started it. Empty when a person did, and emptied when that automation is deleted.
  automationId: text('automation_id').references(() => automations.id, { onDelete: 'set null' }),
  groupId: text('group_id').references(() => groups.id, { onDelete: 'set null' }),
  createdAt: integer('created_at').notNull(),
  pinnedAt: integer('pinned_at'),
  updatedAt: integer('updated_at').notNull(),
});

// Append-only log. A step card shows up several times (started, asked, finished); the newest row per item id wins.
// drizzle/0007_history.sql adds what schema.ts cannot say: an index on the item id, and the `history` search table
// that triggers keep in step with this one.
export const events = sqliteTable(
  'events',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    chatId: text('chat_id')
      .notNull()
      .references(() => chats.id),
    item: text('item', { mode: 'json' }).$type<Item>().notNull(),
  },
  (t) => [index('events_chat').on(t.chatId, t.seq)],
);

// HTML pages bots made and showed. A copy of each is kept next to the database. See artifacts.ts.
export const artifacts = sqliteTable(
  'artifacts',
  {
    id: text('id').primaryKey(),
    chatId: text('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    // The file the bot wrote, which is also the one it edits.
    path: text('path').notNull(),
    title: text('title').notNull(),
    version: integer('version').notNull().default(1),
    // Of the kept copy, to notice changes.
    hash: text('hash').notNull(),
    comments: text('comments', { mode: 'json' }).$type<Comment[]>().notNull().default([]),
  },
  (t) => [uniqueIndex('artifacts_path').on(t.chatId, t.path)],
);

// One row per setting, like `defaultModel`.
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

// The latest version of each item, in its original position. The triggers in 0008 also maintain
// the full-text index of messages, separate from the bot's search over large command outputs.
export const chatItems = sqliteTable(
  'chat_items',
  {
    firstSeq: integer('first_seq').primaryKey(),
    chatId: text('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    id: text('id').notNull(),
    seq: integer('seq').notNull(),
    at: integer('at').notNull(),
    kind: text('kind').notNull(),
    parent: text('parent'),
    pending: integer('pending', { mode: 'boolean' }).notNull(),
    brief: text('brief', { mode: 'json' }).$type<Item>().notNull(),
  },
  (t) => [
    uniqueIndex('chat_items_id').on(t.chatId, t.id),
    index('chat_items_page').on(t.chatId, t.parent, t.at),
    index('chat_items_pending')
      .on(t.chatId)
      .where(sql`pending = 1`),
    index('chat_items_kind').on(t.chatId, t.kind, t.parent, t.at),
  ],
);

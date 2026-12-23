// HTML pages a bot makes and shows in its chat with `![Title](page.html)`. Each is kept as a copy next to the database,
// so it opens long after the bot's own file is gone. People leave comments on its elements, and send them to the chat
// in one message. Once the bot has changed its file, the copy is replaced and those comments go.
import { COMMENT_MAX, type Artifact, type Chat, type Comment, type Item, waitingComments } from '@acobot/shared';
import { and, eq } from 'drizzle-orm';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { Db } from './db.ts';
import type { Hub } from './hub.ts';
import { artifacts, chats } from './schema.ts';
import { findShown } from './shown.ts';

type Message = Extract<Item, { kind: 'message' }>;

const PICKER = `<script>${readFileSync(fileURLToPath(new URL('../assets/picker.js', import.meta.url)), 'utf8')}</script>`;
const DOCTYPE = /^\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i;
const SHOWN = /!\[([^\]]*)\]\(\s*(?:<([^>\n]+)>|([^\s)]+))/g;
const MAX_COMMENTS = 50;

// The page says what was picked, and a page can say anything. Each part becomes one short line.
const line = (max: number) => z.string().transform((text) => text.replace(/\s+/g, ' ').trim().slice(0, max));
export const newComment = z.object({
  text: z.string().trim().min(1).max(COMMENT_MAX),
  tag: line(40),
  selector: line(500),
  html: line(240),
  near: line(200),
});

const hashOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

// `dir` holds the copies. Paths a bot writes start from `home`, and `uploads` are never shown (see shown.ts).
export function openArtifacts(
  db: Db,
  hub: Hub,
  { dir, home, uploads }: { dir: string; home: string; uploads: string },
) {
  mkdirSync(dir, { recursive: true });
  const copyOf = (id: string) => join(dir, `${id}.html`);
  const row = (id: string) => db.select().from(artifacts).where(eq(artifacts.id, id)).get();
  const rows = (chatId: string) => db.select().from(artifacts).where(eq(artifacts.chatId, chatId)).all();
  const list = (chatId: string): Artifact[] =>
    rows(chatId).map(({ id, title, version, comments }) => ({ id, title, version, comments }));
  const publish = (chatId: string) => hub.toChat(chatId, { type: 'artifacts', chatId, artifacts: list(chatId) });
  function update(id: string, patch: Partial<typeof artifacts.$inferInsert>) {
    const changed = db.update(artifacts).set(patch).where(eq(artifacts.id, id)).returning().get();
    if (changed) publish(changed.chatId);
  }
  // Swapped in whole, so nobody is served half a page.
  function keep(id: string, bytes: Buffer) {
    writeFileSync(`${copyOf(id)}.new`, bytes);
    renameSync(`${copyOf(id)}.new`, copyOf(id));
  }
  const pageAt = (path: string) => {
    const shown = findShown(home, path, uploads);
    return shown?.type.startsWith('text/html') ? shown.file : null;
  };

  // The id of the artifact at `path` in this chat. A page that is older than the chat was not made in it, so it is
  // no artifact: null.
  function register(chatId: string, path: string, alt: string) {
    const file = pageAt(path);
    if (!file) return null;
    const known = db
      .select({ id: artifacts.id })
      .from(artifacts)
      .where(and(eq(artifacts.chatId, chatId), eq(artifacts.path, file)))
      .get();
    if (known) return known.id;
    const chat = db.select({ createdAt: chats.createdAt }).from(chats).where(eq(chats.id, chatId)).get();
    if (!chat || statSync(file).mtimeMs < chat.createdAt) return null;
    const bytes = readFileSync(file);
    const id = randomUUID();
    keep(id, bytes);
    const title = (alt.trim() || basename(file)).slice(0, 120);
    db.insert(artifacts)
      .values({ id, chatId, path: file, title, hash: hashOf(bytes) })
      .run();
    publish(chatId);
    return id;
  }

  return {
    get: row,
    list,

    // A finished message, with the artifacts it shows.
    note(chatId: string, item: Message): Message {
      const shown: Record<string, string> = {};
      for (const [, alt, spaced, plain] of item.text.matchAll(SHOWN)) {
        try {
          const path = decodeURI(spaced ?? plain);
          const id = register(chatId, path, alt);
          if (id) shown[path] = id;
        } catch (err) {
          // The message still counts when its page cannot be read. It shows as any other page does.
          console.error('Could not keep an artifact:', (err as Error).message);
        }
      }
      return Object.keys(shown).length ? { ...item, artifacts: shown } : item;
    },

    // Takes over what the bot changed in its files. Call it when the bot has stopped, not halfway through its edits.
    refresh(chatId: string) {
      for (const { id, path, hash, version, comments } of rows(chatId)) {
        try {
          const file = pageAt(path);
          const bytes = file && readFileSync(file);
          if (!bytes || hashOf(bytes) === hash) continue;
          keep(id, bytes);
          update(id, { hash: hashOf(bytes), version: version + 1, comments: comments.filter((c) => !c.sent) });
        } catch (err) {
          console.error('Could not update an artifact:', (err as Error).message);
        }
      }
    },

    // The page as it was last kept. With `pick` it can also say which element is under the pointer.
    page(id: string, pick: boolean) {
      if (!row(id)) return null;
      const html = readFileSync(copyOf(id), 'utf8');
      if (!pick) return html;
      const start = html.match(DOCTYPE)?.[0] ?? '';
      return start + PICKER + html.slice(start.length);
    },

    comment(id: string, comment: z.infer<typeof newComment>) {
      const { comments } = row(id)!;
      if (comments.length >= MAX_COMMENTS) throw new Error('Send these comments first.');
      update(id, { comments: [...comments, { ...comment, id: randomUUID(), sent: false }] });
    },
    uncomment(id: string, comment: string) {
      update(id, { comments: row(id)!.comments.filter((c) => c.id !== comment) });
    },

    // The comments to send now, as one message.
    batch(id: string, status: Chat['status']) {
      const { chatId, title, ...artifact } = row(id)!;
      const comments = waitingComments(artifact.comments, status);
      // The bot's own file may be gone. The copy then takes its place.
      let { path } = artifact;
      if (!pageAt(path))
        db.update(artifacts)
          .set({ path: (path = copyOf(id)) })
          .where(eq(artifacts.id, id))
          .run();
      const text = batchText(path, comments);
      return {
        chatId,
        comments,
        message: { text, files: [], batch: { artifact: id, title, comments: comments.map((c) => c.text) } },
      };
    },
    sent(id: string, sent: Comment[]) {
      const ids = new Set(sent.map((c) => c.id));
      update(id, { comments: row(id)!.comments.map((c) => (ids.has(c.id) ? { ...c, sent: true } : c)) });
    },

    // Call before the chat's rows go.
    remove(chatId: string) {
      for (const { id } of rows(chatId)) rmSync(copyOf(id), { force: true });
    },
  };
}

export type Artifacts = ReturnType<typeof openArtifacts>;

// What the bot reads. The selector stays out: once the page has changed it points at a neighbour, and bots trust it
// over the words (measured in ARTIFACTS.md).
export const batchText = (path: string, comments: Comment[]) =>
  `Comments on the artifact ${path}. Edit that file to do what each one asks, all in this turn. Change nothing else. ` +
  'The quoted words show where the element is, with its own words in [brackets].\n\n' +
  comments
    .map((c, i) => [`${i + 1}. ${c.text}`, c.html, c.near && `in “${c.near}”`].filter(Boolean).join('\n   '))
    .join('\n\n');

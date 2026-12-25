// What someone typed and has not sent yet. It lives outside the screens and is saved in this browser, so it is
// still there after opening another chat, or reloading the page.
import type { Access, Engine, FileRef } from '@acobot/shared';
import { useSyncExternalStore } from 'react';

export type Draft = {
  text: string;
  // A file still uploading has no `ref` yet. Only the ones the server took are saved.
  uploads: { key: string; name: string; ref?: FileRef }[];
  // The rest is only there for a chat not started yet: what was picked for it. `newChat` is what puts it in the
  // list of chats not sent yet; a reply that belongs to a chat is not listed there.
  botId?: string;
  engine?: Engine;
  access?: Access;
  model?: string;
  reasoning?: string;
  speed?: string;
  newChat?: boolean;
  // The group it will start in.
  group?: string;
};

const EMPTY: Draft = { text: '', uploads: [] };

// A draft counts while it has words or something attached. What was picked does not make one on its own.
export const hasContent = (draft: Draft) => Boolean(draft.text.trim() || draft.uploads.length);

const KEY = 'acobot:drafts';
const store = () => globalThis.localStorage;

// What was saved, with a draft from before a part was added getting that part empty. A broken save is ignored,
// rather than keeping the page from working.
const load = (): Record<string, Draft> => {
  try {
    const saved = JSON.parse(store()?.getItem(KEY) ?? 'null')?.drafts;
    if (!saved || typeof saved !== 'object') return {};
    return Object.fromEntries(
      Object.entries(saved).map(([id, value]) => {
        const draft = { ...EMPTY, ...(value as Draft) };
        return [id, { ...draft, uploads: Array.isArray(draft.uploads) ? draft.uploads.filter((u) => u?.ref) : [] }];
      }),
    );
  } catch {
    return {};
  }
};

// A new draft is added at the end, so the newest is last until it is read back to front.
let drafts: Record<string, Draft> = load();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

// What this tab changed or dropped and the browser would not save (private mode, a full disk). It is kept while the page
// is open.
const unsaved = new Set<string>();

const save = (id: string) => {
  unsaved.add(id);
  const kept = Object.entries(drafts)
    // What was still uploading is not a usable attachment after a reload.
    .map(([id, draft]) => [id, { ...draft, uploads: draft.uploads.filter((u) => u.ref) }] as const)
    .filter(([, draft]) => hasContent(draft));
  try {
    store().setItem(KEY, JSON.stringify({ drafts: Object.fromEntries(kept) }));
    unsaved.clear();
  } catch {}
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

// Takes over what other tabs saved, also that a draft was sent or thrown away there. What only this tab has stays: a
// file still uploading, a draft with only a pick, and what could not be saved.
const sync = () => {
  const next = load();
  for (const id of unsaved) delete next[id];
  for (const [id, draft] of Object.entries(drafts)) {
    const uploads = draft.uploads.filter((u) => !u.ref);
    if (unsaved.has(id)) next[id] = draft;
    else if (uploads.length || !hasContent(draft)) {
      const saved = next[id] ?? { ...draft, ...EMPTY };
      next[id] = { ...saved, uploads: [...saved.uploads, ...uploads] };
    }
  }
  drafts = next;
};
globalThis.addEventListener?.('storage', (event) => {
  if (event.key !== KEY) return;
  sync();
  emit();
});

export const editDraft = (id: string, patch: Partial<Draft>) => {
  sync();
  drafts = { ...drafts, [id]: { ...EMPTY, ...drafts[id], ...patch } };
  save(id);
  emit();
};

export const dropDraft = (id: string) => {
  sync();
  const { [id]: _, ...rest } = drafts;
  drafts = rest;
  save(id);
  emit();
};

// The server took the message. Take its words and files out of the box, and keep whatever was typed or attached
// while the request was in flight: that belongs to the next message.
export const clearSentDraft = (id: string, sent: { text: string; files: string[] }) => {
  const draft = draftOf(id);
  const typed = draft.text;
  const at = typed.indexOf(sent.text);
  const text = at < 0 ? typed : typed.slice(0, at) + typed.slice(at + sent.text.length);
  const uploads = draft.uploads.filter((u) => !u.ref || !sent.files.includes(u.ref.id));
  if (hasContent({ ...draft, text, uploads })) editDraft(id, { text, uploads });
  else dropDraft(id);
};

// An upload ended, with a `ref` when the server took the file. Its draft may have moved to the chat it started meanwhile.
export const endUpload = (key: string, ref?: FileRef) => {
  for (const [id, { uploads }] of Object.entries(drafts))
    if (uploads.some((u) => u.key === key))
      editDraft(id, { uploads: uploads.flatMap((u) => (u.key !== key ? [u] : ref ? [{ ...u, ref }] : [])) });
};

export const draftOf = (id: string) => (Object.hasOwn(drafts, id) ? drafts[id] : EMPTY);
export const currentDrafts = () => drafts;
export const useDraft = (id: string) => useSyncExternalStore(subscribe, () => draftOf(id));
export const useDrafts = () => useSyncExternalStore(subscribe, currentDrafts);

// The chats someone began and has not sent yet, the newest first. A reply kept for a chat is not one of these.
export const draftRows = (drafts: Record<string, Draft>) =>
  Object.entries(drafts)
    .filter(([, draft]) => draft.newChat && hasContent(draft))
    .reverse();

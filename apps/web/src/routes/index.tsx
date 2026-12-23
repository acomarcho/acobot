import { createFileRoute, Link } from '@tanstack/react-router';
import { ArrowDownToLine, ArrowLeft, PanelRight, Plus, Search, Settings } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArtifactPanel, Artifacts } from '../artifacts';
import { ChatSearch } from '../search';
import { Timeline } from '../timeline';
import { chatSections, type SidebarGroup, useApp } from '../store';
import type { Chat } from '@acobot/shared';
import { Automations } from '../automations';
import { draftRows, dropDraft, editDraft, useDrafts } from '../drafts';
import { Owner, ownerOf, scoped } from '../machines';
import {
  Blob,
  ChatTitle,
  Composer,
  DeleteDialog,
  Details,
  DraftRow,
  GroupRow,
  PinButton,
  Row,
  ThemeButton,
} from '../ui';

// `?c=` is the chat on screen, or `new` for a chat not started yet. `?d=` says which of those (`new` when the
// address has none). `?t=automations` shows the Automations tab in the sidebar instead of the chats. `?a=` is the
// artifact open next to the chat.
type Search = { c?: string; t?: 'automations'; d?: string; m?: string; a?: string };
export const Route = createFileRoute('/')({
  validateSearch: (s: Record<string, unknown>): Search => ({
    c: typeof s.c === 'string' ? s.c : undefined,
    m: typeof s.m === 'string' && /^\d+:.+/.test(s.m) ? s.m : undefined,
    d: typeof s.d === 'string' ? s.d : undefined,
    t: s.t === 'automations' ? s.t : undefined,
    a: typeof s.a === 'string' ? s.a : undefined,
  }),
  component: Home,
});

// Grok Bot layout: chat list on the left, conversation in the middle, details on the right.
// On phones the list is its own screen and a chat opens full screen.
function Home() {
  const { chats, groups, wakes, automations, feed, machines, connected } = useApp();
  const { c: open, d, t: tab, m: target, a: shown } = Route.useSearch();
  const nav = Route.useNavigate();
  const go = useCallback((id?: string) => void nav({ search: { c: id, t: tab } }), [nav, tab]);
  const latest = () => void nav({ search: { c: open, t: tab, a: shown }, replace: true });
  // Each new chat gets an id, so several can be left unsent. `?c=new` without one uses the draft called `new`.
  const draftId = d ?? 'new';
  const activeId = open === 'new' ? draftId : (open ?? '');
  const owner = ownerOf(activeId);
  const unavailable = !!owner && !connected.includes(owner);
  const label = (id: string) => (id ? (machines.find((m) => m.id === id)?.host ?? 'Disconnected') : 'Local');
  const openNew = (id: string = crypto.randomUUID(), replace = false) =>
    void nav({ search: { c: 'new', d: id, t: tab }, replace });
  // A chat made on the new-chat screen takes its place in history, so Back goes to the thread list and not to
  // the empty screen the chat started from. If the person moved on to another screen while the chat was being
  // made, it only appears in the list; it does not pull them back.
  const screen = useRef({ open, draftId, tab });
  useEffect(() => {
    screen.current = { open, draftId, tab };
  }, [open, draftId, tab]);
  const started = (id: string, fromDraft: string) => {
    const now = screen.current;
    if (now.open === 'new' && now.draftId === fromDraft) void nav({ search: { c: id, t: now.tab }, replace: true });
    else if (now.open === fromDraft) void nav({ search: { c: id, t: now.tab } });
  };
  const [searching, setSearching] = useState(false);
  // A phone has no hover. While the list is on screen, warm just the most recent
  // chats, leaving the initial render and people using data saver alone.
  useEffect(() => {
    if (open || tab || !matchMedia('(hover: none)').matches) return;
    if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
    const timer = setTimeout(() => {
      if (!document.hidden) chats.slice(0, 3).forEach(feed.preview);
    }, 250);
    return () => clearTimeout(timer);
  }, [open, tab, chats, feed]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.shiftKey ||
        !(event.metaKey || event.ctrlKey) ||
        event.key.toLowerCase() !== 'k'
      )
        return;
      event.preventDefault();
      setSearching(true);
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  const [details, setDetails] = useState(false);
  const [deleting, setDeleting] = useState<Chat | null>(null);
  const chat = chats.find((x) => x.id === open);
  const list = useSyncExternalStore(feed.subscribe, () => feed.artifacts(chat?.id));
  const artifact = list.find((x) => x.id === shown);
  // Opening adds a step to the history, so Back closes it on a phone.
  const artifacts = useMemo(
    () => ({
      list,
      open: (id: string) => {
        setDetails(false);
        void nav({ search: (now) => ({ ...now, a: id }) });
      },
    }),
    [list, nav, setDetails],
  );
  const closeArtifact = () => void nav({ search: (now) => ({ ...now, a: undefined }), replace: true });
  const allDrafts = useDrafts();
  const offlineDraft = allDrafts[activeId];
  const drafts = draftRows(allDrafts);
  const changeMachine = (machine: string) => {
    const draft = allDrafts[draftId];
    if (draft?.uploads.length) return;
    const next = scoped(machine, crypto.randomUUID());
    if (draft) {
      editDraft(next, { text: draft.text, engine: draft.engine, access: draft.access, newChat: true });
      dropDraft(draftId);
    }
    openNew(next, true);
  };
  const boxId = chat?.id ?? draftId;

  const chatId = chat?.id ?? null;

  useLayoutEffect(() => {
    feed.open(chatId);
  }, [chatId, feed]);
  useLayoutEffect(() => () => feed.open(null), [feed]);

  // The chat on screen is gone (deleted here or anywhere else): show a new chat instead.
  useEffect(() => {
    if (open && open !== 'new' && !chat && !unavailable) void nav({ search: owner ? {} : { c: 'new' }, replace: true });
  }, [open, chat, nav, unavailable, owner]);

  // The tab says how many chats have something new or need you, so it shows from other tabs too.
  const waiting = chats.filter((x) => x.unread || x.status === 'needs').length;
  useEffect(() => {
    document.title = waiting ? `(${waiting}) acobot` : 'acobot';
  }, [waiting]);

  const [expanded, setExpanded] = useState<string[]>([]);
  const [collapsed, setCollapsed] = useState<{ chat: string; group: string }>();
  if (collapsed && (collapsed.chat !== open || collapsed.group !== chat?.groupId)) setCollapsed(undefined);
  const { pinned, recent } = chatSections(chats, groups);
  const row = (x: Chat) => (
    <Row
      key={x.id}
      machine={machines.length ? label(ownerOf(x.id)) : undefined}
      chat={x}
      wake={wakes[x.id]}
      active={x.id === open}
      onClick={go}
      preview={feed.preview}
      onDelete={setDeleting}
    />
  );
  const entry = (x: Chat | SidebarGroup) => {
    if (!('members' in x)) return row(x);
    const active = chat && chat.groupId === x.id;
    const shown = (active && !collapsed) || expanded.includes(x.id);
    return (
      <GroupRow
        key={x.id}
        group={x}
        machine={machines.length ? label(ownerOf(x.id)) : undefined}
        expanded={shown}
        toggle={() => {
          if (active) setCollapsed(shown ? { chat: chat.id, group: x.id } : undefined);
          setExpanded((ids) => (shown ? ids.filter((id) => id !== x.id) : [...ids, x.id]));
        }}
      >
        {shown && x.members.map(row)}
      </GroupRow>
    );
  };

  return (
    <div className="flex h-full">
      <aside
        className={`${open ? 'hidden md:flex' : 'flex'} ${artifact ? 'lg:max-xl:hidden' : ''} w-full shrink-0 flex-col bg-sidebar pt-[env(safe-area-inset-top)] md:w-72 md:border-r md:border-border`}
      >
        <div className="flex h-14 shrink-0 items-center gap-1 px-3 md:h-12">
          <span className="mr-auto flex items-center gap-2 px-1 font-semibold">
            <Blob size={22} /> acobot
          </span>
          <button
            onClick={() => openNew()}
            aria-label="New chat"
            className="grid size-10 place-items-center rounded-full text-muted-foreground hover:bg-sidebar-accent hover:text-foreground md:size-8 md:rounded-lg"
          >
            <Plus className="size-5 md:size-4.5" />
          </button>
        </div>
        <div role="tablist" className="mx-3 mb-2 grid shrink-0 grid-cols-2 rounded-lg bg-muted p-0.5 text-sm">
          {[
            { id: undefined, name: 'Chats' },
            { id: 'automations' as const, name: 'Automations', count: automations.filter((a) => a.on).length },
          ].map((x) => (
            <button
              key={x.name}
              role="tab"
              aria-selected={tab === x.id}
              onClick={() =>
                void nav({ search: { c: open, d: open === 'new' ? draftId : undefined, t: x.id, m: target, a: shown } })
              }
              className={`rounded-md py-1.5 ${tab === x.id ? 'bg-background font-medium shadow-sm' : 'text-muted-foreground'}`}
            >
              {x.name}
              {!!x.count && ` · ${x.count}`}
            </button>
          ))}
        </div>
        {tab === 'automations' ? (
          <Automations open={open} onOpen={go} />
        ) : (
          <>
            <div className="px-3 pb-2">
              <button
                onClick={() => setSearching(true)}
                aria-label="Search chats and messages"
                aria-haspopup="dialog"
                aria-keyshortcuts="Meta+K Control+K"
                className="flex w-full items-center gap-2 rounded-xl bg-muted px-3 py-2.5 text-sm text-muted-foreground hover:text-foreground"
              >
                <Search className="size-4 shrink-0" />
                Search chats and messages
                <kbd className="ml-auto hidden text-xs md:inline">⌘K</kbd>
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-2 scroll-thin">
              {pinned.length > 0 && (
                <>
                  <h2 className="px-2.5 py-1.5 text-xs font-medium text-muted-foreground">Pinned</h2>
                  {pinned.map(entry)}
                  {(drafts.length > 0 || recent.length > 0) && (
                    <h2 className="px-2.5 pt-4 pb-1.5 text-xs font-medium text-muted-foreground">Recent</h2>
                  )}
                </>
              )}
              {drafts.map(([id, draft]) => (
                <DraftRow
                  key={id}
                  draft={draft}
                  machine={machines.length || ownerOf(id) ? label(ownerOf(id)) : undefined}
                  active={open === 'new' && draftId === id}
                  onClick={() => openNew(id)}
                  onDiscard={() => {
                    dropDraft(id);
                    // Throwing away the one on screen leaves a fresh, empty one, in place of the one thrown away.
                    if (open === 'new' && draftId === id) openNew(undefined, true);
                  }}
                />
              ))}
              {recent.map(entry)}
              {!chats.length && !groups.length && !drafts.length && (
                <button
                  onClick={() => openNew()}
                  className="mx-auto mt-10 flex flex-col items-center gap-3 text-sm text-muted-foreground"
                >
                  <Blob size={48} />
                  Start a chat
                </button>
              )}
            </div>
          </>
        )}
        <div className="border-t border-border p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <Link
            to="/settings"
            className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm hover:bg-sidebar-accent/60"
          >
            <Settings className="size-4" /> Settings
          </Link>
          <ThemeButton />
        </div>
      </aside>

      {open ? (
        <Owner.Provider value={owner}>
          <main className="flex min-w-0 flex-1 flex-col">
            <header className="flex h-14 shrink-0 items-center border-b border-border px-2 pt-[env(safe-area-inset-top)] md:gap-2 md:px-4">
              <button
                onClick={() => go()}
                aria-label="Back"
                className="grid size-10 place-items-center rounded-full hover:bg-muted md:hidden"
              >
                <ArrowLeft className="size-5" />
              </button>
              <span className="mr-1 hidden min-[375px]:block md:mr-0">
                <Blob seed={chat?.id} size={24} />
              </span>
              <div className="flex min-w-0 flex-1 items-center">
                {chat ? <ChatTitle key={chat.id} chat={chat} /> : <span className="font-medium">acobot</span>}
              </div>
              {open === 'new' && (machines.length > 0 || owner) ? (
                <select
                  aria-label="Run on"
                  value={owner}
                  disabled={!!allDrafts[draftId]?.uploads.length}
                  title={allDrafts[draftId]?.uploads.length ? 'Remove attachments to change machines' : 'Run on'}
                  onChange={(e) => changeMachine(e.target.value)}
                  className="max-w-36 rounded-lg bg-muted px-2 py-1.5 text-sm disabled:opacity-60"
                >
                  <option value="">Local</option>
                  {machines.map((m) => (
                    <option key={m.id} value={m.id} disabled={!connected.includes(m.id)}>
                      {m.host}
                      {connected.includes(m.id) ? '' : ' · Offline'}
                    </option>
                  ))}
                  {owner && !machines.some((m) => m.id === owner) && (
                    <option value={owner} disabled>
                      Disconnected
                    </option>
                  )}
                </select>
              ) : (
                owner && <span className="max-w-32 truncate text-sm text-muted-foreground">{label(owner)}</span>
              )}
              {chat && <PinButton chat={chat} />}
              {target && chat && (
                <button
                  className="grid size-10 shrink-0 place-items-center text-xs font-medium text-accent md:w-auto"
                  onClick={latest}
                  aria-label="Jump to latest"
                >
                  <ArrowDownToLine className="size-4 md:hidden" />
                  <span className="hidden md:block">Jump to latest</span>
                </button>
              )}
              <button
                aria-label="Search messages"
                onClick={() => setSearching(true)}
                className="grid size-10 shrink-0 place-items-center rounded-full hover:bg-muted md:hidden"
              >
                <Search className="size-5" />
              </button>
              {chat && (
                <button
                  onClick={() => {
                    setDetails(!details);
                    if (artifact) closeArtifact();
                  }}
                  aria-label="Details"
                  className={`grid size-10 place-items-center rounded-full hover:bg-muted ${details ? 'bg-muted' : ''}`}
                >
                  <PanelRight className="size-4.5" />
                </button>
              )}
            </header>
            {unavailable ? (
              <div className="m-auto p-6 text-center text-sm text-muted-foreground">
                {label(owner)} unavailable. Sending is paused.
                {offlineDraft && (
                  <div className="mt-4 text-left">
                    <textarea
                      aria-label="Offline draft"
                      readOnly
                      className="w-full rounded-lg border p-2"
                      value={offlineDraft.text}
                    />
                    {offlineDraft.uploads.map((file) => (
                      <div key={file.key} className="flex gap-3">
                        <span className="truncate">{file.name}</span>
                        <button
                          className="underline"
                          onClick={() =>
                            editDraft(activeId, { uploads: offlineDraft.uploads.filter((u) => u.key !== file.key) })
                          }
                        >
                          Remove
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <button className="mx-auto mt-3 block underline" onClick={() => go()}>
                  Back to chats
                </button>
              </div>
            ) : chat ? (
              <Artifacts.Provider value={artifacts}>
                <Timeline
                  key={chat.id}
                  chat={chat}
                  target={target}
                  jump={(m) => void nav({ search: { c: open, t: tab, m, a: shown }, replace: true })}
                />
              </Artifacts.Provider>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3">
                <Blob size={64} />
                <p className="font-medium">acobot</p>
              </div>
            )}
            <div className="px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6">
              {!unavailable && (chat || open === 'new') && (
                <Composer
                  key={boxId}
                  chat={chat}
                  draftId={boxId}
                  onCreated={started}
                  onReply={target ? latest : undefined}
                />
              )}
            </div>
          </main>
        </Owner.Provider>
      ) : (
        <main className="hidden flex-1 items-center justify-center md:flex">
          <Blob size={56} />
        </main>
      )}

      {searching && (
        <ChatSearch
          chats={chats}
          close={() => setSearching(false)}
          pick={(id, m) => {
            setDetails(false);
            if (m && id === open && m === target)
              document.querySelector('main [data-match]')?.scrollIntoView({ block: 'start' });
            else void nav({ search: { c: id, m } });
          }}
        />
      )}
      {deleting && <DeleteDialog chat={deleting} onClose={() => setDeleting(null)} />}

      {chat && artifact && (
        <Owner.Provider value={owner}>
          <ArtifactPanel key={artifact.id} artifact={artifact} chat={chat} onClose={closeArtifact} />
        </Owner.Provider>
      )}
      {chat && details && (
        <aside className="fixed inset-0 z-20 bg-background pt-[env(safe-area-inset-top)] lg:static lg:w-80 lg:shrink-0 lg:border-l lg:border-border lg:bg-sidebar">
          <Owner.Provider value={owner}>
            <Details key={chat.id} chat={chat} onClose={() => setDetails(false)} />
          </Owner.Provider>
        </aside>
      )}
    </div>
  );
}

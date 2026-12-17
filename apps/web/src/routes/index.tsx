import { createFileRoute, Link } from '@tanstack/react-router';
import { ArrowDownToLine, ArrowLeft, PanelRight, Plus, Search, Settings } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ChatSearch } from '../search';
import { Timeline } from '../timeline';
import { chatSections, useApp } from '../store';
import type { Chat } from '@acobot/shared';
import { Automations } from '../automations';
import { draftRows, dropDraft, useDrafts } from '../drafts';
import { Blob, ChatTitle, Composer, DeleteDialog, Details, DraftRow, PinButton, Row, ThemeButton } from '../ui';

// `?c=` is the chat on screen, or `new` for a chat not started yet. `?d=` says which of those (`new` when the
// address has none). `?t=automations` shows the Automations tab in the sidebar instead of the chats.
type Search = { c?: string; t?: 'automations'; d?: string; m?: string };
export const Route = createFileRoute('/')({
  validateSearch: (s: Record<string, unknown>): Search => ({
    c: typeof s.c === 'string' ? s.c : undefined,
    m: typeof s.m === 'string' && /^\d+:.+/.test(s.m) ? s.m : undefined,
    d: typeof s.d === 'string' ? s.d : undefined,
    t: s.t === 'automations' ? s.t : undefined,
  }),
  component: Home,
});

// Grok Bot layout: chat list on the left, conversation in the middle, details on the right.
// On phones the list is its own screen and a chat opens full screen.
function Home() {
  const { chats, wakes, automations, feed } = useApp();
  const { c: open, d, t: tab, m: target } = Route.useSearch();
  const nav = Route.useNavigate();
  const go = useCallback((id?: string) => void nav({ search: { c: id, t: tab } }), [nav, tab]);
  const latest = () => void nav({ search: { c: open, t: tab }, replace: true });
  // Each new chat gets an id, so several can be left unsent. `?c=new` without one uses the draft called `new`.
  const draftId = d ?? 'new';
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
  const drafts = draftRows(useDrafts());
  const boxId = chat?.id ?? draftId;

  const chatId = chat?.id ?? null;

  useLayoutEffect(() => {
    feed.open(chatId);
  }, [chatId, feed]);
  useLayoutEffect(() => () => feed.open(null), [feed]);

  // The chat on screen is gone (deleted here or anywhere else): show a new chat instead.
  useEffect(() => {
    if (open && open !== 'new' && !chat) void nav({ search: { c: 'new' }, replace: true });
  }, [open, chat, nav]);

  // The tab says how many chats have something new or need you, so it shows from other tabs too.
  const waiting = chats.filter((x) => x.unread || x.status === 'needs').length;
  useEffect(() => {
    document.title = waiting ? `(${waiting}) acobot` : 'acobot';
  }, [waiting]);

  const { pinned, recent } = chatSections(chats);
  const row = (x: Chat) => (
    <Row
      key={x.id}
      chat={x}
      wake={wakes[x.id]}
      active={x.id === open}
      onClick={go}
      preview={feed.preview}
      onDelete={setDeleting}
    />
  );

  return (
    <div className="flex h-full">
      <aside
        className={`${open ? 'hidden md:flex' : 'flex'} w-full shrink-0 flex-col bg-sidebar pt-[env(safe-area-inset-top)] md:w-72 md:border-r md:border-border`}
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
                void nav({ search: { c: open, d: open === 'new' ? draftId : undefined, t: x.id, m: target } })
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
                  {pinned.map(row)}
                  {(drafts.length > 0 || recent.length > 0) && (
                    <h2 className="px-2.5 pt-4 pb-1.5 text-xs font-medium text-muted-foreground">Recent</h2>
                  )}
                </>
              )}
              {drafts.map(([id, draft]) => (
                <DraftRow
                  key={id}
                  draft={draft}
                  active={open === 'new' && draftId === id}
                  onClick={() => openNew(id)}
                  onDiscard={() => {
                    dropDraft(id);
                    // Throwing away the one on screen leaves a fresh, empty one, in place of the one thrown away.
                    if (open === 'new' && draftId === id) openNew(undefined, true);
                  }}
                />
              ))}
              {recent.map(row)}
              {!chats.length && !drafts.length && (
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
                onClick={() => setDetails(!details)}
                aria-label="Details"
                className={`grid size-10 place-items-center rounded-full hover:bg-muted ${details ? 'bg-muted' : ''}`}
              >
                <PanelRight className="size-4.5" />
              </button>
            )}
          </header>
          {chat ? (
            <Timeline
              key={chat.id}
              chat={chat}
              target={target}
              jump={(m) => void nav({ search: { c: open, t: tab, m }, replace: true })}
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3">
              <Blob size={64} />
              <p className="font-medium">acobot</p>
            </div>
          )}
          <div className="mx-auto w-full max-w-3xl px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-6">
            {(chat || open === 'new') && (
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

      {chat && details && (
        <aside className="fixed inset-0 z-20 bg-background pt-[env(safe-area-inset-top)] lg:static lg:w-80 lg:shrink-0 lg:border-l lg:border-border lg:bg-sidebar">
          <Details key={chat.id} chat={chat} onClose={() => setDetails(false)} />
        </aside>
      )}
    </div>
  );
}

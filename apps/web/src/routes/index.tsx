import { createFileRoute, Link } from '@tanstack/react-router';
import {
  ArrowDownToLine,
  ArrowLeft,
  CalendarClock,
  Ellipsis,
  Layers,
  MessageSquare,
  Moon,
  Monitor,
  PanelRight,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Settings,
  SquarePen,
  Sun,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArtifactPanel, Artifacts } from '../artifacts';
import { ChatSearch } from '../search';
import { Timeline } from '../timeline';
import { Button, field, IconButton, Kbd, Menu, MOD, notify, Picker, pill, Ring } from '../kit';
import { chatSections, request, type SidebarGroup, useApp } from '../store';
import type { Chat } from '@acobot/shared';
import { Automations } from '../automations';
import { draftRows, dropDraft, editDraft, useDrafts } from '../drafts';
import { MachineFilter, useMachineFilter } from '../machine-filter';
import { endpoint, localId, Owner, ownerOf, scoped } from '../machines';
import {
  Blob,
  Composer,
  DeleteDialog,
  Details,
  DraftRow,
  GroupRow,
  pin,
  pinLabel,
  RenameDialog,
  Row,
  ThemeButton,
  useTheme,
} from '../ui';

// `?c=` is the chat on screen, or `new` for a chat not started yet. `?d=` says which of those (`new` when the
// address has none), and `?g=` the group it will start in. `?t=automations` shows the Automations tab in the sidebar
// instead of the chats. `?a=` is the artifact open next to the chat.
type Search = { c?: string; t?: 'automations'; d?: string; g?: string; m?: string; a?: string };
export const Route = createFileRoute('/')({
  validateSearch: (s: Record<string, unknown>): Search => ({
    c: typeof s.c === 'string' ? s.c : undefined,
    m: typeof s.m === 'string' && /^\d+:.+/.test(s.m) ? s.m : undefined,
    d: typeof s.d === 'string' ? s.d : undefined,
    g: typeof s.g === 'string' ? s.g : undefined,
    t: s.t === 'automations' ? s.t : undefined,
    a: typeof s.a === 'string' ? s.a : undefined,
  }),
  component: Home,
});

// The chat's name and what can be done with it. On a phone everything but Search is behind one button, so the name has
// the room.
function ChatHeader({ chat, onDelete, onDetails }: { chat: Chat; onDelete: () => void; onDetails: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const [titling, setTitling] = useState(false);
  const regenerate = () => {
    setTitling(true);
    // The socket delivers title changes in order. A late HTTP response could undo a newer edit.
    request(`/api/chats/${chat.id}/title`, {})
      .catch(notify)
      .finally(() => setTitling(false));
  };
  const pinIcon = chat.pinnedAt === null ? Pin : PinOff;
  return (
    <>
      <button
        onClick={() => setRenaming(true)}
        aria-label={`Rename chat: ${chat.title}`}
        className="group/title flex h-ctl min-w-0 items-center gap-2 rounded-md px-1.5 text-sm font-medium hover:bg-muted"
      >
        <span className="truncate">{chat.title}</span>
        <Pencil className="hidden size-3 shrink-0 text-muted-foreground pointer-fine:group-hover/title:block" />
      </button>
      {titling && <Ring label="Writing a title" className="mx-1 size-3.5 text-muted-foreground" />}
      <span className="flex-1" />
      <IconButton icon={pinIcon} label={pinLabel(chat)} onClick={() => pin(chat)} className="max-md:hidden" />
      <Menu
        label="More"
        icon={Ellipsis}
        className="max-md:order-1"
        items={[
          { name: pinLabel(chat), icon: pinIcon, run: () => pin(chat), className: 'md:hidden' },
          { name: 'Details', icon: PanelRight, run: onDetails, className: 'md:hidden' },
          { name: 'Rename', icon: Pencil, run: () => setRenaming(true) },
          { name: 'New title', icon: RefreshCw, run: regenerate },
          { name: 'Delete', icon: Trash2, run: onDelete, danger: true },
        ]}
      />
      {renaming && <RenameDialog chat={chat} onClose={() => setRenaming(false)} />}
    </>
  );
}

// Chat list on the left, conversation in the middle, details on the right.
// On phones the list is its own screen and a chat opens full screen.
function Home() {
  const { chats, groups, wakes, automations, feed, machines, connected, online } = useApp();
  const { c: open, d, g, t: tab, m: target, a: shown } = Route.useSearch();
  const nav = Route.useNavigate();
  const go = useCallback((id?: string) => void nav({ search: { c: id, t: tab } }), [nav, tab]);
  const latest = () => void nav({ search: { c: open, t: tab, a: shown }, replace: true });
  // Each new chat gets an id, so several can be left unsent. `?c=new` without one uses the draft called `new`.
  const draftId = d ?? 'new';
  const activeId = open === 'new' ? draftId : (open ?? '');
  const owner = ownerOf(activeId);
  const unavailable = !!owner && !connected.includes(owner);
  const label = (id: string) => machines.find((m) => m.id === id)?.host ?? 'Disconnected';
  const { picked, setPicked } = useMachineFilter(machines);
  const shows = useCallback((id: string) => !picked.length || picked.includes(ownerOf(id)), [picked]);
  const listed = useMemo(() => chats.filter((x) => shows(x.id)), [chats, shows]);
  // A new chat starts on a machine the list shows, so it does not go missing there.
  const startOn = picked.length && !picked.includes('') ? (picked.find((id) => connected.includes(id)) ?? '') : '';
  const openNew = (id: string = scoped(startOn, crypto.randomUUID()), replace = false, group?: string) =>
    void nav({ search: { c: 'new', d: id, g: group, t: tab }, replace });
  // A group lives on one machine, and so does every chat in it.
  const startIn = (group?: string, replace?: boolean) =>
    openNew(scoped(group ? ownerOf(group) : startOn, crypto.randomUUID()), replace, group);
  // Where the new chat on screen will start. A group deleted meanwhile leaves it at the top level.
  const newIn = open === 'new' ? groups.find((x) => x.id === g) : undefined;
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
      if (!document.hidden) listed.slice(0, 3).forEach(feed.preview);
    }, 250);
    return () => clearTimeout(timer);
  }, [open, tab, listed, feed]);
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
  const drafts = draftRows(allDrafts).filter(([id]) => shows(id));
  // The files are already on the machine they were sent to.
  const pinnedByFiles = !!allDrafts[draftId]?.uploads.length;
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
  const { dark, setDark } = useTheme();
  const showTab = (t: typeof tab) =>
    void nav({ search: { c: open, d: open === 'new' ? draftId : undefined, g, t, m: target, a: shown } });
  // From the search. A phone has room for the list or the chat, not for both.
  const findTab = (t: typeof tab) =>
    matchMedia('(min-width: 768px)').matches ? showTab(t) : void nav({ search: { t } });
  const goSettings = () => void nav({ to: '/settings' });
  const toggleDetails = () => {
    setDetails(!details);
    if (artifact) closeArtifact();
  };

  const chatId = chat?.id ?? null;

  useLayoutEffect(() => {
    feed.open(chatId);
  }, [chatId, feed]);
  useLayoutEffect(() => () => feed.open(null), [feed]);

  // The chat on screen is gone (deleted here or anywhere else): show a new chat instead. Only the server knows: a
  // notification can open a chat before the list here has it, also while the connection still looks fine.
  const unknown = online && !unavailable && open !== 'new' && !chat && open;
  useEffect(() => {
    if (!unknown) return;
    const controller = new AbortController();
    void fetch(endpoint(owner, `/api/threads/${localId(unknown)}?status=1`), controller).then(
      ({ status }) => {
        if (status === 404 && !controller.signal.aborted)
          void nav({ search: owner ? {} : { c: 'new' }, replace: true });
      },
      () => {},
    );
    return () => controller.abort();
  }, [unknown, nav, owner]);

  // The tab says how many chats have something new or need you, so it shows from other tabs too.
  const waiting = chats.filter((x) => x.unread || x.status === 'needs').length;
  useEffect(() => {
    document.title = waiting ? `(${waiting}) acobot` : 'acobot';
  }, [waiting]);

  const [expanded, setExpanded] = useState<string[]>([]);
  const [collapsed, setCollapsed] = useState<{ chat: string; group: string }>();
  const activeGroup = newIn?.id ?? chat?.groupId;
  if (collapsed && (collapsed.chat !== activeId || collapsed.group !== activeGroup)) setCollapsed(undefined);
  const { pinned, recent } = chatSections(
    listed,
    groups.filter((x) => shows(x.id)),
  );
  // With one machine picked, the filter already says which.
  const machineOf = (id: string) => (ownerOf(id) && picked.length !== 1 ? label(ownerOf(id)) : undefined);
  const row = (x: Chat) => (
    <Row
      key={x.id}
      machine={machineOf(x.id)}
      chat={x}
      wake={wakes[x.id]}
      active={x.id === open}
      onClick={go}
      preview={feed.preview}
      onDelete={setDeleting}
    />
  );
  const loose = drafts.filter(([, draft]) => !groups.some((x) => x.id === draft.group));
  const draftRow = ([id, draft]: (typeof drafts)[number]) => (
    <DraftRow
      key={id}
      draft={draft}
      machine={machineOf(id)}
      active={open === 'new' && draftId === id}
      onClick={() => openNew(id, false, draft.group)}
      onDiscard={() => {
        dropDraft(id);
        // Throwing away the one on screen leaves a fresh, empty one, in place of the one thrown away.
        if (open === 'new' && draftId === id) startIn(newIn?.id, true);
      }}
    />
  );
  const entry = (x: Chat | SidebarGroup) => {
    if (!('members' in x)) return row(x);
    const active = activeGroup === x.id;
    const unsent = drafts.filter(([, draft]) => draft.group === x.id);
    const shown = (active && !collapsed) || expanded.includes(x.id);
    return (
      <GroupRow
        key={x.id}
        group={x}
        machine={machineOf(x.id)}
        expanded={shown}
        unsent={unsent.length > 0}
        onNew={() => startIn(x.id)}
        toggle={() => {
          if (active) setCollapsed(shown ? { chat: activeId, group: x.id } : undefined);
          setExpanded((ids) => (shown ? ids.filter((id) => id !== x.id) : [...ids, x.id]));
        }}
      >
        {shown && unsent.map(draftRow)}
        {shown && x.members.map(row)}
      </GroupRow>
    );
  };

  const heading = 'px-2 pt-4 pb-1 text-2xs font-medium text-muted-foreground first:pt-1';
  const footer =
    'flex h-ctl items-center gap-2.5 rounded-md px-2 text-sm text-muted-foreground hover:bg-hover hover:text-foreground';
  return (
    <div className="flex h-full overflow-hidden">
      <aside
        className={`${open ? 'hidden md:flex' : 'flex'} ${artifact ? 'lg:max-xl:hidden' : ''} w-full shrink-0 flex-col bg-sidebar pt-[env(safe-area-inset-top)] md:w-74 md:border-r md:border-border`}
      >
        <div className="flex h-bar shrink-0 items-center gap-1 pr-2 pl-4">
          <span className="mr-auto flex items-center gap-2.5 text-sm font-semibold">
            <Blob className="size-5 max-md:size-6" /> acobot
          </span>
          <IconButton
            icon={Search}
            label="Search chats and messages"
            aria-haspopup="dialog"
            aria-keyshortcuts="Meta+K Control+K"
            data-keys={`${MOD}K`}
            onClick={() => setSearching(true)}
          />
          <IconButton icon={SquarePen} label="New chat" onClick={() => openNew()} />
        </div>
        <div className="flex h-10 shrink-0 border-b border-border pr-2 pl-4 max-md:h-12">
          <div role="tablist" className="flex shrink-0 gap-5">
            {[
              { id: undefined, name: 'Chats' },
              { id: 'automations' as const, name: 'Automations', count: automations.filter((a) => a.on).length },
            ].map((x) => (
              <button
                key={x.name}
                role="tab"
                aria-selected={tab === x.id}
                onClick={() => showTab(x.id)}
                className="-mb-px flex items-center gap-1.5 border-b border-transparent text-sm text-muted-foreground hover:text-foreground aria-selected:border-foreground aria-selected:text-foreground"
              >
                {x.name}
                {!!x.count && <span className="num text-2xs text-muted-foreground">{x.count}</span>}
              </button>
            ))}
          </div>
          {machines.length > 0 && !tab && (
            <div className="ml-auto flex min-w-0 items-center pl-3">
              <MachineFilter machines={machines} connected={connected} picked={picked} onChange={setPicked} />
            </div>
          )}
        </div>
        {tab === 'automations' ? (
          <Automations open={open} onOpen={go} />
        ) : (
          <div className="min-h-0 flex-1 overflow-y-auto py-2 pr-0 pl-2 scroll-thin pointer-coarse:pr-2">
            {pinned.length > 0 && (
              <>
                <h2 className={heading}>Pinned</h2>
                {pinned.map(entry)}
                {(loose.length > 0 || recent.length > 0) && <h2 className={heading}>Recent</h2>}
              </>
            )}
            {loose.map(draftRow)}
            {recent.map(entry)}
            {!pinned.length && !recent.length && !drafts.length && (
              // Late, because the chats of a paired machine arrive a moment after the app opens.
              <div
                className={`flex flex-col items-center gap-4 px-4 pt-16 text-center text-sm text-muted-foreground ${picked.length ? 'late' : ''}`}
              >
                {!picked.length
                  ? 'No chats yet'
                  : picked.length === 1 && picked[0] && !connected.includes(picked[0])
                    ? `${label(picked[0])} is offline`
                    : 'No chats here'}
                {picked.length ? (
                  <Button onClick={() => setPicked([])}>
                    <Layers className="size-3.5" /> All machines
                  </Button>
                ) : (
                  <Button onClick={() => openNew()}>
                    <SquarePen className="size-3.5" /> New chat
                  </Button>
                )}
              </div>
            )}
          </div>
        )}
        <div className="flex h-bar shrink-0 items-center gap-1 border-t border-border px-2 pb-[env(safe-area-inset-bottom)] box-content">
          <Link to="/settings" className={`${footer} flex-1`}>
            <Settings className="size-ico" /> Settings
          </Link>
          <ThemeButton />
        </div>
      </aside>

      {open ? (
        <Owner.Provider value={owner}>
          <main className="flex min-w-0 flex-1 flex-col">
            <header className="box-content flex h-bar shrink-0 items-center gap-1 border-b border-border px-2 pt-[env(safe-area-inset-top)] md:px-4">
              <IconButton icon={ArrowLeft} label="Back" onClick={() => go()} className="md:hidden" />
              <Blob seed={chat?.id} className="mr-0.5 size-5 max-md:size-6" />
              {chat ? (
                <ChatHeader key={chat.id} chat={chat} onDelete={() => setDeleting(chat)} onDetails={toggleDetails} />
              ) : (
                <span className="flex min-w-0 flex-1 items-center gap-1.5 px-1.5 text-sm font-medium">
                  {newIn && (
                    <>
                      <span className="truncate font-normal text-muted-foreground">{newIn.name}</span>
                      <span className="font-normal text-strong">/</span>
                    </>
                  )}
                  <span className="shrink-0">{open === 'new' ? 'New chat' : 'acobot'}</span>
                </span>
              )}
              {open === 'new' && !newIn && (machines.length > 0 || owner) ? (
                <span data-tip={pinnedByFiles ? 'Remove attachments to change machines' : undefined}>
                  <Picker
                    label="Run on"
                    value={owner}
                    disabled={pinnedByFiles}
                    onChange={changeMachine}
                    className={`${pill} h-ctl!`}
                    end
                    options={[
                      { id: '', name: 'This machine' },
                      ...machines.map((m) => ({
                        id: m.id,
                        name: m.host,
                        hint: connected.includes(m.id) ? undefined : 'Offline',
                        disabled: !connected.includes(m.id),
                      })),
                      ...(owner && !machines.some((m) => m.id === owner)
                        ? [{ id: owner, name: 'Disconnected', disabled: true }]
                        : []),
                    ]}
                  >
                    <Monitor className="size-3.5 shrink-0" />
                    <span className="max-w-32 truncate">{owner ? label(owner) : 'This machine'}</span>
                  </Picker>
                </span>
              ) : (
                owner && (
                  <span
                    className={`flex max-w-32 items-center gap-1.5 text-xs text-muted-foreground ${newIn ? 'max-md:hidden' : ''}`}
                  >
                    <Monitor className="size-3.5 shrink-0" />
                    <span className="truncate">{label(owner)}</span>
                  </span>
                )
              )}
              {target && chat && (
                <IconButton icon={ArrowDownToLine} label="Jump to latest" onClick={latest} className="text-accent!" />
              )}
              <IconButton
                icon={Search}
                label="Search messages"
                onClick={() => setSearching(true)}
                className="md:hidden"
              />
              {chat && (
                <IconButton
                  icon={PanelRight}
                  label="Details"
                  aria-pressed={details}
                  onClick={toggleDetails}
                  className="max-md:hidden"
                />
              )}
            </header>
            {unavailable ? (
              <div className="m-auto flex w-full max-w-sm flex-col items-center gap-4 p-6 text-center text-sm text-muted-foreground">
                <Monitor className="size-5" />
                {label(owner)} is offline. Sending is paused.
                {offlineDraft && (
                  <div className="w-full space-y-2 text-left">
                    <textarea
                      aria-label="Offline draft"
                      readOnly
                      className={`block h-24 w-full py-2 text-foreground ${field}`}
                      value={offlineDraft.text}
                    />
                    {offlineDraft.uploads.map((file) => (
                      <div key={file.key} className="flex items-center gap-3">
                        <span className="min-w-0 flex-1 truncate">{file.name}</span>
                        <Button
                          small
                          onClick={() =>
                            editDraft(activeId, { uploads: offlineDraft.uploads.filter((u) => u.key !== file.key) })
                          }
                        >
                          Remove
                        </Button>
                      </div>
                    ))}
                  </div>
                )}
                <Button onClick={() => go()}>Back to chats</Button>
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
              <div className="grid flex-1 place-items-center">
                <Blob className="size-12" />
              </div>
            )}
            {!unavailable && (chat || open === 'new') && (
              <div className="px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:px-12 md:pb-4">
                <div className="mx-auto max-w-3xl">
                  <Composer
                    key={boxId}
                    chat={chat}
                    draftId={boxId}
                    group={newIn?.id}
                    onCreated={started}
                    onReply={target ? latest : undefined}
                  />
                </div>
              </div>
            )}
          </main>
        </Owner.Provider>
      ) : (
        <main className="hidden flex-1 flex-col items-center justify-center gap-6 md:flex">
          <Blob className="size-12" />
          <div className="flex gap-2">
            <Button onClick={() => openNew()}>
              <SquarePen className="size-3.5" /> New chat
            </Button>
            <Button onClick={() => setSearching(true)}>
              <Search className="size-3.5" /> Search <Kbd>{MOD}K</Kbd>
            </Button>
          </div>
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
          actions={[
            { name: 'New chat', icon: SquarePen, run: () => openNew() },
            tab
              ? { name: 'Chats', icon: MessageSquare, run: () => findTab(undefined) }
              : { name: 'Automations', icon: CalendarClock, run: () => findTab('automations') },
            { name: 'Settings', icon: Settings, run: goSettings },
            { name: dark ? 'Light theme' : 'Dark theme', icon: dark ? Sun : Moon, run: () => setDark(!dark) },
          ]}
        />
      )}
      {deleting && <DeleteDialog chat={deleting} onClose={() => setDeleting(null)} />}

      {chat && artifact && (
        <Owner.Provider value={owner}>
          <ArtifactPanel key={artifact.id} artifact={artifact} chat={chat} onClose={closeArtifact} />
        </Owner.Provider>
      )}
      {chat && details && (
        <aside className="fixed inset-0 z-20 bg-background pt-[env(safe-area-inset-top)] lg:static lg:w-80 lg:shrink-0 lg:border-l lg:border-border">
          <Owner.Provider value={owner}>
            <Details
              key={chat.id}
              chat={chat}
              machine={machines.length ? (owner ? label(owner) : 'This machine') : undefined}
              onClose={() => setDetails(false)}
            />
          </Owner.Provider>
        </aside>
      )}
    </div>
  );
}

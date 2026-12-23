import {
  ACCESS,
  codexAskHint,
  CHAT_TITLE_MAX,
  ENGINES,
  type Engine,
  reasoningName,
  shownText,
  type Access,
  type Bot,
  type Chat,
  type Field,
  type FileRef,
  type Item,
  type ToolDetails,
  type Model,
  type Command,
} from '@acobot/shared';
import { code } from '@streamdown/code';
import {
  ArrowUp,
  Bot as BotIcon,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  FileIcon,
  FilePen,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  Loader2,
  Mic,
  Moon,
  Paperclip,
  Pencil,
  Pin,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  SquarePen,
  Terminal,
  Trash2,
  Wrench,
  Zap,
  X,
  type LucideIcon,
} from 'lucide-react';
import {
  createContext,
  memo,
  useCallback,
  useLayoutEffect,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type WheelEvent,
} from 'react';
import { Streamdown } from 'streamdown';
import { CommandMenu, naming, primeCommands, refreshCommands, suggest, useCommands } from './commands';
import { Batch, InMessage } from './artifacts';
import { byDay, clock, dayLabel, dayOf, elapsed } from './days';
import { clearSentDraft, type Draft, draftOf, dropDraft, editDraft, hasContent, useDraft } from './drafts';
import { hoverText } from './hover';
import { Picture } from './picture';
import { mergeItems } from './feed';
import { request, type SidebarGroup, useApp, useBots, useChatModels, useModels } from './store';
import { follows } from './scroll';
import { components as shownComponents, shownPlugins } from './shown';
import { fileUrl, isImage, uploadFile } from './upload';
import { scoped, useOwner } from './machines';
import { useVoice } from './voice';
import { tokens } from './usage';

const plugins = { code };

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <Streamdown
      className="space-y-2 break-words leading-relaxed"
      plugins={plugins}
      rehypePlugins={shownPlugins()}
      components={shownComponents}
      controls={{ table: false }}
    >
      {text}
    </Streamdown>
  );
});

// ---------- Theme ----------

const ThemeCtx = createContext<{ dark: boolean; setDark: (d: boolean) => void }>(null!);

export function ThemeProvider({ children }: { children: ReactNode }) {
  useEffect(hoverText, []);
  const [dark, set] = useState(() => localStorage.getItem('acobot-theme') !== 'light');
  const setDark = (d: boolean) => {
    localStorage.setItem('acobot-theme', d ? 'dark' : 'light');
    set(d);
  };
  // On <html>, so anything the browser shows outside the app (e.g. next to the phone keyboard) gets the theme color too.
  // theme-color paints the phone's status bar to match.
  useEffect(() => {
    const html = document.documentElement;
    html.className = dark ? 't-dark dark' : 't-light';
    const background = getComputedStyle(html).getPropertyValue('--background');
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', background);
  }, [dark]);
  return (
    <ThemeCtx.Provider value={{ dark, setDark }}>
      <div className="h-dvh bg-background text-foreground">{children}</div>
    </ThemeCtx.Provider>
  );
}

// ---------- Faces ----------

const COLORS = ['#14b8a6', '#f97316', '#8b5cf6', '#ec4899', '#3b82f6', '#ef4444', '#22c55e', '#eab308'];
const SHAPES = [
  'M50 4 90 27v46L50 96 10 73V27Z',
  'M22 8h56a14 14 0 0 1 14 14v56a14 14 0 0 1-14 14H22A14 14 0 0 1 8 78V22A14 14 0 0 1 22 8Z',
  'M50 6c26 0 44 16 44 42 0 28-20 46-46 46S6 76 6 50 24 6 50 6Z',
  'M50 4c18 26 38 44 38 62a38 38 0 0 1-76 0C12 48 32 30 50 4Z',
  'M50 8 94 88H6Z',
];
const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

// A colored shape with two eyes. The bot is always the teal hexagon; each chat gets its own face from its id.
export function Blob({ seed, size = 40 }: { seed?: string; size?: number }) {
  const h = seed ? hash(seed) : 0;
  return (
    <svg viewBox="0 0 100 100" width={size} height={size} className="shrink-0" aria-hidden>
      <path d={SHAPES[h % SHAPES.length]} fill={COLORS[(h >>> 3) % COLORS.length]} />
      <rect x="38" y="44" width="6" height="14" rx="3" fill="#111" />
      <rect x="56" y="44" width="6" height="14" rx="3" fill="#111" />
    </svg>
  );
}

// ---------- Chat list ----------

const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const when = (ms: number) => {
  const d = new Date(ms);
  const days = Math.floor((Date.now() - ms) / 86_400_000);
  if (d.toDateString() === new Date().toDateString()) return clock(ms);
  if (days < 7) return weekday.format(ms);
  return shortDate.format(ms);
};

// Ticks every second while `on`, so a timer on screen stays current.
function useNow(on: boolean) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!on) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [on]);
  return now;
}

// Busy chats say what they are doing and for how long, instead of the last thing said.
const BUSY = {
  background: { label: 'In background', text: '', dot: 'bg-ok animate-pulse' },
  working: { label: 'Working', text: '', dot: 'bg-ok animate-pulse' },
  needs: { label: 'Needs you', text: 'text-warn', dot: 'bg-warn' },
};

export function Preview({ chat, wake }: { chat: Chat; wake?: number }) {
  const now = useNow(chat.status !== 'idle' || !!wake);
  if (chat.status === 'idle' && wake && wake > now)
    return (
      <span className="flex flex-wrap gap-x-1 text-accent">
        <span>
          <Clock className="mr-1 inline size-3.5" />
          Wakes {shortDate.format(wake)},
        </span>
        <span>{clock(wake)}</span>
      </span>
    );
  if (chat.status === 'idle') return <>{chat.preview.replace(/[*`#>]/g, '')}</>;
  const busy = BUSY[chat.status];
  return (
    <span className={`tabular-nums ${busy.text}`}>
      {busy.label} · {elapsed(now - chat.statusAt)}
    </span>
  );
}

export function GroupRow({
  group,
  machine,
  expanded,
  toggle,
  children,
}: {
  group: SidebarGroup;
  machine?: string;
  expanded: boolean;
  toggle: () => void;
  children: ReactNode;
}) {
  const { name, members, updatedAt } = group;
  const unread = members.some((c) => c.unread);
  const working = members.some((c) => c.status === 'working' || c.status === 'background');
  const needs = members.some((c) => c.status === 'needs');
  const Icon = expanded ? FolderOpen : Folder;
  return (
    <div>
      <button
        className="flex min-h-14 w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left hover:bg-sidebar-accent/60"
        aria-expanded={expanded}
        onClick={toggle}
      >
        <span className="flex w-10 shrink-0 items-center gap-1 text-muted-foreground">
          <ChevronRight className={`size-4 ${expanded ? 'rotate-90' : ''}`} />
          <Icon className="size-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-1.5">
            <span className={`truncate ${unread ? 'font-semibold' : 'font-medium'}`}>{name}</span>
            <span className="text-sm text-muted-foreground">({members.length})</span>
            <span className="ml-auto shrink-0 text-xs text-muted-foreground">{when(updatedAt)}</span>
          </span>
          <span className="flex items-center gap-2 text-sm text-muted-foreground">
            {machine && <span className="truncate">{machine}</span>}
            {working && (
              <span className="size-2 shrink-0 animate-pulse rounded-full bg-ok" aria-label="Working" title="Working" />
            )}
            {needs && <span className="shrink-0 text-warn">Needs you</span>}
            {unread && <span className="ml-auto size-2 shrink-0 rounded-full bg-accent" aria-label="Unread" />}
          </span>
        </span>
      </button>
      {expanded && <div className="ml-4 border-l border-border pl-1">{children}</div>}
    </div>
  );
}

export function PinButton({ chat }: { chat: Chat }) {
  const pinned = chat.pinnedAt !== null;
  const label = pinned ? 'Unpin chat' : 'Pin chat';
  return (
    <button
      aria-label={label}
      title={label}
      onClick={() =>
        void request(`/api/chats/${chat.id}/pin`, { pinned: !pinned }).catch((error) => alert(error.message))
      }
      className="grid size-9 shrink-0 place-items-center rounded-full hover:bg-muted"
    >
      <Pin className={`size-4 ${pinned ? 'fill-current text-accent' : ''}`} />
    </button>
  );
}

// With a mouse, a trash button shows on hover. On a touch screen, swiping the row left shows Delete: the row scrolls
// sideways and snaps open or shut, so the browser does the dragging.
export const Row = memo(function Row({
  machine,
  chat,
  wake,
  active,
  onClick,
  onDelete,
  preview,
}: {
  machine?: string;
  chat: Chat;
  wake?: number;
  active: boolean;
  onClick: (id: string) => void;
  onDelete: (chat: Chat) => void;
  preview: (chat: Chat) => void;
}) {
  const unsent = hasContent(useDraft(chat.id));
  const timer = useRef<number>(0);
  useEffect(() => () => clearTimeout(timer.current), [chat.id]);
  return (
    <div className="group relative flex snap-x snap-mandatory overflow-x-hidden overscroll-x-contain rounded-xl [scrollbar-width:none] pointer-coarse:overflow-x-auto">
      <button
        onClick={() => onClick(chat.id)}
        onMouseEnter={() => (timer.current = window.setTimeout(() => preview(chat), 60))}
        onMouseLeave={() => clearTimeout(timer.current)}
        onFocus={(e) => {
          if (e.currentTarget.matches(':focus-visible')) preview(chat);
        }}
        className={`flex w-full shrink-0 snap-start items-center gap-3 px-2.5 py-2 text-left ${chat.pinnedAt !== null ? 'pr-11' : ''} ${active ? 'bg-sidebar-accent' : 'hover:bg-sidebar-accent/60'}`}
      >
        <span className="relative shrink-0">
          <Blob seed={chat.id} />
          {chat.status !== 'idle' && (
            <span
              className={`absolute -right-0.5 -bottom-0.5 size-3 rounded-full ring-2 ring-sidebar ${BUSY[chat.status].dot}`}
              aria-label={BUSY[chat.status].label}
            />
          )}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline gap-2">
            {chat.automationId && (
              <Clock
                aria-label="Started by an automation"
                className="size-3.5 shrink-0 self-center text-muted-foreground"
              />
            )}
            {unsent && (
              <FilePen
                aria-label="You have a message here that is not sent yet"
                className="size-3.5 shrink-0 self-center text-warn"
              />
            )}
            <span className={`min-w-0 flex-1 truncate ${chat.unread ? 'font-semibold' : 'font-medium'}`}>
              {chat.title}
            </span>
            <span className="shrink-0 text-xs text-muted-foreground group-hover:invisible">{when(chat.updatedAt)}</span>
          </span>
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
              {machine && <span className="font-medium text-foreground">{machine} · </span>}
              <Preview chat={chat} wake={wake} />
            </span>
            {chat.unread && (
              <span className="size-2 shrink-0 rounded-full bg-accent group-hover:invisible" aria-label="Unread" />
            )}
          </span>
        </span>
      </button>
      {chat.pinnedAt !== null && (
        <div className="absolute top-1/2 right-1 -translate-y-1/2">
          <PinButton chat={chat} />
        </div>
      )}
      <button
        onClick={() => onDelete(chat)}
        aria-label="Delete chat"
        className={`absolute top-1/2 ${chat.pinnedAt !== null ? 'right-11' : 'right-2'} grid size-8 -translate-y-1/2 place-items-center rounded-lg text-muted-foreground opacity-0 group-hover:opacity-100 hover:text-bad focus-visible:opacity-100 pointer-coarse:hidden`}
      >
        <Trash2 className="size-4" />
      </button>
      <button
        // Shut the row again, so it is closed whether the chat is deleted or not.
        onClick={(e) => (e.currentTarget.parentElement!.scrollTo({ left: 0, behavior: 'smooth' }), onDelete(chat))}
        className="hidden w-20 shrink-0 snap-end bg-bad text-sm font-medium text-white pointer-coarse:block"
      >
        Delete
      </button>
    </div>
  );
});

// A chat someone began and has not sent yet. Opening it brings back what was typed; its button throws it away.
export function DraftRow({
  machine,
  draft,
  active,
  onClick,
  onDiscard,
}: {
  draft: Draft;
  machine?: string;
  active: boolean;
  onClick: () => void;
  onDiscard: () => void;
}) {
  const title = draft.text.trim().split('\n')[0] || 'New chat';
  const attached = draft.uploads.length;
  return (
    <div
      className={`group relative flex items-center rounded-xl ${active ? 'bg-sidebar-accent' : 'hover:bg-sidebar-accent/60'}`}
    >
      <button onClick={onClick} className="flex min-w-0 flex-1 items-center gap-3 px-2.5 py-2 pr-10 text-left">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-muted text-warn">
          <SquarePen className="size-4" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{title}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {machine && `${machine} · `}Not sent yet{attached > 0 && ` · ${attached} attached`}
          </span>
        </span>
      </button>
      <button
        onClick={onDiscard}
        aria-label="Discard draft"
        title="Discard draft"
        className="absolute top-1/2 right-2 grid size-8 -translate-y-1/2 place-items-center rounded-lg text-muted-foreground opacity-0 group-hover:opacity-100 hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100 pointer-coarse:opacity-100"
      >
        <X className="size-4" />
      </button>
    </div>
  );
}

// Asks before a chat is deleted for good. Cancel, Esc or a tap outside closes it.
export function DeleteDialog({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const { deleteChat } = useApp();
  const ref = useRef<HTMLDialogElement>(null);
  const [error, setError] = useState('');
  useEffect(() => ref.current?.showModal(), []);
  const close = () => ref.current?.close();
  // A deleted chat takes its unsent reply with it.
  const confirm = () =>
    deleteChat(chat.id).then(
      () => (dropDraft(chat.id), close()),
      (err: Error) => setError(err.message),
    );
  return (
    <dialog
      ref={ref}
      onClose={onClose}
      onClick={(e) => e.target === ref.current && close()}
      className="m-auto w-[min(24rem,calc(100%-2rem))] rounded-2xl bg-card text-foreground backdrop:bg-black/50"
    >
      <div className="p-5">
        <h2 className="font-semibold">Delete chat?</h2>
        <p className="mt-2 text-sm break-words text-muted-foreground">
          "{chat.title}" and everything in it will be deleted for good.
        </p>
        {error && <p className="mt-2 text-sm text-bad">{error}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={close} className="rounded-lg px-3 py-1.5 text-sm hover:bg-muted">
            Cancel
          </button>
          <button onClick={confirm} className="rounded-lg bg-bad px-3 py-1.5 text-sm font-medium text-white">
            Delete
          </button>
        </div>
      </div>
    </dialog>
  );
}

export function SearchBox({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <label className="flex items-center gap-2 rounded-lg bg-muted px-2.5 py-1.5 text-sm text-muted-foreground">
      <Search className="size-4 shrink-0" />
      <input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder="Search"
        className="w-full bg-transparent text-foreground outline-none placeholder:text-muted-foreground"
      />
    </label>
  );
}

export function Toggle({ on }: { on: boolean }) {
  return (
    <span
      className={`ml-auto flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition ${on ? 'bg-accent' : 'bg-muted-foreground/40'}`}
    >
      <span className={`size-4 rounded-full bg-white transition ${on ? 'translate-x-4' : ''}`} />
    </span>
  );
}

export function ThemeButton() {
  const { dark, setDark } = useContext(ThemeCtx);
  return (
    <button
      onClick={() => setDark(!dark)}
      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm hover:bg-sidebar-accent/60"
    >
      <Moon className="size-4" /> Dark mode
      <Toggle on={dark} />
    </button>
  );
}

// ---------- Conversation ----------

const ICON: Record<string, LucideIcon> = {
  shell: Terminal,
  read: FileText,
  edit: FilePen,
  write: FilePen,
  patch: FilePen,
  glob: Search,
  grep: Search,
  webfetch: Globe,
  websearch: Globe,
};
const VERB: Record<string, string> = {
  shell: 'Ran',
  read: 'Read',
  edit: 'Edited',
  write: 'Wrote',
  patch: 'Edited',
  glob: 'Searched',
  grep: 'Searched',
  webfetch: 'Opened',
  websearch: 'Searched',
};
const JOB_LABEL = {
  running: 'Running',
  completed: 'Completed',
  cancelled: 'Cancelled',
  error: 'Failed',
  unknown: 'Result unavailable',
};
const ASKED: Record<string, string> = {
  once: 'You allowed',
  always: 'You always allow',
  reject: 'You declined',
  expired: 'Expired',
};

type Tool = Extract<Item, { kind: 'tool' }>;

// The steps a subagent took, by the id of the card that started it. A card that has any opens even while running.
const ChatIdCtx = createContext('');
const emptySteps = new Map<string, Tool[]>();
const NestedCtx = createContext<Map<string, Tool[]>>(emptySteps);
function nestedOf(items: Item[]) {
  const nested = new Map<string, Tool[]>();
  for (const item of items) {
    if (!item.parent || item.kind !== 'tool') continue;
    const steps = nested.get(item.parent);
    if (steps) steps.push(item);
    else nested.set(item.parent, [item]);
  }
  return nested.size ? nested : emptySteps;
}

const Step = memo(function Step({ part }: { part: Tool }) {
  const chatId = useContext(ChatIdCtx);
  const live = useContext(NestedCtx).get(part.id) ?? [];
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<ToolDetails>();
  const [error, setError] = useState(false);
  // An expanded subagent can finish after its children loaded. Fetch its new report too.
  const needsDetails = (part.hasOutput && !details?.output) || (Boolean(part.steps) && !details);
  useEffect(() => {
    if (!open || !needsDetails) return;
    const controller = new AbortController();
    request<ToolDetails>(
      '/api/chats/' + chatId + '/tools/' + encodeURIComponent(part.id),
      undefined,
      controller.signal,
    ).then(setDetails, () => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [chatId, part.id, part.hasOutput, open, needsDetails]);
  const nested = details ? (mergeItems(details.children, live) as Tool[]) : live;
  const count = Math.max(part.steps ?? 0, nested.length);
  const output = part.output || details?.output;
  const Icon = ICON[part.name] ?? Wrench;
  const openable = Boolean(part.hasOutput || output || count);
  return (
    <div>
      <button
        onClick={() => {
          if (openable) {
            setError(false);
            setOpen(!open);
          }
        }}
        aria-expanded={openable ? open : undefined}
        className="flex w-full items-center gap-2 py-1 text-left text-sm text-muted-foreground"
      >
        {part.state === 'running' ? (
          <Loader2 className="size-3.5 shrink-0 animate-spin" />
        ) : (
          <Icon className={`size-3.5 shrink-0 ${part.state === 'failed' ? 'text-bad' : ''}`} />
        )}
        <span className="shrink-0">{part.job ? JOB_LABEL[part.job.status] : (VERB[part.name] ?? part.name)}</span>
        <code className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-foreground/80">
          {part.progress || part.detail}
        </code>
        {count > 0 && (
          <span className="shrink-0 text-xs">
            {count} {count === 1 ? 'step' : 'steps'}
          </span>
        )}
        {part.ask && part.ask.state !== 'pending' && <span className="shrink-0 text-xs">{ASKED[part.ask.state]}</span>}
        {openable && <ChevronRight className={`size-3.5 shrink-0 transition ${open ? 'rotate-90' : ''}`} />}
      </button>
      {open && (
        <>
          {nested.length > 0 && (
            <div className="mb-1 border-l border-border pl-2.5">
              {nested.map((step) => (
                <Step key={step.id} part={step} />
              ))}
            </div>
          )}
          {needsDetails && (
            <p className="py-1 text-xs text-muted-foreground">
              {error ? 'Could not load details. Reopen to retry.' : 'Loading…'}
            </p>
          )}
          {output && (
            <pre className="mb-1 max-h-72 overflow-auto rounded-lg bg-background/60 p-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all scroll-thin">
              {output}
            </pre>
          )}
        </>
      )}
    </div>
  );
});

const Card = ({ children }: { children: ReactNode }) => (
  <div className="w-full max-w-md rounded-2xl bg-bubble p-3">{children}</div>
);

function AskCard({ chatId, part }: { chatId: string; part: Tool }) {
  const { answer } = useApp();
  const [busy, setBusy] = useState(false);
  const reply = (decision: 'once' | 'always' | 'reject') => {
    setBusy(true);
    answer(chatId, part.ask!.requestId, decision).catch((err) => (alert(err.message), setBusy(false)));
  };
  return (
    <Card>
      <div className="flex items-center gap-2 text-sm font-medium">
        {part.name === 'shell'
          ? 'Run command'
          : ['edit', 'write', 'patch'].includes(part.name)
            ? 'Change a file'
            : part.name.startsWith('Allow ')
              ? part.name
              : `Use ${part.name}`}
        <span className="ml-auto flex items-center gap-1.5 text-xs font-normal text-warn">
          <span className="size-1.5 rounded-full bg-warn" /> Needs approval
        </span>
      </div>
      <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-background/60 px-2.5 py-2 font-mono text-xs break-all whitespace-pre-wrap">
        {part.detail}
      </pre>
      <div className="mt-3 flex flex-wrap gap-2 text-sm">
        <button
          disabled={busy}
          onClick={() => reply('once')}
          className="rounded-full bg-primary px-3.5 py-1.5 font-medium text-primary-foreground disabled:opacity-50"
        >
          {part.ask?.scope === 'turn' ? 'Allow for this turn' : 'Allow once'}
        </button>
        {part.ask?.canAlways !== false && (
          <button
            disabled={busy}
            onClick={() => reply('always')}
            className="rounded-full bg-muted px-3.5 py-1.5 disabled:opacity-50"
          >
            Always allow
          </button>
        )}
        <button
          disabled={busy}
          onClick={() => reply('reject')}
          className="rounded-full px-3.5 py-1.5 text-muted-foreground hover:text-foreground disabled:opacity-50"
        >
          Deny
        </button>
      </div>
    </Card>
  );
}

// One question. With options, a tap picks (and sends, when it is the only question). `custom` also allows typing.
function FieldInput({
  field,
  value,
  onChange,
  onPick,
}: {
  field: Field;
  value: string | string[] | undefined;
  onChange: (v: string | string[]) => void;
  onPick?: (v: string) => void;
}) {
  const picked = (v: string) => (Array.isArray(value) ? value.includes(v) : value === v);
  const toggle = (v: string) => {
    if (!field.multiple) return onPick ? onPick(v) : onChange(v);
    const list = Array.isArray(value) ? value : [];
    onChange(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  };
  return (
    <div>
      {field.title && <p className="text-sm font-medium">{field.title}</p>}
      {field.description && <p className="mb-2 text-sm text-muted-foreground">{field.description}</p>}
      <div className="space-y-1">
        {field.options.map((o) => (
          <button
            key={o.value}
            onClick={() => toggle(o.value)}
            className={`flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm ${picked(o.value) ? 'bg-background/80' : 'bg-background/40 hover:bg-background/70'}`}
          >
            <span className="min-w-0 flex-1">
              <span className="block">{o.label}</span>
              {o.description && <span className="block text-xs text-muted-foreground">{o.description}</span>}
            </span>
            {picked(o.value) && <Check className="size-4 shrink-0" />}
          </button>
        ))}
      </div>
      {(field.custom || !field.options.length) && (
        <input
          value={typeof value === 'string' && !field.options.some((o) => o.value === value) ? value : ''}
          onChange={(e) => onChange(e.target.value)}
          placeholder={field.options.length ? 'Or type your own' : 'Type your answer'}
          className="mt-2 w-full rounded-lg border border-border bg-transparent px-3 py-2 text-sm outline-none focus:border-muted-foreground"
        />
      )}
    </div>
  );
}

function FormCard({ chatId, form }: { chatId: string; form: Extract<Item, { kind: 'form' }> }) {
  const { answerForm } = useApp();
  const [answer, setAnswer] = useState<Record<string, string | string[]>>({});
  const [busy, setBusy] = useState(false);
  const send = (a: Record<string, string | string[]>) => {
    setBusy(true);
    answerForm(chatId, form.formId, a).catch((err) => (alert(err.message), setBusy(false)));
  };
  if (form.state !== 'pending')
    return (
      <Card>
        {form.fields.map((f) => (
          <p key={f.key} className="text-sm">
            <span className="text-muted-foreground">{f.description || f.title}</span>{' '}
            <span className="font-medium">
              {form.answer ? [form.answer[f.key]].flat().join(', ') : form.state === 'expired' ? 'Expired' : 'Skipped'}
            </span>
          </p>
        ))}
      </Card>
    );
  const single = form.fields.length === 1 && !form.fields[0].multiple;
  return (
    <Card>
      <fieldset disabled={busy} className="space-y-4">
        {form.fields.map((f) => (
          <FieldInput
            key={f.key}
            field={f}
            value={answer[f.key]}
            onChange={(v) => setAnswer({ ...answer, [f.key]: v })}
            onPick={single ? (v) => send({ [f.key]: v }) : undefined}
          />
        ))}
        {!(single && form.fields[0].options.length && !answer[form.fields[0].key]) && (
          <button
            onClick={() => send(answer)}
            className="rounded-full bg-primary px-3.5 py-1.5 text-sm font-medium text-primary-foreground"
          >
            Send answer
          </button>
        )}
      </fieldset>
    </Card>
  );
}

const bubbleWidth = 'max-w-[85%] sm:max-w-[max(36rem,90%)]';

export function FileChips({ files, mine }: { files: FileRef[]; mine?: boolean }) {
  const owner = useOwner();
  return (
    <div className={`flex w-full flex-wrap items-start gap-1.5 ${bubbleWidth} ${mine ? 'justify-end' : ''}`}>
      {files.map((f) =>
        isImage(f.name) ? (
          <Picture key={f.id} src={fileUrl(f.id, owner)} alt={f.name} className="w-full rounded-xl" />
        ) : (
          <a
            key={f.id}
            href={fileUrl(f.id, owner)}
            className="flex max-w-60 items-center gap-2 rounded-xl bg-muted px-3 py-2 text-sm"
          >
            <FileIcon className="size-4 shrink-0" />
            <span className="truncate">{f.name}</span>
          </a>
        ),
      )}
    </div>
  );
}

const bubble = 'rounded-2xl px-3.5 py-2';

// When a bubble was sent. Hovering shows the full date.
const Stamp = ({ at }: { at: number }) => (
  <span title={new Date(at).toLocaleString()} className="px-1 text-[11px] text-muted-foreground">
    {clock(at)}
  </span>
);

// A message bubble with its time under it, and a button next to the time that copies the text. With a mouse the
// button shows while the pointer is over the message. A phone has no hover, so holding a finger on the bubble shows
// it instead; a tap anywhere else hides it again. While hidden it can't be tapped by accident. The phone's own
// select-and-copy menu is turned off on the bubble, or it would open on the same hold.
function Copyable({ text, at, mine, children }: { text: string; at: number; mine?: boolean; children: ReactNode }) {
  const [held, setHeld] = useState(false);
  const [copied, setCopied] = useState(false);
  const self = useRef<HTMLDivElement>(null);
  const timer = useRef(0);
  const release = () => clearTimeout(timer.current);
  useEffect(() => {
    if (!held) return;
    const away = (e: PointerEvent) => self.current?.contains(e.target as Node) || setHeld(false);
    document.addEventListener('pointerdown', away);
    return () => document.removeEventListener('pointerdown', away);
  }, [held]);
  useEffect(() => {
    if (!copied) return;
    const reset = setTimeout(() => (setCopied(false), setHeld(false)), 2000);
    return () => clearTimeout(reset);
  }, [copied]);
  useEffect(() => release, []);
  return (
    // A scroll ends the hold too: the browser cancels the pointer when it takes over the finger.
    <div
      ref={self}
      className={`group/copy flex flex-col gap-1 pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none] ${bubbleWidth} ${mine ? 'items-end' : 'items-start'}`}
      onPointerDown={(e) => {
        if (e.pointerType === 'mouse') return;
        release();
        timer.current = window.setTimeout(() => setHeld(true), 500);
      }}
      onPointerUp={release}
      onPointerCancel={release}
      // Android opens its own menu on a held link or image; that hold is for Copy here.
      onContextMenu={(e) =>
        e.nativeEvent instanceof PointerEvent && e.nativeEvent.pointerType !== 'mouse' && e.preventDefault()
      }
    >
      {children}
      <div className={`flex items-center gap-1 ${mine ? 'flex-row-reverse' : ''}`}>
        <Stamp at={at} />
        <button
          type="button"
          onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true))}
          className={`flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-muted-foreground pointer-coarse:-my-1 pointer-coarse:px-2.5 pointer-coarse:py-1 pointer-coarse:text-xs hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover/copy:opacity-100 ${held ? 'bg-muted text-foreground' : 'opacity-0 pointer-coarse:pointer-events-none'}`}
        >
          {copied ? <Check className="size-3 text-ok" /> : <Copy className="size-3" />}
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}

// Keep each row's layout and paint isolated, but measure its full height even offscreen.
// Loading history can replace a tool card with a much taller one before we restore the scroll position.
function Day({ at, children }: { at: number; children: ReactNode }) {
  return (
    <section className="relative space-y-2 before:absolute before:inset-x-0 before:top-3.5 before:border-t before:border-border [&>*+*]:[contain:content]">
      <div className="pointer-events-none sticky top-0 z-10 flex h-7 items-center justify-center">
        <span className="rounded-full border border-border bg-background px-3 py-0.5 text-xs font-medium shadow-sm">
          {dayLabel(at)}
        </span>
      </div>
      {children}
    </section>
  );
}

type Block = Item | Tool[];

// Back-to-back steps share one card; a step that waits for approval gets its own.
function blocksOf(items: Item[]) {
  const blocks: Block[] = [];
  for (const item of items) {
    // A subagent's steps show inside its card, not in the chat's own flow.
    if (item.parent) continue;
    const prev = blocks.at(-1);
    // The question tool's own row adds nothing next to its form.
    if (item.kind === 'tool' && item.name === 'question') continue;
    const step = item.kind === 'tool' && item.ask?.state !== 'pending';
    if (step && Array.isArray(prev)) prev.push(item as Tool);
    else blocks.push(step ? [item as Tool] : item);
  }
  return blocks;
}

function BackgroundTask({ chatId, task, steps }: { chatId: string; task: Tool; steps?: Tool[] }) {
  const job = task.job!;
  const now = useNow(true);
  const [stopping, setStopping] = useState(false);
  const [output, setOutput] = useState('');
  const path = '/api/chats/' + chatId + '/jobs/' + encodeURIComponent(task.id);
  useEffect(() => {
    if (!job.shellID) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const data = await request<{ output: string }>(path + '/output', undefined, controller.signal);
        setOutput(data.output.trim().split('\n').at(-1) ?? '');
      } catch {
        // Output can disappear before the completion event arrives.
      }
      if (!controller.signal.aborted) timer = setTimeout(refresh, 3000);
    }
    void refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [path, job.shellID]);
  const latest = steps?.at(-1);
  const progress = output || latest?.progress || latest?.detail || task.progress;
  return (
    <div className="flex items-center gap-2 text-sm">
      <div className="min-w-0 flex-1">
        <div className="truncate">{task.detail}</div>
        <div className="truncate text-xs text-muted-foreground">
          {elapsed(now - job.started)}
          {steps?.length ? ' · ' + steps.length + (steps.length === 1 ? ' step' : ' steps') : ''}
          {progress && <> · {progress}</>}
        </div>
      </div>
      <button
        type="button"
        disabled={stopping}
        aria-label={'Stop ' + task.detail}
        className="rounded-full border border-border px-3 py-1 text-xs disabled:opacity-50"
        onClick={() => {
          setStopping(true);
          request(path + '/cancel', {}).catch((err) => {
            setStopping(false);
            alert(err.message);
          });
        }}
      >
        {stopping ? 'Stopping…' : 'Stop'}
      </button>
    </div>
  );
}

// What is in a chat, one section per day.
export function Messages({
  chat,
  items,
  target,
  historical,
}: {
  chat: Chat;
  items: Item[];
  target?: string;
  historical?: boolean;
}) {
  // A subagent's steps show inside its card, not in the chat's own flow.
  // A nested tool still needs a visible approval outside its collapsed parent.
  const top = items
    .filter((item) => !item.parent || (item.kind === 'tool' && item.ask?.state === 'pending'))
    .map((item) => (item.parent ? { ...item, parent: undefined } : item));
  const nested = nestedOf(items);
  const jobs = items.filter((item): item is Tool => item.kind === 'tool' && item.job?.status === 'running');
  return (
    <div className="space-y-2">
      <ChatIdCtx.Provider value={chat.id}>
        <NestedCtx.Provider value={nested}>
          {byDay(top).map((day) => (
            <Day key={dayOf(day[0].at)} at={day[0].at}>
              <Blocks chatId={chat.id} blocks={blocksOf(day)} target={target} />
            </Day>
          ))}
        </NestedCtx.Provider>
      </ChatIdCtx.Provider>
      {!historical && !!chat.pending?.length && (
        <Card>
          <div className="flex items-center gap-2 text-sm">
            <Loader2 className="size-4 shrink-0 animate-spin" />
            <span className="whitespace-pre-line">{chat.pending.join('\n')}</span>
          </div>
        </Card>
      )}
      {!historical && jobs.length > 0 && (
        <Card>
          <div className="space-y-2">
            <div className="flex items-center gap-2 text-sm font-medium">
              <Loader2 className="size-4 animate-spin" />
              {jobs.length} background {jobs.length === 1 ? 'task' : 'tasks'}
            </div>
            {jobs.map((task) => (
              <BackgroundTask key={task.id} chatId={chat.id} task={task} steps={nested.get(task.id)} />
            ))}
          </div>
        </Card>
      )}
      {chat.status === 'working' && !historical && (
        <div className="flex w-fit gap-1 rounded-2xl bg-bubble px-3.5 py-3" aria-label="Working">
          {[0, 150, 300].map((d) => (
            <span
              key={d}
              className="size-1.5 animate-bounce rounded-full bg-muted-foreground"
              style={{ animationDelay: `${d}ms` }}
            />
          ))}
        </div>
      )}
      {!historical && <ContextBar chat={chat} />}
    </div>
  );
}

// How full the model's context window was after its latest call, as a small bar and "15K / 1M". It sits in the
// message flow, so it scrolls with the chat and can never cover the box below.
function ContextBar({ chat }: { chat: Chat }) {
  const { models } = useModels(chat.engine);
  const used = chat.contextUsed;
  const max = chat.contextWindow ?? models?.models.find((m) => m.id === chat.model)?.context ?? 0;
  if (used === null || !max) return null;
  return (
    <div
      role="progressbar"
      aria-label="Context window used"
      aria-valuenow={Math.min(used, max)}
      aria-valuemax={max}
      title={`Context window used: ${tokens(used)} of ${tokens(max)} tokens`}
      className="flex w-fit items-center gap-2 px-1 text-[11px] text-muted-foreground tabular-nums"
    >
      <span className="h-1 w-16 overflow-hidden rounded-full bg-muted">
        <span className="block h-full bg-primary" style={{ width: `${Math.min(100, (used / max) * 100)}%` }} />
      </span>
      {tokens(used)} / {tokens(max)}
    </div>
  );
}

const Bubble = memo(function Bubble({
  item,
  first,
  match,
}: {
  item: Extract<Item, { kind: 'message' }>;
  first: boolean;
  match: boolean;
}) {
  const mine = item.by === 'user';
  if (!mine && !item.text) return null;
  return (
    <div
      data-match={match || undefined}
      data-user-at={mine ? item.at : undefined}
      className={`min-w-0 scroll-mt-12 rounded-2xl ${match ? 'bg-accent/10 ring-2 ring-accent/70' : ''} ${mine ? 'flex flex-col items-end gap-1.5' : ''} ${mine && !first ? 'pt-2' : ''}`}
    >
      {mine && item.files && <FileChips files={item.files} mine />}
      {item.text ? (
        <Copyable text={shownText(item)} at={item.at} mine={mine}>
          {mine ? (
            <div className={`${bubble} max-w-full bg-mine whitespace-pre-wrap break-words text-mine-foreground`}>
              {item.batch ? <Batch batch={item.batch} /> : item.text}
            </div>
          ) : (
            <div className={`${bubble} max-w-full bg-bubble has-[iframe[title]]:w-full has-[img]:w-full`}>
              <InMessage.Provider value={item}>
                <Markdown text={item.text} />
              </InMessage.Provider>
            </div>
          )}
        </Copyable>
      ) : (
        <Stamp at={item.at} />
      )}
    </div>
  );
});

function Blocks({ chatId, blocks, target }: { chatId: string; blocks: Block[]; target?: string }) {
  return (
    <>
      {blocks.map((b, i) => {
        if (Array.isArray(b))
          return (
            <div key={b[0].id} className="w-full max-w-md rounded-2xl bg-bubble px-3 py-1.5">
              {b.map((t) => (
                <Step key={t.id} part={t} />
              ))}
            </div>
          );
        if (b.kind === 'message') return <Bubble key={b.id} item={b} first={!i} match={target === b.at + ':' + b.id} />;
        if (b.kind === 'tool') return <AskCard key={b.id} chatId={chatId} part={b} />;
        if (b.kind === 'form') return <FormCard key={b.id} chatId={chatId} form={b} />;
        if (b.kind === 'error')
          return (
            <div key={b.id} className={`${bubble} ${bubbleWidth} w-fit border border-bad/40 text-bad`}>
              {b.text}
            </div>
          );
        return (
          <p key={b.id} className="py-1 text-center text-xs text-muted-foreground">
            {b.text}
          </p>
        );
      })}
    </>
  );
}

// ---------- Composer ----------

// Only the shield shows, to keep the box small. Its name and what it means are in the tooltip and for screen readers.
function AccessPill({
  access,
  onChange,
  codex,
  disabled,
}: {
  access: Access;
  onChange: (a: Access) => void;
  codex: boolean;
  disabled: boolean;
}) {
  const full = access === 'full';
  const Icon = full ? ShieldAlert : ShieldCheck;
  const mode = ACCESS.find((a) => a.id === access)!;
  return (
    <button
      type="button"
      onClick={() => onChange(full ? 'ask' : 'full')}
      aria-label={mode.name}
      disabled={disabled}
      title={
        disabled ? 'Stop Codex before changing access' : `${mode.name}: ${codex && !full ? codexAskHint : mode.hint}`
      }
      className={`grid size-8 shrink-0 place-items-center rounded-full ${full ? 'bg-warn/15 text-warn' : 'text-muted-foreground hover:bg-muted'}`}
    >
      <Icon className="size-4" />
    </button>
  );
}

// The engine's own mark.
export function EngineLogo({ engine, className }: { engine: Engine; className?: string }) {
  if (engine === 'codex')
    return (
      <svg
        viewBox="0 0 24 24"
        className={className}
        aria-hidden
        fill="none"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M7 19a5.5 5.5 0 0 1-2.2-10.54A7.4 7.4 0 0 1 19 9a5.1 5.1 0 0 1-1.9 10Z" />
        <path d="m8 10 2.5 2.5L8 15m5 0h3" />
      </svg>
    );
  if (engine === 'claude')
    return (
      <svg viewBox="0 0 24 24" className={className} aria-hidden>
        {[0, 30, 60, 90, 120, 150, 180, 210, 240, 270, 300, 330].map((deg, i) => (
          <line
            key={deg}
            x1="12"
            y1="12"
            x2="12"
            y2={i % 2 ? 3.5 : 1.5}
            transform={`rotate(${deg} 12 12)`}
            stroke="#D97757"
            strokeWidth="2.6"
            strokeLinecap="round"
          />
        ))}
      </svg>
    );
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden>
      <rect x="3" y="2" width="18" height="20" rx="1" fill="none" stroke="currentColor" strokeWidth="2.5" />
      <rect x="7.5" y="11" width="9" height="7" fill="currentColor" />
    </svg>
  );
}

// Which engine the chat runs on, as its logo. Before the chat starts it can be picked; after that it only shows it.
function EnginePill({ value, onChange }: { value: Engine; onChange?: (engine: Engine) => void }) {
  return (
    <label
      title={ENGINES[value]}
      className="relative flex shrink-0 items-center gap-0.5 rounded-full px-2 py-1.5 text-muted-foreground has-[select]:hover:bg-muted @max-[350px]:px-1"
    >
      <EngineLogo engine={value} className={value === 'codex' ? 'size-4 @max-[310px]:hidden' : 'size-4'} />
      <span className={value === 'codex' ? 'pl-1 text-xs @max-[310px]:pl-0' : 'sr-only'}>{ENGINES[value]}</span>
      {onChange && (
        <>
          <ChevronDown className="size-3.5 shrink-0" />
          <select
            aria-label="Engine"
            value={value}
            onChange={(e) => onChange(e.target.value as Engine)}
            className="absolute inset-0 cursor-pointer opacity-0"
          >
            {Object.entries(ENGINES).map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </>
      )}
    </label>
  );
}

// The bot a chat talks to. Before the chat starts it can be picked (with the phone's or browser's own list); after
// that it only says which bot it is, since a chat keeps its bot.
function BotPill({ bots, value, onChange }: { bots: Bot[]; value: string; onChange?: (id: string) => void }) {
  return (
    <label className="relative flex min-w-0 shrink-0 items-center gap-1 rounded-full px-2.5 py-1.5 text-xs text-muted-foreground has-[select]:hover:bg-muted @max-[350px]:px-1">
      <BotIcon className="size-3.5 shrink-0 @max-[350px]:hidden" />
      <span className="max-w-28 truncate @max-[350px]:max-w-24">{bots.find((b) => b.id === value)?.name}</span>
      {onChange && (
        <>
          <ChevronDown className="size-3.5 shrink-0" />
          <select
            aria-label="Bot"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            className="absolute inset-0 cursor-pointer opacity-0"
          >
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
        </>
      )}
    </label>
  );
}

const nameOf = (models: Model[], id: string) => models.find((m) => m.id === id)?.name ?? (id.split('/')[1] || 'Model');

// The list a picker opens: a sheet from the bottom on phones; on bigger screens a panel above the button (`up`) or
// below it. A tap on the dark area closes it.
function Popup({
  open,
  onClose,
  up,
  children,
  right,
}: {
  open: boolean;
  onClose: () => void;
  up?: boolean;
  children: ReactNode;
  right?: boolean;
}) {
  // Escape dismisses the picker without discarding an automation being edited behind it.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return (
    <>
      <div onClick={onClose} className="fixed inset-0 z-30 bg-black/40 md:bg-transparent" />
      <div
        className={`fixed inset-x-0 bottom-0 z-40 flex max-h-[75dvh] flex-col rounded-t-2xl border border-border bg-card pb-[env(safe-area-inset-bottom)] shadow-xl md:absolute md:inset-x-auto ${right ? 'md:right-0' : 'md:left-0'} md:max-h-96 md:w-full md:min-w-80 md:rounded-xl md:pb-0 ${up ? 'md:top-auto md:bottom-full md:mb-2' : 'md:top-full md:bottom-auto md:mt-2'}`}
      >
        {children}
      </div>
    </>
  );
}

// A button showing the model; it opens a searchable list. On phones the list slides up from the bottom; on bigger
// screens it opens above the button (`up`) or below it.
export function ModelPicker({
  models,
  value,
  onChange,
  up,
  className,
}: {
  models: Model[];
  value: string;
  onChange: (id: string) => void;
  up?: boolean;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  // The highlighted row, moved with the arrow keys.
  const [at, setAt] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = models.filter((m) => words.every((w) => `${m.name} ${m.id}`.toLowerCase().includes(w)));

  // A block body on purpose: newer browsers return a Promise from scrollIntoView, and React would call anything an
  // effect returns as its cleanup.
  useEffect(() => {
    list.current?.querySelector('[data-at="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const close = () => (setOpen(false), setQ(''));
  const pick = (m?: Model) => {
    if (!m) return;
    close();
    if (m.id !== value) onChange(m.id);
  };
  const toggle = () => {
    // Opens on the current model.
    setAt(
      Math.max(
        0,
        models.findIndex((m) => m.id === value),
      ),
    );
    setOpen(!open);
  };
  // Enter is taken here too, so it never sends the message the picker sits under.
  const keys: Record<string, () => void> = {
    Escape: close,
    Enter: () => pick(found[at]),
    ArrowDown: () => setAt(Math.max(0, Math.min(at + 1, found.length - 1))),
    ArrowUp: () => setAt(Math.max(at - 1, 0)),
  };

  return (
    <div className="relative min-w-0">
      <button type="button" onClick={toggle} aria-expanded={open} className={className}>
        <Sparkles className="size-3.5 shrink-0 @max-[350px]:hidden" />
        <span className="truncate">{nameOf(models, value)}</span>
        <ChevronDown className="size-3.5 shrink-0" />
      </button>
      <Popup open={open} onClose={close} up={up}>
        <div className="p-2">
          <label className="flex items-center gap-2 rounded-lg bg-muted px-2.5 py-2 text-muted-foreground md:py-1.5">
            <Search className="size-4 shrink-0" />
            <input
              value={q}
              // Phones would pop the keyboard over the list.
              autoFocus={!matchMedia('(pointer: coarse)').matches}
              onChange={(e) => (setQ(e.target.value), setAt(0))}
              onKeyDown={(e) => {
                if (!keys[e.key]) return;
                e.preventDefault();
                keys[e.key]();
              }}
              placeholder="Search models"
              className="w-full bg-transparent text-base text-foreground outline-none placeholder:text-muted-foreground md:text-sm"
            />
          </label>
        </div>
        <div ref={list} role="listbox" className="min-h-0 flex-1 overflow-y-auto px-2 pb-2 scroll-thin">
          {found.map((m, i) => (
            <div key={m.id}>
              {m.group !== found[i - 1]?.group && (
                <p className="px-2.5 pt-2 pb-1 text-xs text-muted-foreground">{m.group}</p>
              )}
              <button
                type="button"
                role="option"
                aria-selected={m.id === value}
                data-at={i === at}
                onClick={() => pick(m)}
                onMouseMove={() => setAt(i)}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2.5 text-left text-sm md:py-1.5 ${i === at ? 'bg-muted' : ''}`}
              >
                <span className="min-w-0 flex-1 truncate">{m.name}</span>
                {m.id === value && <Check className="size-4 shrink-0" />}
              </button>
            </div>
          ))}
          {!found.length && <p className="px-2.5 py-6 text-center text-sm text-muted-foreground">No models found</p>}
        </div>
      </Popup>
    </div>
  );
}

// How hard the chosen model thinks, as one of its own levels (they differ per model), or its own default. Nothing is
// shown for a model without levels, so there is no empty control to explain.
export function ReasoningPicker({
  levels,
  value,
  onChange,
  up,
  className,
}: {
  levels: string[];
  value: string;
  onChange: (level: string) => void;
  up?: boolean;
  className: string;
}) {
  const [open, setOpen] = useState(false);
  if (!levels.length) return null;
  const close = () => setOpen(false);
  const pick = (level: string) => {
    close();
    if (level !== value) onChange(level);
  };
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-label="Reasoning level"
        className={className}
      >
        <Brain className="size-3.5 shrink-0" />
        <span className="truncate">{reasoningName(value)}</span>
        <ChevronDown className="size-3.5 shrink-0" />
      </button>
      <Popup open={open} onClose={close} up={up}>
        <p className="px-4 pt-3 pb-1 text-xs text-muted-foreground md:px-4 md:pt-2">Reasoning level</p>
        <div role="listbox" aria-label="Reasoning level" className="min-h-0 flex-1 overflow-y-auto p-2 scroll-thin">
          {['', ...levels].map((level) => (
            <button
              key={level || 'default'}
              type="button"
              role="option"
              aria-selected={level === value}
              onClick={() => pick(level)}
              className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2.5 text-left text-sm hover:bg-muted md:py-1.5 ${level === value ? 'bg-muted' : ''}`}
            >
              <span className="min-w-0 flex-1">{reasoningName(level)}</span>
              {level === value && <Check className="size-4 shrink-0" />}
            </button>
          ))}
        </div>
      </Popup>
    </div>
  );
}

// A single control for the two independent Codex choices, even on a narrow phone.
export function CodexOptions({
  model,
  reasoning,
  speed,
  onReasoning,
  onSpeed,
  up,
}: {
  model: Model;
  reasoning: string;
  speed: string;
  onReasoning: (value: string) => void;
  onSpeed: (value: string) => void;
  up?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const speeds = model.speeds ?? [];
  if (!model.levels.length && !speeds.length) return null;
  const current = speeds.find((s) => s.id === speed);
  const level = reasoningName(reasoning || model.defaultLevel || '');
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        aria-label="Reasoning and speed"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={
          up
            ? 'flex items-center gap-1.5 rounded-full px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted aria-expanded:bg-muted @max-[350px]:gap-1 @max-[350px]:px-1'
            : 'flex w-full items-center gap-2 rounded-xl border border-border px-3 py-2 text-sm'
        }
      >
        {!!model.levels.length && (
          <>
            <Brain className="size-3.5 @max-[350px]:hidden" />
            {level}
          </>
        )}
        {!!speeds.length && (
          <span className={`flex items-center gap-1 ${current ? 'text-amber-600 dark:text-amber-400' : ''}`}>
            <Zap className={`size-3.5 ${current ? 'fill-current' : ''}`} />
            {(current || !up || !model.levels.length) && (current?.name ?? 'Standard')}
          </span>
        )}
        <ChevronDown className="size-3.5" />
      </button>
      <Popup open={open} onClose={() => setOpen(false)} up={up} right={up}>
        <div className="space-y-4 overflow-y-auto p-4">
          {!!model.levels.length && (
            <div role="group" aria-label="Reasoning level">
              <div className="mb-2 flex items-center gap-2 text-sm font-medium">
                <Brain className="size-4" />
                Reasoning
                <button
                  type="button"
                  onClick={() => onReasoning('')}
                  aria-pressed={!reasoning}
                  className="ml-auto rounded-full border border-border px-2.5 py-1 text-xs font-normal text-muted-foreground hover:bg-muted aria-pressed:bg-muted aria-pressed:text-foreground"
                >
                  Default{model.defaultLevel && ` · ${reasoningName(model.defaultLevel)}`}
                </button>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {model.levels.map((value) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={value === reasoning}
                    className="grow basis-[30%] rounded-lg border border-border py-2.5 text-xs hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground"
                    onClick={() => onReasoning(value)}
                  >
                    {reasoningName(value)}
                  </button>
                ))}
              </div>
              {(reasoning === 'ultra' || reasoning === 'persistent') && (
                <p className="mt-2 text-xs text-muted-foreground">
                  {reasoning === 'ultra'
                    ? 'Maximum reasoning with automatic delegation.'
                    : 'Works longer on a task and may use more of your limits.'}
                </p>
              )}
            </div>
          )}
          {!!speeds.length && (
            <div role="group" aria-label="Speed" className="border-t border-border pt-3">
              <p className="mb-1 flex items-center gap-2 text-sm font-medium">
                <Zap className="size-4" />
                Speed
              </p>
              {[{ id: '', name: 'Standard', description: 'Regular usage' }, ...speeds].map((s) => (
                <button
                  key={s.id}
                  type="button"
                  aria-pressed={speed === s.id}
                  onClick={() => onSpeed(s.id)}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-muted aria-pressed:bg-muted"
                >
                  <span className="flex-1">
                    {s.name}
                    {s.description && <span className="block text-xs text-muted-foreground">{s.description}</span>}
                  </span>
                  {speed === s.id && <Check className="size-4" />}
                </button>
              ))}
            </div>
          )}
        </div>
      </Popup>
    </div>
  );
}

// A message being sent belongs to the draft, not to this box: opening another chat replaces the box while the
// request is still running, and the box that comes back must not send the same words again.
const flying = new Set<string>();
const flightListeners = new Set<() => void>();
const subscribeFlight = (listener: () => void) => {
  flightListeners.add(listener);
  return () => flightListeners.delete(listener);
};
const tellFlight = () => flightListeners.forEach((listener) => listener());
const useFlying = (draftId: string) => useSyncExternalStore(subscribeFlight, () => flying.has(draftId));

// Takes one attachment out of the message being written. An image has it in a corner; a file has it after the name.
const RemoveUpload = ({ name, className, onClick }: { name: string; className: string; onClick: () => void }) => (
  <button type="button" aria-label={`Remove ${name}`} onClick={onClick} className={className}>
    <X className="size-3" />
  </button>
);

// What is attached to the message being written: an image shows as a thumbnail, the way it will in the message,
// and other files by name. A file still uploading keeps its name and a spinner.
export function PendingUploads({ uploads, onRemove }: { uploads: Draft['uploads']; onRemove: (key: string) => void }) {
  const owner = useOwner();
  if (!uploads.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-1.5 px-1.5 pt-1 pb-1.5">
      {uploads.map((u) =>
        u.ref && isImage(u.name) ? (
          <span key={u.key} className="relative">
            <Picture
              src={fileUrl(u.ref.id, owner)}
              alt={u.name}
              className="size-16 rounded-lg border border-border object-cover"
            />
            <RemoveUpload
              name={u.name}
              onClick={() => onRemove(u.key)}
              className="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full border border-border bg-card text-muted-foreground hover:text-foreground"
            />
          </span>
        ) : (
          <span key={u.key} className="flex max-w-52 items-center gap-1.5 rounded-lg bg-muted py-1 pr-1 pl-2 text-xs">
            {u.ref ? (
              <FileIcon className="size-3.5 shrink-0" />
            ) : (
              <Loader2 className="size-3.5 shrink-0 animate-spin" />
            )}
            <span className="truncate">{u.name}</span>
            <RemoveUpload
              name={u.name}
              onClick={() => onRemove(u.key)}
              className="grid size-5 place-items-center rounded hover:bg-background/60"
            />
          </span>
        ),
      )}
    </div>
  );
}

// How long to wait before asking again for the list of skills, while a `/` is being typed and the ask failed. It
// doubles up to the second number, so a server that is away for a while is asked now and then, not once a second.
const MENU_RETRY_MS = 1000;
const MENU_RETRY_MAX_MS = 15000;

// Grok Bot-style box: attach on the left, access mode, send or stop on the right.
// Without a chat it starts one; `onCreated` then gets the new chat's id. What is in the box is kept under `draftId`.
export function Composer({
  chat,
  draftId,
  onCreated,
  onReply,
}: {
  chat?: Chat;
  draftId: string;
  onCreated?: (id: string, fromDraft: string) => void;
  onReply?: () => void;
}) {
  const { createChat, sendMessage, setAccess, setModel, setReasoning, setSpeed, stop } = useApp();
  const owner = useOwner();
  // What was typed here and has not been sent yet. It outlives this screen.
  const draft = useDraft(draftId);
  // Older drafts with a model pick but no engine were made on OpenCode.
  const picked = chat?.engine ?? draft.engine ?? (draft.model || draft.reasoning ? 'opencode' : undefined);
  const { engine: resolved, models, reload } = useChatModels(picked);
  const engine = resolved ?? 'opencode';
  const { text, uploads } = draft;
  const edit = (patch: Partial<Draft>) => editDraft(draftId, chat ? patch : { ...patch, newChat: true });
  // The access a new chat will start with, once picked. Until then, the server's default. What the pill shows is
  // what gets sent, even while the default is still loading.
  const access = chat?.access ?? draft.access ?? models?.defaultAccess ?? 'ask';
  // The model a new chat will start with, once picked. Until then, the server's default.
  const model = chat?.model ?? draft.model ?? models?.default ?? '';
  // The reasoning level for it: one of the model's, or '' for the model's own default.
  const reasoning = chat?.reasoning ?? draft.reasoning ?? '';
  const selected = models?.models.find((m) => m.id === model);
  const levels = selected?.levels ?? [];
  const speed = chat?.speed ?? draft.speed ?? '';
  const codex = engine === 'codex';
  // The bot a new chat will talk to, once picked. Until then the first one, which is acobot.
  const { bots } = useBots();
  const botId = chat?.botId ?? draft.botId ?? bots[0]?.id ?? '';
  const sending = useFlying(draftId);
  const ref = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  // A chat waiting for an answer can be stopped too.
  const busy =
    chat?.status === 'working' || chat?.status === 'needs' || (engine !== 'opencode' && chat?.status === 'background');
  const uploading = uploads.some((u) => !u.ref);
  const ready = !!resolved && (text.trim() || uploads.length) && !uploading && !sending;
  const commands = useCommands(engine, owner);
  // The take being recorded, if any, and where in the draft its words go when it stops.
  const voice = useVoice();
  const into = useRef(0);
  const begin = () => {
    into.current = ref.current?.selectionStart ?? text.length;
    void voice.start();
  };
  // The words land where the caret was, with a space before them when a word comes before them, and one after when a
  // word comes after.
  const finish = async () => {
    const words = await voice.stop();
    if (!words) return;
    const whole = draftOf(draftId).text;
    const cut = Math.min(into.current, whole.length);
    const before = whole.slice(0, cut);
    const after = whole.slice(cut);
    const space = before && !/\s$/.test(before) ? ' ' : '';
    const gap = after && !/^\s/.test(after) ? ' ' : '';
    edit({ text: `${before}${space}${words}${gap}${after}` });
    requestAnimationFrame(() => {
      const el = ref.current;
      if (!el) return;
      el.focus();
      const end = cut + space.length + words.length;
      el.setSelectionRange(end, end);
    });
  };
  // Where the caret was after the last change to the text, which suggestion is lit, and whether the suggestions were
  // closed since that change (with Escape, by moving the caret or by leaving the box).
  const [caret, setCaret] = useState(0);
  const [lit, setLit] = useState(0);
  const [closed, setClosed] = useState(false);
  // A `/name` is being typed, so the list is needed, even before it arrives and even when nothing fits it yet.
  const picking = !!resolved && !closed && naming(text, caret, codex);
  const menu = picking ? suggest(commands, text, caret, codex) : null;
  // The list can get shorter while the menu is open (a skill removed, or the first one landing), so the lit one is
  // kept inside it rather than pointing at nothing.
  const active = menu ? Math.min(lit, menu.items.length - 1) : 0;
  // Prime the selected engine before the first slash.
  useEffect(() => {
    if (resolved) primeCommands(resolved, owner);
  }, [resolved, owner]);
  // Every time a `/` is typed it asks again, so a skill written a moment ago is in it. While the ask keeps failing it
  // keeps asking, so a thread that lost its one request fills in on its own instead of staying empty.
  useEffect(() => {
    if (!picking) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const ask = (wait: number) => {
      void refreshCommands(engine, owner).then((landed) => {
        if (!landed && !stopped) timer = setTimeout(() => ask(Math.min(wait * 2, MENU_RETRY_MAX_MS)), wait);
      });
    };
    ask(MENU_RETRY_MS);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [picking, engine, owner]);
  const edited = () => {
    edit({ text: ref.current!.value });
    setCaret(ref.current!.selectionStart);
    setLit(0);
    setClosed(false);
  };
  // Swaps the word the caret is in for the whole name, and leaves the caret after it.
  const pick = (command: Command) => {
    const end = caret + text.slice(caret).search(/\s|$/);
    ref.current!.setRangeText(`${codex && command.skill ? '$' : '/'}${command.name} `, menu!.start, end, 'end');
    // Told to the box the way typing is, so it is taken in like any other change.
    ref.current!.dispatchEvent(new Event('input', { bubbles: true }));
  };

  // A take takes the text away, so there is no box to size while it records.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  // The upload may finish after this screen is gone (another chat was opened), so it writes to the draft, not to a
  // state of this screen.
  const attach = (files: FileList | null) => {
    for (const file of files ?? []) {
      const key = crypto.randomUUID();
      edit({ uploads: [...draftOf(draftId).uploads, { key, name: file.name }] });
      uploadFile(file, owner)
        .then((ref) => edit({ uploads: draftOf(draftId).uploads.map((x) => (x.key === key ? { ...x, ref } : x)) }))
        .catch((err) => {
          alert(err.message);
          edit({ uploads: draftOf(draftId).uploads.filter((x) => x.key !== key) });
        });
    }
  };

  const submit = async () => {
    if (!ready) return;
    const body = { text: text.trim(), files: uploads.map((u) => u.ref!.id) };
    flying.add(draftId);
    tellFlight();
    try {
      let id: string | undefined;
      if (chat) {
        onReply?.();
        const result = await sendMessage(chat.id, body);
        if (result?.fork) onCreated?.(scoped(owner, result.fork), chat.id);
      } else
        id = (
          await createChat(
            {
              ...body,
              access,
              engine,
              botId: draft.botId,
              // Name the model once one (or a level) is picked; until then the chat starts on the server's default,
              // even when the list could not be loaded.
              ...(draft.model || draft.reasoning || speed ? { model, reasoning: draft.reasoning, speed } : {}),
            },
            owner,
          )
        ).id;
      // The server took the message. Take its words and files out of the box, and keep what was typed or attached
      // while the request was in flight: that belongs to the next message. For a new chat, the next message goes to
      // the chat that was just made, not to a second unsent one.
      clearSentDraft(draftId, body);
      if (id) {
        const rest = draftOf(draftId);
        if (hasContent(rest)) editDraft(id, { text: rest.text, uploads: rest.uploads });
        dropDraft(draftId);
        onCreated?.(id, draftId);
      }
    } catch (err) {
      alert((err as Error).message);
    } finally {
      flying.delete(draftId);
      tellFlight();
    }
  };

  // The server refuses a level the model does not have, so a new model without it goes back to its own default.
  const chooseModel = (id: string) => {
    if (chat) return void setModel(chat.id, id).catch((err) => alert(err.message));
    const keepsReasoning = (models?.models.find((m) => m.id === id)?.levels ?? []).includes(draft.reasoning ?? '');
    edit({
      engine,
      model: id,
      reasoning: keepsReasoning ? draft.reasoning : '',
      speed: models?.models.find((m) => m.id === id)?.speeds?.some((s) => s.id === speed) ? speed : '',
    });
  };
  const chooseReasoning = (level: string) => {
    if (chat) return void setReasoning(chat.id, level).catch((err) => alert(err.message));
    edit({ engine, reasoning: level });
  };
  const dictating = voice.state === 'recording' || voice.state === 'finishing';

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="@container relative rounded-[22px] border border-border bg-card p-1.5"
    >
      {menu && <CommandMenu codex={codex} items={menu.items} active={active} onActive={setLit} onPick={pick} />}
      {models?.error && (
        <p role="alert" className="px-2.5 py-1.5 text-xs text-bad">
          {models.error}{' '}
          <button type="button" className="underline" onClick={reload}>
            Retry
          </button>
        </p>
      )}
      {voice.error && (
        <p role="alert" className="px-2.5 py-1.5 text-xs text-bad">
          {voice.error}
        </p>
      )}
      {dictating ? (
        <Recording
          finishing={voice.state === 'finishing'}
          seconds={voice.seconds}
          text={voice.text}
          peak={voice.peak}
          onCancel={voice.cancel}
          onStop={() => void finish()}
        />
      ) : (
        <>
          <PendingUploads
            uploads={uploads}
            onRemove={(key) => edit({ uploads: uploads.filter((y) => y.key !== key) })}
          />
          <textarea
            ref={ref}
            rows={1}
            value={text}
            placeholder={
              chat?.plan
                ? 'Reply in Plan mode'
                : chat
                  ? 'Reply'
                  : `Message ${bots.find((b) => b.id === botId)?.name ?? 'acobot'}`
            }
            onChange={edited}
            onSelect={(e) => e.currentTarget.selectionStart !== caret && setClosed(true)}
            onBlur={() => setClosed(true)}
            onPaste={(e) => e.clipboardData.files.length && (e.preventDefault(), attach(e.clipboardData.files))}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              // While suggestions are open, the keys that would move the caret or send the message work the list.
              const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
              const picks = (e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey;
              if (menu && (step || picks || e.key === 'Escape')) {
                e.preventDefault();
                if (step) setLit((active + step + menu.items.length) % menu.items.length);
                else if (picks) pick(menu.items[active]);
                else setClosed(true);
                return;
              }
              if (e.key !== 'Enter' || e.shiftKey || matchMedia('(pointer: coarse)').matches) return;
              e.preventDefault();
              void submit();
            }}
            className="block w-full resize-none bg-transparent px-2.5 py-1.5 text-base outline-none placeholder:text-muted-foreground"
          />
          <div className="flex items-end gap-1">
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(e) => (attach(e.target.files), (e.target.value = ''))}
            />
            {/* On phones the controls take two lines: attach, bot, engine and access, then the model and its level. The mic
            and send stay at the end. */}
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
              <button
                type="button"
                aria-label="Attach files"
                onClick={() => picker.current?.click()}
                className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted"
              >
                <Paperclip className="size-4.5" />
              </button>
              {bots.length > 0 && (
                <BotPill bots={bots} value={botId} onChange={chat ? undefined : (id) => edit({ botId: id })} />
              )}
              {resolved || models?.error ? (
                <EnginePill
                  value={engine}
                  onChange={
                    chat
                      ? undefined
                      : (engine) => edit({ engine, model: undefined, reasoning: undefined, speed: undefined })
                  }
                />
              ) : (
                <Loader2 aria-label="Loading harness" className="mx-2 size-4 animate-spin" />
              )}
              <AccessPill
                access={access}
                codex={codex}
                disabled={codex && busy}
                onChange={(a) =>
                  chat ? void setAccess(chat.id, a).catch((err) => alert(err.message)) : edit({ access: a })
                }
              />
              {/* The model and its level stay together on one line, which is their own line on phones. */}
              {models && !models.error && (
                <fieldset
                  disabled={engine === 'claude' && busy}
                  className="flex min-w-0 items-center gap-1 max-md:basis-full disabled:opacity-60"
                >
                  <ModelPicker
                    up
                    models={models.models}
                    value={model}
                    onChange={chooseModel}
                    className="flex max-w-full items-center gap-1 rounded-full px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted @max-[350px]:px-1"
                  />
                  {codex && selected ? (
                    <CodexOptions
                      model={selected}
                      reasoning={reasoning}
                      speed={speed}
                      up
                      onReasoning={chooseReasoning}
                      onSpeed={(value) =>
                        chat
                          ? void setSpeed(chat.id, value).catch((err) => alert(err.message))
                          : edit({ engine, speed: value })
                      }
                    />
                  ) : (
                    <ReasoningPicker
                      up
                      levels={levels}
                      value={reasoning}
                      onChange={chooseReasoning}
                      className="flex max-w-full items-center gap-1 rounded-full px-2.5 py-1.5 text-xs text-muted-foreground hover:bg-muted"
                    />
                  )}
                </fieldset>
              )}
            </div>
            {/* The mic sits above the send where a narrow box has no room beside it, and beside it from 390 px of
            composer width. Its words go to the server, which hears them on this computer. */}
            <div className="flex shrink-0 flex-col items-center gap-1 @min-[390px]:flex-row">
              <button
                type="button"
                aria-label="Dictate"
                disabled={voice.state !== 'off'}
                onClick={begin}
                className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted disabled:opacity-40"
              >
                {voice.state === 'asking' ? (
                  <Loader2 className="size-4.5 animate-spin" />
                ) : (
                  <Mic className="size-4.5" />
                )}
              </button>
              {busy && !ready ? (
                <button
                  type="button"
                  aria-label="Stop"
                  onClick={() => void stop(chat!.id)}
                  className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                >
                  <Square className="size-3 fill-current" />
                </button>
              ) : (
                <button
                  aria-label="Send"
                  disabled={!ready}
                  className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground disabled:opacity-30"
                >
                  <ArrowUp className="size-4.5" />
                </button>
              )}
            </div>
          </div>
        </>
      )}
    </form>
  );
}

// The levels that fit `width` px of 2px bars with 2px gaps. The newest stay on the right: a wider box gets silence
// on the left, a narrower one drops the oldest.
export function fitWave(levels: number[], width: number) {
  const count = Math.floor((width + 2) / 4);
  return [
    ...Array<number>(Math.max(0, count - levels.length)).fill(0),
    ...levels.slice(Math.max(0, levels.length - count)),
  ];
}

// The box while it records: cancel, the words so far over the waves, how long it has been, and stop. It takes the
// text and the pills away, so the whole box is the take.
export function Recording({
  finishing,
  seconds,
  text,
  peak,
  onCancel,
  onStop,
}: {
  finishing?: boolean;
  seconds: number;
  text: string;
  peak: { current: number };
  onCancel: () => void;
  onStop: () => void;
}) {
  const time = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
  const wave = useRef<HTMLDivElement>(null);
  const [levels, setLevels] = useState(() => Array<number>(48).fill(0));
  // As many bars as the box has room for, recounted when it resizes.
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) =>
      setLevels((previous) => fitWave(previous, entry.contentRect.width)),
    );
    observer.observe(wave.current!);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const timer = setInterval(() => {
      const level = peak.current;
      peak.current = 0;
      setLevels((previous) => [...previous.slice(1), level]);
    }, 50);
    return () => clearInterval(timer);
  }, [peak]);
  return (
    <div className="flex min-h-9 items-center gap-2 px-1">
      <button
        type="button"
        aria-label="Cancel dictation"
        onClick={onCancel}
        className="grid size-8 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted"
      >
        <X className="size-4.5" />
      </button>
      <div className="min-w-0 flex-1">
        {text && <p className="truncate text-xs text-muted-foreground">{text}</p>}
        <div ref={wave} aria-hidden className="flex h-4 items-center gap-[2px] overflow-hidden">
          {levels.map((level, i) => (
            <i
              key={i}
              className="w-[2px] rounded-full bg-foreground/70 transition-[height] duration-50"
              style={{ height: `${2 + level * 14}px` }}
            />
          ))}
        </div>
      </div>
      <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{time}</span>
      <button
        type="button"
        aria-label={finishing ? 'Finishing dictation' : 'Stop dictation'}
        disabled={finishing}
        onClick={onStop}
        className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
      >
        {finishing ? <Loader2 className="size-4 animate-spin" /> : <Square className="size-3 fill-current" />}
      </button>
    </div>
  );
}

// Keeps the newest message in view while a reply streams in, and jumps to the bottom when a chat opens. Reading
// further up is never interrupted (see `follows`). `lastTop` also records where our own jumps land, so a jump's
// scroll event (which can arrive after the reader already turned the wheel up) does not count as moving down.
export function useStickToBottom(dep: unknown, key?: string | null, follow = true) {
  const ref = useRef<HTMLDivElement>(null);
  const near = useRef(follow);
  const lastTop = useRef(0);
  // Restoring history can also move scrollTop down. Only the reader should resume following.
  const setTop = useCallback((el: HTMLDivElement, top: number) => {
    el.scrollTop = top;
    lastTop.current = el.scrollTop;
  }, []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || !near.current) return;
    setTop(el, el.scrollHeight);
  }, [dep, setTop]);
  // The content can also grow without `dep` changing: the context bar appearing once the model list arrives, an
  // image finishing loading. Stay at the bottom then too, unless the reader has scrolled up.
  useEffect(() => {
    const el = ref.current;
    const content = el?.firstElementChild;
    if (!el || !content) return;
    const observer = new ResizeObserver(() => {
      if (!near.current) return;
      setTop(el, el.scrollHeight);
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [key, setTop]);
  const onScroll = () => {
    const el = ref.current!;
    near.current =
      follow && follows(near.current, el.scrollTop, lastTop.current, el.scrollHeight - el.scrollTop - el.clientHeight);
    lastTop.current = el.scrollTop;
  };
  // A wheel says "up" before the page moves, so a new chunk arriving mid-scroll cannot cancel it.
  const onWheel = (e: WheelEvent<HTMLDivElement>) => {
    if (e.deltaY < 0 && e.currentTarget.scrollTop > 0) near.current = false;
  };
  return {
    ref,
    setTop,
    onScroll,
    onWheel,
    pause: () => {
      near.current = false;
    },
  };
}

function RenameDialog({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [title, setTitle] = useState(chat.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  useLayoutEffect(() => {
    dialog.current?.showModal();
    input.current?.select();
  }, []);
  const save = async () => {
    setSaving(true);
    try {
      await request(`/api/chats/${chat.id}/rename`, { title: title.trim() });
      dialog.current?.close();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <dialog
      ref={dialog}
      onClose={onClose}
      aria-label="Rename chat"
      onClick={(e) => e.target === dialog.current && dialog.current.close()}
      className="m-auto w-[min(26rem,calc(100%-2rem))] rounded-2xl bg-card text-foreground shadow-xl backdrop:bg-black/50"
    >
      <form
        className="p-5"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <label className="block font-semibold">
          Rename chat
          <input
            ref={input}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={CHAT_TITLE_MAX}
            enterKeyHint="done"
            className="mt-4 block h-11 w-full rounded-lg border border-border bg-background px-3 text-base font-normal outline-none focus:border-accent focus:ring-2 focus:ring-accent/20"
          />
        </label>
        {error && (
          <p role="alert" className="mt-2 text-sm text-bad">
            {error}
          </p>
        )}
        <div className="mt-5 flex items-center gap-2">
          <span className="mr-auto text-xs tabular-nums text-muted-foreground">
            {title.length}/{CHAT_TITLE_MAX}
          </span>
          <button
            type="button"
            onClick={() => dialog.current?.close()}
            className="h-10 rounded-lg px-4 text-sm hover:bg-muted"
          >
            Cancel
          </button>
          <button
            disabled={saving || !title.trim() || title.trim().length > CHAT_TITLE_MAX}
            className="h-10 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground disabled:opacity-40"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function ChatTitle({ chat }: { chat: Chat }) {
  const [editing, setEditing] = useState(false);
  const [titling, setTitling] = useState(false);
  const regenerate = () => {
    setTitling(true);
    // The socket delivers title changes in order. A late HTTP response could undo a newer edit.
    request(`/api/chats/${chat.id}/title`, {})
      .catch((err) => alert(err.message))
      .finally(() => setTitling(false));
  };
  return (
    <>
      <button
        onClick={() => setEditing(true)}
        aria-label={`Rename chat: ${chat.title}`}
        className="flex h-10 min-w-10 items-center gap-2 rounded-lg px-1 font-medium hover:bg-muted"
      >
        <span className="truncate">{chat.title}</span>
        <Pencil className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      {editing && <RenameDialog chat={chat} onClose={() => setEditing(false)} />}
      <button
        aria-label="Regenerate title"
        title="Regenerate title"
        disabled={titling}
        onClick={regenerate}
        className="grid size-10 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
      >
        <RefreshCw className={`size-4 ${titling ? 'animate-spin' : ''}`} />
      </button>
    </>
  );
}

// ---------- Details ----------

export function Details({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const { feed } = useApp();
  const latest = useSyncExternalStore(feed.subscribe, () => feed.tools(chat.id));
  const [history, setHistory] = useState<Item[]>();
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    request<Item[]>('/api/chats/' + chat.id + '/activity', undefined, controller.signal).then(setHistory, () => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [chat.id]);
  const items = mergeItems(history ?? [], latest ?? []);
  // A subagent's steps show inside its card, not in the activity list.
  const steps = items.filter((i): i is Tool => !i.parent && i.kind === 'tool' && i.name !== 'question');

  return (
    <div className="flex h-full flex-col">
      <div className="flex h-14 shrink-0 items-center justify-between px-4">
        <span className="font-medium">Details</span>
        <button
          onClick={onClose}
          aria-label="Close details"
          className="grid size-9 place-items-center rounded-full hover:bg-muted"
        >
          <X className="size-4.5" />
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-4 pb-6 scroll-thin">
        <div className="flex flex-col items-center gap-2 pt-2 text-center">
          <Blob seed={chat.id} size={64} />
          <p className="font-medium">{chat.title}</p>
        </div>
        <section>
          <h3 className="mb-1.5 text-xs text-muted-foreground">Activity</h3>
          {error && <p className="text-sm text-bad">Could not load activity.</p>}
          {steps.length ? (
            <ChatIdCtx.Provider value={chat.id}>
              <NestedCtx.Provider value={nestedOf(items)}>
                <div className="rounded-xl bg-bubble px-3 py-1.5">
                  {steps.map((p) => (
                    <Step key={p.id} part={p} />
                  ))}
                </div>
              </NestedCtx.Provider>
            </ChatIdCtx.Provider>
          ) : (
            <p className="text-sm text-muted-foreground">{history ? 'Nothing yet' : error ? '' : 'Loading…'}</p>
          )}
        </section>
      </div>
    </div>
  );
}

export function EnginePicker({ value, onChange }: { value: Engine; onChange: (engine: Engine) => void }) {
  return (
    <select
      aria-label="Engine"
      value={value}
      onChange={(e) => onChange(e.target.value as Engine)}
      className="rounded-full bg-card px-2 py-1.5 text-xs text-muted-foreground hover:bg-muted"
    >
      {Object.entries(ENGINES).map(([id, name]) => (
        <option key={id} value={id}>
          {name}
        </option>
      ))}
    </select>
  );
}

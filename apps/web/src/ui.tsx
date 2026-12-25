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
  CircleAlert,
  CircleHelp,
  CircleStop,
  Clock,
  Copy,
  FileIcon,
  FilePen,
  FileText,
  Folder,
  FolderOpen,
  Globe,
  Info,
  ListTodo,
  Mic,
  Moon,
  Paperclip,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Square,
  SquarePen,
  Sun,
  Target,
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
  useId,
  useLayoutEffect,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type MouseEvent,
  type WheelEvent,
} from 'react';
import { Streamdown } from 'streamdown';
import { CommandMenu, naming, primeCommands, refreshCommands, suggest, useCommands } from './commands';
import { Batch, InMessage } from './artifacts';
import { byDay, clock, dayLabel, dayOf, elapsed, shortDate, when } from './days';
import { clearSentDraft, type Draft, draftOf, dropDraft, editDraft, endUpload, hasContent, useDraft } from './drafts';
import { hoverText } from './hover';
import {
  Alert,
  Button,
  Confirm,
  IconButton,
  iconButton,
  input,
  Modal,
  ModalFooter,
  notify,
  type Option,
  Picker,
  pill,
  Popup,
  Ring,
  Segmented,
} from './kit';
import { Picture } from './picture';
import { mergeItems } from './feed';
import { Link } from './link';
import { request, type SidebarGroup, useApp, useBots, useChatModels, useModels } from './store';
import { follows } from './scroll';
import { components as shownComponents, shownPlugins } from './shown';
import { fileUrl, isImage, uploadFile } from './upload';
import { localId, scoped, useOwner } from './machines';
import { useVoice } from './voice';
import { tokens } from './usage';

const plugins = { code };
const components = { ...shownComponents, a: Link };

export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <Streamdown
      className="prose break-words"
      plugins={plugins}
      rehypePlugins={shownPlugins()}
      components={components}
      controls={{ table: false }}
    >
      {text}
    </Streamdown>
  );
});

// ---------- Theme ----------

const ThemeCtx = createContext<{ dark: boolean; setDark: (d: boolean) => void }>(null!);
export const useTheme = () => useContext(ThemeCtx);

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

export function ThemeButton() {
  const { dark, setDark } = useTheme();
  return (
    <IconButton icon={dark ? Sun : Moon} label={dark ? 'Light theme' : 'Dark theme'} onClick={() => setDark(!dark)} />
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
export function Blob({ seed, className = 'size-5' }: { seed?: string; className?: string }) {
  const h = seed ? hash(seed) : 0;
  return (
    <svg viewBox="0 0 100 100" className={`shrink-0 ${className}`} aria-hidden>
      <path d={SHAPES[h % SHAPES.length]} fill={COLORS[(h >>> 3) % COLORS.length]} />
      <rect x="38" y="44" width="6" height="14" rx="3" fill="#111" />
      <rect x="56" y="44" width="6" height="14" rx="3" fill="#111" />
    </svg>
  );
}

// ---------- Chat list ----------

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

const bang = { fill: 'none', strokeWidth: 1.7, strokeLinecap: 'round' } as const;
// Every state has its own shape, so telling them apart does not take colour. The most urgent comes first.
const SIGNS = {
  needs: {
    name: 'Needs you',
    mark: (
      <svg viewBox="0 0 16 16" className="fill-needs">
        <circle cx="8" cy="8" r="7" />
        <path d="M8 4.6v3.8M8 11.3v.01" className="stroke-black" {...bang} />
      </svg>
    ),
  },
  failed: {
    name: 'Failed',
    mark: (
      <svg viewBox="0 0 16 16" className="fill-bad">
        <path d="M8 2.2 14.6 13.4H1.4Z" className="stroke-bad" strokeWidth="1.6" strokeLinejoin="round" />
        <path d="M8 6v3.2M8 11.6v.01" className="stroke-background" {...bang} />
      </svg>
    ),
  },
  working: { name: 'Working', mark: <Ring className="size-4 text-foreground" /> },
  background: {
    name: 'In background',
    mark: (
      <svg viewBox="0 0 16 16" className="animate-[spin_6s_linear_infinite] text-muted-foreground">
        <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" strokeDasharray="3.3 2.98" />
      </svg>
    ),
  },
  unread: { name: 'Unread', mark: <span className="m-1 block size-2 rounded-full bg-accent" /> },
};
type Sign = keyof typeof SIGNS;
const URGENCY = Object.keys(SIGNS) as Sign[];

// The one thing to know about a chat: what it is doing, else what is new in it.
export function signOf(chat: Chat): Sign | undefined {
  if (chat.status !== 'idle') return chat.status;
  if (chat.unread) return chat.failed ? 'failed' : 'unread';
}

// The one way a state is drawn.
export const Status = ({ is }: { is: Sign }) => (
  <span role="img" aria-label={SIGNS[is].name} data-tip={SIGNS[is].name} className="size-4 shrink-0">
    {SIGNS[is].mark}
  </span>
);

// Busy chats say what they are doing and for how long, instead of the last thing said.
export function Preview({ chat, wake }: { chat: Chat; wake?: number }) {
  const now = useNow(chat.status !== 'idle' || !!wake);
  if (chat.status === 'idle' && wake && wake > now)
    return (
      <span>
        <Clock className="mr-1 inline size-3 align-[-2px]" />
        Wakes {dayOf(wake) === dayOf(now) ? '' : `${shortDate.format(wake)}, `}
        {clock(wake)}
      </span>
    );
  if (chat.status === 'idle')
    return <span className={signOf(chat) === 'failed' ? 'text-bad' : ''}>{chat.preview.replace(/[*`#>]/g, '')}</span>;
  return (
    <span className={{ needs: 'text-warn', working: 'text-foreground', background: '' }[chat.status]}>
      {SIGNS[chat.status].name} <span className="num">{elapsed(now - chat.statusAt)}</span>
    </span>
  );
}

const slot = 'grid size-7 shrink-0 place-items-center max-md:size-9';
const rowText = 'flex min-h-6 items-center gap-1.5';

// An open group shows the button for a new chat in it where a closed one shows its time and state: its chats are right
// below and say that themselves. With a mouse, a closed one has the button on hover too.
export function GroupRow({
  group,
  machine,
  expanded,
  unsent,
  toggle,
  onNew,
  children,
}: {
  group: SidebarGroup;
  machine?: string;
  expanded: boolean;
  unsent: boolean;
  toggle: () => void;
  onNew: () => void;
  children: ReactNode;
}) {
  const { name, members, updatedAt } = group;
  const unread = members.some((c) => c.unread);
  const signs = members.map(signOf);
  const sign = URGENCY.find((x) => signs.includes(x));
  const Icon = expanded ? FolderOpen : Folder;
  // The state stays in view next to it.
  const onHover = `${sign ? 'right-6.5' : 'right-1'} opacity-0 group-has-focus-visible:opacity-100 pointer-fine:group-hover:opacity-100 pointer-coarse:hidden`;
  return (
    <div>
      <div className="group relative rounded-md hover:bg-hover">
        <button
          className="flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left"
          aria-expanded={expanded}
          onClick={toggle}
        >
          <span className={`${slot} text-muted-foreground`}>
            <Icon className="size-ico" />
          </span>
          <span className="min-w-0 flex-1">
            <span className={`${rowText} ${expanded ? 'pr-8' : ''}`}>
              <span className={`truncate text-sm ${unread ? 'font-semibold' : 'font-medium'}`}>{name}</span>
              <span className="num text-2xs text-muted-foreground">{members.length}</span>
              {!expanded && (
                <span className="ml-auto flex shrink-0 items-center gap-1.5 text-2xs text-muted-foreground">
                  {unsent && (
                    <Pencil role="img" aria-label="Unsent chat" data-tip="Unsent chat" className="size-3 shrink-0" />
                  )}
                  <span className="min-w-6 text-right group-has-focus-visible:invisible pointer-fine:group-hover:invisible">
                    {when(updatedAt)}
                  </span>
                  {sign && <Status is={sign} />}
                </span>
              )}
            </span>
            {machine && <span className="block truncate text-xs text-muted-foreground">{machine}</span>}
          </span>
        </button>
        <IconButton
          icon={Plus}
          label={`New chat in ${name}`}
          data-tip="New chat in group"
          onClick={onNew}
          className={`absolute ${machine ? 'top-1.5 pointer-coarse:-top-0.5' : 'inset-y-0 my-auto'} size-6! rounded-sm! hover:bg-strong/60! pointer-coarse:size-ctl! ${expanded ? 'right-1 pointer-coarse:-right-0.5' : onHover}`}
        />
      </div>
      {expanded && <div className="ml-[21px] border-l border-border pl-1 max-md:ml-[25px]">{children}</div>}
    </div>
  );
}

export const pin = (chat: Chat) =>
  void request(`/api/chats/${chat.id}/pin`, { pinned: chat.pinnedAt === null }).catch(notify);
export const pinLabel = (chat: Chat) => (chat.pinnedAt === null ? 'Pin' : 'Unpin');

// With a mouse, the actions show on hover in place of the time. On a touch screen, swiping the row left shows them:
// the row scrolls sideways and snaps open or shut, so the browser does the dragging.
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
  const sign = signOf(chat);
  const timer = useRef<number>(0);
  useEffect(() => () => clearTimeout(timer.current), [chat.id]);
  // Shut the row again, so it is closed whatever comes next.
  const swiped = (act: () => void) => (e: { currentTarget: HTMLElement }) => {
    e.currentTarget.parentElement!.scrollTo({ left: 0, behavior: 'smooth' });
    act();
  };
  const small =
    'grid size-6 place-items-center rounded-sm text-muted-foreground hover:bg-strong/60 pointer-fine:pointer-events-auto';
  return (
    <div className="group relative flex snap-x snap-mandatory overflow-x-hidden overscroll-x-contain rounded-md [scrollbar-width:none] pointer-coarse:overflow-x-auto">
      <button
        onClick={() => onClick(chat.id)}
        onMouseEnter={() => (timer.current = window.setTimeout(() => preview(chat), 60))}
        onMouseLeave={() => clearTimeout(timer.current)}
        onFocus={(e) => {
          if (e.currentTarget.matches(':focus-visible')) preview(chat);
        }}
        aria-current={active || undefined}
        className={`flex w-full shrink-0 snap-start items-center gap-2.5 px-2 py-1.5 text-left -outline-offset-2 ${active ? 'bg-muted' : 'hover:bg-hover'}`}
      >
        <span className={slot}>
          <Blob seed={chat.id} className="size-full" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className={`min-w-0 flex-1 truncate text-sm ${chat.unread ? 'font-semibold' : 'font-medium'}`}>
              {chat.title}
            </span>
            {/* As wide as the actions that take its place. */}
            <span className="flex min-w-12 shrink-0 items-center justify-end gap-1.5 text-2xs text-muted-foreground">
              {unsent && (
                <Pencil role="img" aria-label="Unsent reply" data-tip="Unsent reply" className="size-3 shrink-0" />
              )}
              {chat.automationId && (
                <Clock
                  role="img"
                  aria-label="Started by an automation"
                  data-tip="Started by an automation"
                  className="size-3 shrink-0"
                />
              )}
              {/* In a group nothing else says it is pinned. */}
              {chat.pinnedAt !== null && chat.groupId && (
                <Pin role="img" aria-label="Pinned" data-tip="Pinned" className="size-3 shrink-0" />
              )}
              {when(chat.updatedAt)}
            </span>
          </span>
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
              {machine && <span className="text-foreground/80">{machine} · </span>}
              <Preview chat={chat} wake={wake} />
            </span>
            {sign && <Status is={sign} />}
          </span>
        </span>
      </button>
      <span
        className={`pointer-events-none absolute top-0.5 right-0 flex items-center gap-0.5 rounded-md px-1 opacity-0 focus-within:opacity-100 pointer-fine:group-hover:opacity-100 pointer-coarse:hidden ${active ? 'bg-muted' : 'bg-hover'}`}
      >
        <button
          aria-label={`${pinLabel(chat)} chat`}
          data-tip={pinLabel(chat)}
          onClick={() => pin(chat)}
          className={small}
        >
          {chat.pinnedAt === null ? <Pin className="size-3.5" /> : <PinOff className="size-3.5" />}
        </button>
        <button
          aria-label="Delete chat"
          data-tip="Delete"
          onClick={() => onDelete(chat)}
          className={`${small} hover:text-bad!`}
        >
          <Trash2 className="size-3.5" />
        </button>
      </span>
      <button
        aria-label={`${pinLabel(chat)} chat`}
        onClick={swiped(() => pin(chat))}
        className="hidden w-16 shrink-0 place-items-center bg-muted pointer-coarse:grid"
      >
        {chat.pinnedAt === null ? <Pin className="size-5" /> : <PinOff className="size-5" />}
      </button>
      <button
        aria-label="Delete chat"
        onClick={swiped(() => onDelete(chat))}
        className="hidden w-16 shrink-0 snap-end place-items-center bg-bad text-white pointer-coarse:grid"
      >
        <Trash2 className="size-5" />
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
    <div className={`group flex items-center rounded-md pr-1 ${active ? 'bg-muted' : 'hover:bg-hover'}`}>
      <button onClick={onClick} className="flex min-w-0 flex-1 items-center gap-2.5 px-2 py-1.5 text-left">
        <span className={`${slot} text-muted-foreground`}>
          <SquarePen className="size-ico" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{title}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {machine && `${machine} · `}Draft{attached > 0 && ` · ${attached} attached`}
          </span>
        </span>
      </button>
      <IconButton
        icon={X}
        label="Discard draft"
        onClick={onDiscard}
        className="size-ctl-sm opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
      />
    </div>
  );
}

export function DeleteDialog({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const { deleteChat } = useApp();
  return (
    <Confirm
      title="Delete chat"
      body={`“${chat.title}” and everything in it will be deleted for good.`}
      action="Delete"
      // A deleted chat takes its unsent reply with it.
      onConfirm={() => deleteChat(chat.id).then(() => dropDraft(chat.id))}
      onClose={onClose}
    />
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
  subagent: BotIcon,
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

// A line in the log of what happened: an icon in the first column, then words. Steps, notes and folded steps share it.
const line =
  'flex min-h-7 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm text-muted-foreground max-md:min-h-9';
const raw = 'overflow-auto p-3 font-mono text-xs leading-5 wrap-anywhere whitespace-pre-wrap';
const box = 'rounded-md border border-border bg-card';

// What a command does, for a row with room for one line. Codex wraps commands in a shell, and half of all commands
// start by going to a folder or setting shell options.
export const headline = (command: string) =>
  command
    .replace(/^\S*\/\w*sh -lc (['"]?)([^]*?)\1?$/, '$2')
    .replace(/^((cd\s|set [-+])[^\n;&|]+(&&|[;\n])\s*)+(?=.)/, '');

const Step = memo(function Step({ part, onOpen }: { part: Tool; onOpen?: (id: string, open: boolean) => void }) {
  const chatId = useContext(ChatIdCtx);
  const live = useContext(NestedCtx).get(part.id) ?? [];
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState<ToolDetails>();
  const [error, setError] = useState(false);
  // An expanded subagent can finish after its children loaded. Fetch its new report too.
  const needsDetails =
    (part.hasOutput && !details?.output) || (part.hasInput && !details?.input) || (Boolean(part.steps) && !details);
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
  }, [chatId, part.id, open, needsDetails]);
  const nested = details ? (mergeItems(details.children, live) as Tool[]) : live;
  const count = Math.max(part.steps ?? 0, nested.length);
  const input = part.input ?? details?.input ?? part.detail;
  const result = part.output || details?.output;
  const Icon = ICON[part.name] ?? Wrench;
  const openable = Boolean(input || part.hasOutput || result || count);
  return (
    <div>
      <button
        onClick={() => {
          if (openable) {
            setError(false);
            setOpen(!open);
            onOpen?.(part.id, !open);
          }
        }}
        aria-expanded={openable ? open : undefined}
        className={`${line} -outline-offset-2 ${openable ? 'hover:bg-hover' : 'cursor-default'}`}
      >
        {part.state === 'running' ? (
          <Ring className="size-4 p-px" />
        ) : (
          <Icon className={`size-4 shrink-0 ${part.state === 'failed' ? 'text-bad' : ''}`} />
        )}
        <span className="shrink-0">{part.job ? JOB_LABEL[part.job.status] : (VERB[part.name] ?? part.name)}</span>
        <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground/85">
          {part.progress || headline(part.detail)}
        </code>
        {count > 0 && (
          <span className="shrink-0 text-xs">
            {count} {count === 1 ? 'step' : 'steps'}
          </span>
        )}
        {part.ask && part.ask.state !== 'pending' && <span className="shrink-0 text-xs">{ASKED[part.ask.state]}</span>}
        {openable && <ChevronRight className={`size-3.5 shrink-0 ${open ? 'rotate-90' : ''}`} />}
      </button>
      {open && (
        <div className="mr-2 mb-2 ml-[34px] space-y-2">
          {nested.length > 0 && (
            <div className="-ml-[19px] border-l border-border pl-2.5">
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
          {(input || result) && (
            <div className={`${box} divide-y divide-border`}>
              {input && <pre className={`${raw} max-h-32 text-muted-foreground`}>{input}</pre>}
              {result && <pre className={`${raw} max-h-72`}>{result}</pre>}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

// Steps in a row. A long run keeps its last four in view and folds the ones before them, so a reply is never pushed
// off the screen by the work behind it, and nothing jumps when the work is done. One that still runs, or that someone
// is reading, stays.
const SHOWN_STEPS = 4;
function Steps({ parts }: { parts: Tool[] }) {
  const [all, setAll] = useState(false);
  const [reading, setReading] = useState<string[]>([]);
  const onOpen = useCallback(
    (id: string, open: boolean) => setReading((ids) => (open ? [...ids, id] : ids.filter((x) => x !== id))),
    [],
  );
  const done = parts.slice(0, -SHOWN_STEPS).filter((part) => part.state !== 'running' && !reading.includes(part.id));
  const folded = done.length > 1 ? done : [];
  const failed = folded.filter((part) => part.state === 'failed').length;
  return (
    <div className="-mx-2">
      {folded.length > 0 && (
        <button aria-expanded={all} onClick={() => setAll(!all)} className={`${line} -outline-offset-2 hover:bg-hover`}>
          <ChevronRight className={`size-4 shrink-0 ${all ? 'rotate-90' : ''}`} />
          {folded.length} earlier steps
          {failed > 0 && <span className="text-xs text-bad">{failed} failed</span>}
        </button>
      )}
      {(all ? parts : parts.filter((part) => !folded.includes(part))).map((part) => (
        <Step key={part.id} part={part} onOpen={onOpen} />
      ))}
    </div>
  );
}

// Something that waits for an answer, or did. The amber edge is the same amber as in the chat list.
const Card = ({ children }: { children: ReactNode }) => (
  <div className="w-full max-w-xl rounded-lg border border-needs/40 bg-card p-4">{children}</div>
);

function AskCard({ chatId, part }: { chatId: string; part: Tool }) {
  const { answer } = useApp();
  const [busy, setBusy] = useState(false);
  const Icon = ICON[part.name] ?? Wrench;
  const reply = (decision: 'once' | 'always' | 'reject') => {
    setBusy(true);
    answer(chatId, part.ask!.requestId, decision).catch((err) => (notify(err), setBusy(false)));
  };
  return (
    <Card>
      <div className="flex items-center gap-2 text-sm font-medium">
        <Icon className="size-4 text-muted-foreground" />
        <span className="flex-1">
          {part.name === 'shell'
            ? 'Run command'
            : ['edit', 'write', 'patch'].includes(part.name)
              ? 'Change a file'
              : part.name.startsWith('Allow ')
                ? part.name
                : `Use ${part.name}`}
        </span>
        <Status is="needs" />
      </div>
      <pre className={`mt-3 max-h-72 ${box} ${raw} bg-background!`}>{part.input ?? part.detail}</pre>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button tone="primary" disabled={busy} onClick={() => reply('once')}>
          {part.ask?.scope === 'turn' ? 'Allow for this turn' : 'Allow once'}
        </Button>
        {part.ask?.canAlways !== false && (
          <Button disabled={busy} onClick={() => reply('always')}>
            Always allow
          </Button>
        )}
        <Button tone="ghost" disabled={busy} onClick={() => reply('reject')}>
          Deny
        </Button>
      </div>
    </Card>
  );
}

// One question. With options, a tap picks (and sends, when it is the only question). `custom` also allows typing.
function FieldInput({
  field: asked,
  value,
  onChange,
  onPick,
}: {
  field: Field;
  value: string | string[] | undefined;
  onChange: (v: string | string[]) => void;
  onPick?: (v: string) => void;
}) {
  // Kept apart from the answer: on the way to a longer answer, the words can be the same as an option.
  const [typed, setTyped] = useState('');
  const picked = (v: string) => (Array.isArray(value) ? value.includes(v) : !typed && value === v);
  const toggle = (v: string) => {
    if (onPick) return onPick(v);
    setTyped('');
    if (!asked.multiple) return onChange(v);
    const list = Array.isArray(value) ? value : [];
    onChange(list.includes(v) ? list.filter((x) => x !== v) : [...list, v]);
  };
  return (
    <div>
      {asked.title && <p className="text-sm font-medium">{asked.title}</p>}
      {asked.description && <p className="text-sm text-muted-foreground">{asked.description}</p>}
      {asked.options.length > 0 && (
        <div className="mt-3 divide-y divide-border overflow-hidden rounded-md border border-border bg-background">
          {asked.options.map((o) => (
            <button
              key={o.value}
              aria-pressed={picked(o.value)}
              onClick={() => toggle(o.value)}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm -outline-offset-2 hover:bg-hover aria-pressed:bg-muted"
            >
              <span className="min-w-0 flex-1">
                <span className="block">{o.label}</span>
                {o.description && <span className="block text-xs text-muted-foreground">{o.description}</span>}
              </span>
              {picked(o.value) && <Check className="size-4 shrink-0" />}
            </button>
          ))}
        </div>
      )}
      {(asked.custom || !asked.options.length) && (
        <input
          value={typed}
          onChange={(e) => {
            setTyped(e.target.value);
            onChange(e.target.value);
          }}
          aria-label={asked.title || asked.description}
          placeholder={asked.options.length ? 'Or type your own' : 'Type your answer'}
          className={`mt-2 w-full ${input}`}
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
    answerForm(chatId, form.formId, a).catch((err) => (notify(err), setBusy(false)));
  };
  // Answered, it is one more line in the log.
  if (form.state !== 'pending')
    return (
      <div className="-mx-2">
        {form.fields.map((f) => (
          <p key={f.key} className={`${line} items-start py-1`}>
            <CircleHelp className="mt-0.5 size-4 shrink-0" />
            <span className="min-w-0 break-words">
              {f.description || f.title}{' '}
              <span className="text-foreground">
                {form.answer
                  ? [form.answer[f.key]].flat().join(', ')
                  : form.state === 'expired'
                    ? 'Expired'
                    : 'Skipped'}
              </span>
            </span>
          </p>
        ))}
      </div>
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
          <Button tone="primary" onClick={() => send(answer)}>
            Send answer
          </Button>
        )}
      </fieldset>
    </Card>
  );
}

export function FileChips({ files, mine }: { files: FileRef[]; mine?: boolean }) {
  const owner = useOwner();
  return (
    <div className={`flex w-full max-w-[85%] flex-wrap items-start gap-2 ${mine ? 'justify-end' : ''}`}>
      {files.map((f) =>
        isImage(f.name) ? (
          <Picture
            key={f.id}
            src={fileUrl(f.id, owner)}
            alt={f.name}
            className="max-h-96 rounded-lg border border-border"
          />
        ) : (
          <a
            key={f.id}
            href={fileUrl(f.id, owner)}
            className="flex h-ctl max-w-60 items-center gap-2 rounded-md border border-border px-2.5 text-sm hover:border-strong"
          >
            <FileIcon className="size-4 shrink-0 text-muted-foreground" />
            <span className="truncate">{f.name}</span>
          </a>
        ),
      )}
    </div>
  );
}

// When a message was sent. Hovering shows the full date.
const Stamp = ({ at }: { at: number }) => (
  <span data-tip={new Date(at).toLocaleString()} className="text-2xs text-muted-foreground">
    {clock(at)}
  </span>
);

// A message with a line under it for its time and a button that copies the text. With a mouse the line shows while the
// pointer is over the message; its room is always there, so nothing moves. A phone has no hover, so the time stays and
// holding a finger on the message shows the button; a tap anywhere else hides it again. While hidden it can't be
// tapped by accident. The phone's own select-and-copy menu is turned off, or it would open on the same hold.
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
      className={`group/copy flex min-w-0 flex-col pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none] ${mine ? 'max-w-[85%] items-end' : 'w-full items-start'}`}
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
      <div
        className={`flex h-6 items-center gap-1 pointer-fine:h-5 pointer-fine:opacity-0 pointer-fine:group-hover/copy:opacity-100 pointer-fine:focus-within:opacity-100 ${mine ? 'flex-row-reverse' : ''}`}
      >
        <Stamp at={at} />
        <button
          type="button"
          aria-label={copied ? 'Copied' : 'Copy'}
          data-tip="Copy"
          onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied(true), notify)}
          className={`grid h-5 w-6 place-items-center rounded-sm text-muted-foreground hover:bg-muted hover:text-foreground pointer-coarse:w-11 ${held ? 'bg-muted text-foreground' : 'pointer-coarse:pointer-events-none pointer-coarse:opacity-0'}`}
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </button>
      </div>
    </div>
  );
}

// Keep each row's layout and paint isolated, but measure its full height even offscreen.
// Loading history can replace a tool card with a much taller one before we restore the scroll position.
function Day({ at, children }: { at: number; children: ReactNode }) {
  return (
    <section className="space-y-2 [&>*+*]:[contain:content]">
      <div className="pointer-events-none sticky top-0 z-10 flex h-12 items-center justify-center bg-linear-to-b from-background from-60% to-transparent">
        <span className="rounded-full border border-border bg-background px-2.5 text-2xs leading-5 text-muted-foreground">
          {dayLabel(at)}
        </span>
      </div>
      {children}
    </section>
  );
}

type Block = Item | Tool[];

// Back-to-back steps share one card; a step that waits for approval gets its own.
export function blocksOf(items: Item[]) {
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

const dockRow = 'flex min-h-8 items-center gap-2.5 px-3 text-xs max-md:min-h-10';

function BackgroundTask({ chatId, task, steps }: { chatId: string; task: Tool; steps?: Tool[] }) {
  const job = task.job!;
  const now = useNow(true);
  const [stopping, setStopping] = useState(false);
  const [output, setOutput] = useState('');
  const [open, setOpen] = useState(false);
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
  const count = steps && `${steps.length} ${steps.length === 1 ? 'step' : 'steps'}`;
  const progress = [count, output || latest?.progress || latest?.detail || task.progress].filter(Boolean).join(' · ');
  return (
    <div>
      <div className="flex items-center pr-1 hover:bg-hover">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={`${dockRow} min-w-0 flex-1 text-left -outline-offset-2`}
        >
          <Ring />
          <span className="flex min-w-0 flex-1 items-baseline gap-x-2.5 max-md:flex-col max-md:py-1.5">
            <span className="max-w-full truncate font-mono md:max-w-[60%] md:shrink-0">{headline(task.detail)}</span>
            <span className="max-w-full min-w-0 truncate font-mono text-2xs text-muted-foreground">{progress}</span>
          </span>
          <span className="num shrink-0 text-2xs text-muted-foreground">{elapsed(now - job.started)}</span>
        </button>
        <button
          type="button"
          disabled={stopping}
          aria-label={'Stop ' + headline(task.detail)}
          data-tip="Stop"
          className={`${iconButton} size-6! rounded-sm max-md:size-ctl!`}
          onClick={() => {
            setStopping(true);
            request(path + '/cancel', {}).catch((err) => {
              setStopping(false);
              notify(err);
            });
          }}
        >
          {stopping ? <Ring /> : <Square className="size-3 fill-current" />}
        </button>
      </div>
      {open && <pre className={`${raw} max-h-32 pt-1 text-muted-foreground`}>{task.input ?? task.detail}</pre>}
    </div>
  );
}

// A goal, a wake-up or a task that is only words. It can be a paragraph, so it is cut until you press it.
function DockText({ icon, text }: { icon: ReactNode; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={() => setOpen(!open)}
      className={`${dockRow} w-full py-1.5 text-left -outline-offset-2 hover:bg-hover`}
    >
      {icon}
      <span className={`min-w-0 ${open ? 'wrap-anywhere whitespace-pre-wrap' : 'truncate'}`}>
        {open ? text : headline(text)}
      </span>
    </button>
  );
}

// What goes on besides the conversation: the goal, work in the background and planned wake-ups. It sits on top of the
// message box, so it is in view wherever you are in the chat. More than two tasks fold into one line.
export function Dock({ chat, items }: { chat: Chat; items: Item[] }) {
  const [open, setOpen] = useState(false);
  const nested = nestedOf(items);
  const jobs = items.filter((item): item is Tool => item.kind === 'tool' && item.job?.status === 'running');
  const pending = chat.pending ?? [];
  const goals = pending.filter((text) => text.startsWith('Goal: '));
  const tasks = pending.filter((text) => !text.startsWith('Goal: '));
  const count = jobs.length + tasks.length;
  if (!goals.length && !count) return null;
  const label = `${count} background ${count === 1 ? 'task' : 'tasks'}`;
  return (
    <section
      aria-label={count ? label : 'Goal'}
      className="mx-3 max-h-[30dvh] divide-y divide-border overflow-x-hidden overflow-y-auto rounded-t-lg border border-b-0 border-border bg-sidebar"
    >
      {goals.map((text) => (
        <DockText
          key={text}
          icon={<Target role="img" aria-label="Goal" data-tip="Goal" className="size-3.5 shrink-0" />}
          text={text.slice('Goal: '.length)}
        />
      ))}
      {count > 2 && (
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={`${dockRow} w-full -outline-offset-2 hover:bg-hover`}
        >
          <Ring />
          <span className="flex-1 text-left">{label}</span>
          <ChevronDown className={`size-3.5 text-muted-foreground ${open ? '' : 'rotate-180'}`} />
        </button>
      )}
      {(open || count <= 2) && (
        <>
          {/* They are only words, and two can be the same. */}
          {tasks.map((text, i) => (
            <DockText
              key={text + tasks.slice(0, i).filter((other) => other === text).length}
              icon={
                text.startsWith('Wakes up') ? (
                  <Clock className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <Ring className="size-3.5" />
                )
              }
              text={text}
            />
          ))}
          {jobs.map((task) => (
            <BackgroundTask key={task.id} chatId={chat.id} task={task} steps={nested.get(task.id)} />
          ))}
        </>
      )}
    </section>
  );
}

function Working({ since }: { since: number }) {
  const now = useNow(true);
  return (
    <div className="flex items-center gap-2.5 text-sm text-muted-foreground" aria-label="Working">
      <Ring className="size-4 p-px" />
      Working <span className="num text-xs">{elapsed(now - since)}</span>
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
  return (
    <div className="space-y-3">
      <ChatIdCtx.Provider value={chat.id}>
        <NestedCtx.Provider value={nestedOf(items)}>
          {byDay(top).map((day) => (
            <Day key={dayOf(day[0].at)} at={day[0].at}>
              <Blocks chatId={chat.id} blocks={blocksOf(day)} target={target} />
            </Day>
          ))}
        </NestedCtx.Provider>
      </ChatIdCtx.Provider>
      {/* Its room is always there, so the page does not jump when the work starts or stops. */}
      <div className="h-6">{chat.status === 'working' && !historical && <Working since={chat.statusAt} />}</div>
    </div>
  );
}

// How full the model's context window was after its latest call. The numbers are in the tooltip and in Details.
function useContextUse(chat?: Chat) {
  const { models } = useModels(chat?.engine);
  const used = chat?.contextUsed ?? null;
  const max = chat?.contextWindow ?? models?.models.find((m) => m.id === chat?.model)?.context ?? 0;
  if (used === null || !max) return null;
  return { used, max, share: Math.min(1, used / max), text: `${tokens(used)} / ${tokens(max)}` };
}
type ContextUse = NonNullable<ReturnType<typeof useContextUse>>;
const Meter = ({ share, text }: ContextUse) => (
  <span className="flex min-w-0 items-center gap-3">
    <span className="h-1 w-24 shrink-0 overflow-hidden rounded-full bg-muted">
      <span className="block h-full bg-foreground" style={{ width: `${share * 100}%` }} />
    </span>
    <span className="num shrink-0 text-xs text-muted-foreground">{text}</span>
  </span>
);
function ContextRing({ used, max, share, text }: ContextUse) {
  const around = 2 * Math.PI * 6;
  return (
    <span
      role="progressbar"
      aria-label="Context window used"
      aria-valuenow={Math.min(used, max)}
      aria-valuemax={max}
      data-tip={`Context: ${text} tokens`}
      className="grid size-ctl shrink-0 place-items-center"
    >
      <svg viewBox="0 0 16 16" className="size-4 -rotate-90" fill="none" strokeWidth="2">
        <circle cx="8" cy="8" r="6" className="stroke-strong" />
        <circle
          cx="8"
          cy="8"
          r="6"
          className={share > 0.9 ? 'stroke-warn' : 'stroke-muted-foreground'}
          strokeDasharray={`${share * around} ${around}`}
        />
      </svg>
    </span>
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
      className={`min-w-0 scroll-mt-12 ${match ? '-mx-3 rounded-lg bg-accent/10 px-3 pt-3' : ''} ${mine ? 'flex flex-col items-end gap-2' : ''} ${mine && !first ? 'mt-5!' : ''}`}
    >
      {mine && item.files && <FileChips files={item.files} mine />}
      {item.text ? (
        <Copyable text={shownText(item)} at={item.at} mine={mine}>
          {mine ? (
            <div className="max-w-full rounded-lg bg-muted px-3.5 py-2 break-words whitespace-pre-wrap">
              {item.batch ? <Batch batch={item.batch} /> : item.text}
            </div>
          ) : (
            <InMessage.Provider value={item}>
              <div className="w-full min-w-0">
                <Markdown text={item.text} />
              </div>
            </InMessage.Provider>
          )}
        </Copyable>
      ) : (
        <Stamp at={item.at} />
      )}
    </div>
  );
});

// What a note from the app is about, by how it starts.
const NOTES: [RegExp, LucideIcon][] = [
  [/^Goal/, Target],
  [/^Plan mode/, ListTodo],
  [/^Retrying/, RotateCw],
  [/^(Interrupted|Stopped)/, CircleStop],
];

function Blocks({ chatId, blocks, target }: { chatId: string; blocks: Block[]; target?: string }) {
  return (
    <>
      {blocks.map((b, i) => {
        if (Array.isArray(b)) return <Steps key={b[0].id} parts={b} />;
        if (b.kind === 'message') return <Bubble key={b.id} item={b} first={!i} match={target === b.at + ':' + b.id} />;
        if (b.kind === 'tool') return <AskCard key={b.id} chatId={chatId} part={b} />;
        if (b.kind === 'form') return <FormCard key={b.id} chatId={chatId} form={b} />;
        const failed = b.kind === 'error';
        const Icon = failed ? CircleAlert : (NOTES.find(([starts]) => starts.test(b.text))?.[1] ?? Info);
        return (
          <div key={b.id} className={failed ? '' : '-mx-2'}>
            <p
              className={`${line} items-start ${failed ? 'border border-bad/30 bg-bad/5 px-3 py-2 text-foreground!' : 'py-1'}`}
            >
              <Icon className={`mt-0.5 size-4 shrink-0 ${failed ? 'text-bad' : ''}`} />
              <span className="min-w-0 wrap-anywhere">{b.text}</span>
            </p>
          </div>
        );
      })}
    </>
  );
}

// ---------- Composer ----------

// The engine's own mark.
export function EngineLogo({ engine, className = 'size-4 shrink-0' }: { engine: Engine; className?: string }) {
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
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
        ))}
      </svg>
    );
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden>
      <rect x="4" y="3" width="16" height="18" rx="1" fill="none" stroke="currentColor" strokeWidth="2.4" />
      <rect x="8" y="11" width="8" height="6" fill="currentColor" />
    </svg>
  );
}

export const engineOptions = (Object.entries(ENGINES) as [Engine, string][]).map(([id, name]) => ({
  id,
  name,
  icon: <EngineLogo engine={id} />,
}));
export const botOptions = (bots: Bot[]): Option[] => bots.map(({ id, name }) => ({ id, name }));
const LEVEL_HINTS: Record<string, string> = {
  ultra: 'Maximum reasoning with automatic delegation',
  persistent: 'Works longer and may use more of your limits',
};
// The model's own levels, and leaving it to the model.
const levelOptions = ({ levels, defaultLevel }: Model): Option[] => [
  { id: '', name: 'Default', hint: defaultLevel && reasoningName(defaultLevel) },
  ...levels.map((id) => ({ id, name: reasoningName(id), hint: LEVEL_HINTS[id] })),
];
const speedOptions = (speeds: NonNullable<Model['speeds']>): Option[] => [
  { id: '', name: 'Standard' },
  ...speeds.map(({ id, name, description }) => ({ id, name, hint: description })),
];
const nameOf = (models: Model[], id: string) =>
  models.find((m) => m.id === id)?.name ?? (id.split('/').at(-1) || 'Model');

type PickProps = { value: string; onChange: (id: string) => void; className?: string; end?: boolean };

export function ModelPicker({
  models,
  value,
  children,
  ...rest
}: PickProps & { models: Model[]; children?: ReactNode }) {
  return (
    <Picker label="Model" options={models} value={value} popup="md:w-72" {...rest}>
      {children ?? <span className="min-w-0 flex-1 truncate">{nameOf(models, value)}</span>}
    </Picker>
  );
}

// How hard the model thinks, and how fast it answers. Neither shows for a model without the choice, so there is never
// an empty control to explain.
export function ReasoningPicker({ model, ...rest }: PickProps & { model?: Model }) {
  if (!model?.levels.length) return null;
  const compact = rest.className === pill;
  return (
    <Picker label="Reasoning" options={levelOptions(model)} {...rest}>
      {compact && <Brain className="size-3.5 shrink-0" />}
      <span className="min-w-0 flex-1 truncate">
        {reasoningName(rest.value || (compact && model.defaultLevel) || '')}
      </span>
    </Picker>
  );
}
export function SpeedPicker({ model, ...rest }: PickProps & { model?: Model }) {
  if (!model?.speeds?.length) return null;
  const compact = rest.className === pill;
  const current = model.speeds.find((s) => s.id === rest.value);
  return (
    <Picker label="Speed" options={speedOptions(model.speeds)} {...rest}>
      {compact && <Zap className={`size-3.5 shrink-0 ${current ? 'fill-current text-foreground' : ''}`} />}
      {(!compact || current) && <span className="min-w-0 flex-1 truncate">{current?.name ?? 'Standard'}</span>}
    </Picker>
  );
}

const accessTip = (access: Access, codex: boolean) => {
  const mode = ACCESS.find((a) => a.id === access)!;
  return `${mode.name}: ${codex && access === 'ask' ? codexAskHint : mode.hint}`;
};

// Amber means the bot does not ask before it acts.
const AccessIcon = ({ access, className }: { access: Access; className: string }) => {
  const Icon = access === 'full' ? ShieldAlert : ShieldCheck;
  return <Icon className={`${className} ${access === 'full' ? 'text-warn' : 'text-muted-foreground'}`} />;
};

// Only the shield shows, to keep the box small.
function AccessButton({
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
  return (
    <IconButton
      icon={full ? ShieldAlert : ShieldCheck}
      label={ACCESS.find((a) => a.id === access)!.name}
      data-tip={disabled ? 'Stop Codex before changing access' : accessTip(access, codex)}
      aria-disabled={disabled}
      onClick={() => !disabled && onChange(full ? 'ask' : 'full')}
      className={`${full ? 'text-warn hover:text-warn' : ''} aria-disabled:opacity-50`}
    />
  );
}

// One setting: what it is on the left, the control on the right.
const SheetRow = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-h-13 items-center justify-between gap-4 px-4 py-1.5 text-sm md:min-h-11 md:px-3">
    <span className="shrink-0 text-muted-foreground">{label}</span>
    {children}
  </div>
);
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

// What is attached to the message being written: an image shows as a thumbnail, the way it will in the message,
// and other files by name. A file still uploading keeps its name and a spinner.
export function PendingUploads({ uploads, onRemove }: { uploads: Draft['uploads']; onRemove: (key: string) => void }) {
  const owner = useOwner();
  if (!uploads.length) return null;
  const remove = (key: string, name: string, className: string) => (
    <button
      type="button"
      aria-label={`Remove ${name}`}
      onClick={() => onRemove(key)}
      className={`grid size-5 shrink-0 place-items-center text-muted-foreground hover:text-foreground pointer-coarse:size-7 ${className}`}
    >
      <X className="size-3" />
    </button>
  );
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pt-3">
      {uploads.map((u) =>
        u.ref && isImage(u.name) ? (
          <span key={u.key} className="relative">
            <Picture
              src={fileUrl(u.ref.id, owner)}
              alt={u.name}
              className="size-16 rounded-md border border-border object-cover"
            />
            {remove(u.key, u.name, 'absolute -top-1.5 -right-1.5 rounded-full border border-border bg-card')}
          </span>
        ) : (
          <span
            key={u.key}
            className="flex h-ctl-sm max-w-52 items-center gap-1.5 rounded-md border border-border pr-1 pl-2 text-xs"
          >
            {u.ref ? <FileIcon className="size-3.5 shrink-0 text-muted-foreground" /> : <Ring />}
            <span className="truncate">{u.name}</span>
            {remove(u.key, u.name, 'rounded-sm hover:bg-muted')}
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

// The message box: words on top with the whole width to themselves, then one row of controls. With room, each choice
// has its own control. Without it (a phone, or next to an artifact) they share one button that opens them as a list.
// Without a chat it starts one; `onCreated` then gets the new chat's id. What is in the box is kept under `draftId`.
export function Composer({
  chat,
  draftId,
  group,
  onCreated,
  onReply,
}: {
  chat?: Chat;
  draftId: string;
  group?: string;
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
  const edit = (patch: Partial<Draft>) => editDraft(draftId, chat ? patch : { ...patch, newChat: true, group });
  // The access a new chat will start with, once picked. Until then, the server's default. What the pill shows is
  // what gets sent, even while the default is still loading.
  const access = chat?.access ?? draft.access ?? models?.defaultAccess ?? 'ask';
  // The model a new chat will start with, once picked. Until then, the server's default.
  const model = chat?.model ?? draft.model ?? models?.default ?? '';
  // The reasoning level for it: one of the model's, or '' for the model's own default.
  const reasoning = chat?.reasoning ?? draft.reasoning ?? '';
  const selected = models?.models.find((m) => m.id === model);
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

  // The box grows with the words, up to a third of a phone's screen. A take takes the text away, so there is no box to
  // size while it records.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, Math.max(176, innerHeight * 0.34))}px`;
  }, [text]);

  // The upload may finish after this screen is gone (another chat was opened), so it writes to the draft, not to a
  // state of this screen.
  const attach = (files: FileList | null) => {
    for (const file of files ?? []) {
      const key = crypto.randomUUID();
      edit({ uploads: [...draftOf(draftId).uploads, { key, name: file.name }] });
      uploadFile(file, owner)
        .then((ref) => endUpload(key, ref))
        .catch((err) => {
          notify(err);
          endUpload(key);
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
              group: group && localId(group),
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
      notify(err);
    } finally {
      flying.delete(draftId);
      tellFlight();
    }
  };

  // The server refuses a level the model does not have, so a new model without it goes back to its own default.
  const chooseModel = (id: string) => {
    if (chat) return void setModel(chat.id, id).catch((err) => notify(err));
    const keepsReasoning = (models?.models.find((m) => m.id === id)?.levels ?? []).includes(draft.reasoning ?? '');
    edit({
      engine,
      model: id,
      reasoning: keepsReasoning ? draft.reasoning : '',
      speed: models?.models.find((m) => m.id === id)?.speeds?.some((s) => s.id === speed) ? speed : '',
    });
  };
  const chooseReasoning = (level: string) => {
    if (chat) return void setReasoning(chat.id, level).catch((err) => notify(err));
    edit({ engine, reasoning: level });
  };
  const dictating = voice.state === 'recording' || voice.state === 'finishing';
  const chooseSpeed = (value: string) => {
    if (chat) return void setSpeed(chat.id, value).catch(notify);
    edit({ engine, speed: value });
  };
  const chooseEngine = (id: string) =>
    edit({ engine: id as Engine, model: undefined, reasoning: undefined, speed: undefined });
  const chooseAccess = (a: Access) => (chat ? void setAccess(chat.id, a).catch(notify) : edit({ access: a }));
  const context = useContextUse(chat);
  const sheet = useId();
  // A turn runs with what it started on.
  const fixed = engine === 'claude' && busy;
  const locked = codex && busy;
  const modelName = nameOf(models?.models ?? [], model);
  const level = selected?.levels.length ? reasoningName(reasoning || selected.defaultLevel || '') : '';
  const access_ = <AccessButton access={access} codex={codex} disabled={locked} onChange={chooseAccess} />;
  const loading = !resolved && !models?.error;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
      className="@container relative rounded-lg border border-border bg-card focus-within:border-strong"
    >
      {menu && <CommandMenu codex={codex} items={menu.items} active={active} onActive={setLit} onPick={pick} />}
      {(models?.error || voice.error) && (
        <div className="space-y-1 border-b border-border px-3.5 py-2">
          {models?.error && <Alert retry={reload}>{models.error}</Alert>}
          {voice.error && <Alert>{voice.error}</Alert>}
        </div>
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
            className="block w-full resize-none bg-transparent px-3.5 pt-3 pb-1.5 placeholder:text-muted-foreground max-md:px-4 max-md:pt-3.5 max-md:pb-2.5"
          />
          <div className="flex items-center gap-1 px-2 pb-2">
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(e) => (attach(e.target.files), (e.target.value = ''))}
            />
            <IconButton icon={Paperclip} label="Attach files" onClick={() => picker.current?.click()} />
            <div className="hidden min-w-0 items-center gap-1 @min-[600px]:flex">
              {!chat && bots.length > 0 && (
                <Picker
                  label="Bot"
                  options={botOptions(bots)}
                  value={botId}
                  onChange={(id) => edit({ botId: id })}
                  className={pill}
                >
                  <BotIcon className="size-3.5 shrink-0" />
                  <span className="truncate">{bots.find((b) => b.id === botId)?.name}</span>
                </Picker>
              )}
              {!chat && !loading && (
                <Picker label="Engine" options={engineOptions} value={engine} onChange={chooseEngine} className={pill}>
                  <EngineLogo engine={engine} className="size-3.5 shrink-0" />
                  <span className="truncate">{ENGINES[engine]}</span>
                </Picker>
              )}
              {chat && models?.error && (
                <span className="flex items-center gap-1.5 px-2 text-xs text-muted-foreground">
                  <EngineLogo engine={engine} className="size-3.5" /> {ENGINES[engine]}
                </span>
              )}
              {models && !models.error && (
                <fieldset disabled={fixed} className="flex min-w-0 items-center gap-1">
                  <ModelPicker models={models.models} value={model} onChange={chooseModel} className={pill}>
                    {chat && <EngineLogo engine={engine} className="size-3.5 shrink-0" />}
                    <span className="truncate">{modelName}</span>
                  </ModelPicker>
                  <ReasoningPicker model={selected} value={reasoning} onChange={chooseReasoning} className={pill} />
                  <SpeedPicker model={selected} value={speed} onChange={chooseSpeed} className={pill} />
                </fieldset>
              )}
            </div>
            <span className="hidden @min-[600px]:contents">{access_}</span>
            {loading ? (
              <Ring label="Loading harness" className="mx-2 size-4 text-muted-foreground" />
            ) : (
              <button
                type="button"
                aria-label={`Chat options: ${[ENGINES[engine], modelName, level, ACCESS.find((a) => a.id === access)!.name].filter(Boolean).join(', ')}`}
                aria-haspopup="dialog"
                popoverTarget={sheet}
                className={`${pill} h-ctl! text-foreground! @min-[600px]:hidden`}
              >
                <AccessIcon access={access} className="size-4 shrink-0" />
                <EngineLogo engine={engine} className="size-3.5 shrink-0 @max-[310px]:hidden" />
                {/* One line of room: what does not fit beside the name drops to a second line that never shows. */}
                <span className="flex h-5 min-w-0 flex-wrap items-center gap-x-1.5 overflow-hidden text-left leading-5">
                  <span className="max-w-full truncate">{modelName}</span>
                  {level && <span className="text-muted-foreground">{level}</span>}
                  {speed && <Zap className="h-5 w-3 fill-current text-muted-foreground" />}
                </span>
              </button>
            )}
            <Popup id={sheet} className="md:w-80">
              <div className="min-h-0 divide-y divide-border overflow-y-auto">
                {context && (
                  <SheetRow label="Context">
                    <Meter {...context} />
                  </SheetRow>
                )}
                <SheetRow label="Bot">
                  {chat ? (
                    <span className="truncate">{bots.find((b) => b.id === botId)?.name}</span>
                  ) : (
                    <Picker
                      label="Bot"
                      options={botOptions(bots)}
                      value={botId}
                      onChange={(id) => edit({ botId: id })}
                      className={sheetPick}
                      end
                    />
                  )}
                </SheetRow>
                <SheetRow label="Engine">
                  {chat ? (
                    <span className="flex items-center gap-2">
                      <EngineLogo engine={engine} /> {ENGINES[engine]}
                    </span>
                  ) : (
                    <Picker
                      label="Engine"
                      options={engineOptions}
                      value={engine}
                      onChange={chooseEngine}
                      className={sheetPick}
                      end
                    />
                  )}
                </SheetRow>
                {models && !models.error && (
                  <fieldset disabled={fixed} className="divide-y divide-border">
                    <SheetRow label="Model">
                      <ModelPicker
                        models={models.models}
                        value={model}
                        onChange={chooseModel}
                        className={sheetPick}
                        end
                      />
                    </SheetRow>
                    {!!selected?.levels.length && (
                      <SheetRow label="Reasoning">
                        <ReasoningPicker
                          model={selected}
                          value={reasoning}
                          onChange={chooseReasoning}
                          className={sheetPick}
                          end
                        />
                      </SheetRow>
                    )}
                    {!!selected?.speeds?.length && (
                      <SheetRow label="Speed">
                        <SpeedPicker model={selected} value={speed} onChange={chooseSpeed} className={sheetPick} end />
                      </SheetRow>
                    )}
                  </fieldset>
                )}
                <fieldset disabled={locked} className="space-y-2 px-4 py-3 disabled:opacity-50 md:px-3">
                  <Segmented label="Access" value={access} options={ACCESS} onChange={chooseAccess} />
                  <p className="text-xs text-muted-foreground">
                    {locked ? 'Stop Codex before changing access.' : accessTip(access, codex).split(': ')[1]}
                  </p>
                </fieldset>
              </div>
            </Popup>
            <span className="flex-1" />
            <span className="hidden @min-[600px]:contents">{context && <ContextRing {...context} />}</span>
            {/* The words go to the server, which hears them on this computer. */}
            {voice.state === 'asking' ? (
              <span className={iconButton}>
                <Ring className="size-4" />
              </span>
            ) : (
              <IconButton icon={Mic} label="Dictate" disabled={voice.state !== 'off'} onClick={begin} />
            )}
            {busy && !ready ? (
              <button
                type="button"
                aria-label="Stop"
                data-tip="Stop"
                onClick={() => void stop(chat!.id).catch(notify)}
                className={`${sendButton} ml-1`}
              >
                <Square className="size-3 fill-current max-md:size-3.5" />
              </button>
            ) : (
              <button
                aria-label="Send"
                data-tip="Send"
                data-keys="↵"
                disabled={!ready}
                className={`${sendButton} ml-1 disabled:bg-muted disabled:text-muted-foreground`}
              >
                {sending ? <Ring className="size-4" /> : <ArrowUp className="size-ico" />}
              </button>
            )}
          </div>
        </>
      )}
    </form>
  );
}
const sendButton =
  'grid size-ctl shrink-0 place-items-center rounded-md bg-primary text-primary-foreground hover:opacity-85 disabled:opacity-100';
const sheetPick = `${pill} h-ctl! text-sm! text-foreground!`;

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
    <div className="flex items-center gap-2 p-2">
      <IconButton icon={X} label="Cancel dictation" onClick={onCancel} />
      <div className="min-w-0 flex-1 space-y-1">
        {text && <p className="truncate text-xs text-muted-foreground">{text}</p>}
        <div ref={wave} aria-hidden className="flex h-4 items-center gap-[2px] overflow-hidden">
          {levels.map((level, i) => (
            <i key={i} className="w-[2px] rounded-full bg-foreground/70" style={{ height: `${2 + level * 14}px` }} />
          ))}
        </div>
      </div>
      <span className="num shrink-0 text-xs text-muted-foreground">{time}</span>
      <button
        type="button"
        aria-label={finishing ? 'Finishing dictation' : 'Stop dictation'}
        disabled={finishing}
        onClick={onStop}
        className={sendButton}
      >
        {finishing ? <Ring className="size-4" /> : <Square className="size-3 fill-current" />}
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
    // The view itself gets shorter when the message box or what sits on it grows.
    observer.observe(el);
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
  // Opening something is reading it, so its row stays put, also when its details arrive later. Closing it at the
  // bottom follows again. A line can stream in before the check, so near the bottom counts too.
  const onClick = (e: MouseEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    const toggle = (e.target as Element).closest('[aria-expanded]');
    if (toggle?.ariaExpanded === 'false') near.current = false;
    else if (toggle)
      requestAnimationFrame(() => {
        if (follow && el.scrollHeight - el.scrollTop - el.clientHeight < 40) near.current = true;
      });
  };
  return {
    ref,
    setTop,
    onScroll,
    onWheel,
    onClick,
    pause: () => {
      near.current = false;
    },
  };
}

export function RenameDialog({ chat, onClose }: { chat: Chat; onClose: () => void }) {
  const [title, setTitle] = useState(chat.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const save = async (close: () => void) => {
    setSaving(true);
    try {
      await request(`/api/chats/${chat.id}/rename`, { title: title.trim() });
      close();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Modal title="Rename chat" onClose={onClose}>
      {(close) => (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void save(close);
          }}
        >
          <div className="space-y-2 p-4">
            <input
              aria-label="Title"
              autoFocus
              onFocus={(e) => e.target.select()}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              maxLength={CHAT_TITLE_MAX}
              enterKeyHint="done"
              className={`w-full ${input}`}
            />
            {error && <Alert>{error}</Alert>}
          </div>
          <ModalFooter>
            <span className="num mr-auto text-2xs text-muted-foreground">
              {title.length}/{CHAT_TITLE_MAX}
            </span>
            <Button onClick={close}>Cancel</Button>
            <Button
              type="submit"
              tone="primary"
              disabled={saving || !title.trim() || title.trim().length > CHAT_TITLE_MAX}
            >
              Save
            </Button>
          </ModalFooter>
        </form>
      )}
    </Modal>
  );
}

// ---------- Details ----------

const Fact = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-h-8 items-center gap-4 text-sm">
    <dt className="w-20 shrink-0 text-muted-foreground">{label}</dt>
    <dd className="flex min-w-0 flex-1 items-center gap-2">{children}</dd>
  </div>
);

export function Details({ chat, machine, onClose }: { chat: Chat; machine?: string; onClose: () => void }) {
  const { feed } = useApp();
  const { bots } = useBots();
  const { models } = useModels(chat.engine);
  const context = useContextUse(chat);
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
  const model = models?.models.find((m) => m.id === chat.model);

  return (
    <div className="flex h-full flex-col">
      <header className="flex h-bar shrink-0 items-center justify-between border-b border-border pr-2 pl-4">
        <h2 className="text-sm font-medium">Details</h2>
        <IconButton icon={X} label="Close details" onClick={onClose} />
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto scroll-thin">
        <dl className="border-b border-border px-4 py-3">
          <Fact label="Bot">
            <span className="truncate">{bots.find((b) => b.id === chat.botId)?.name}</span>
          </Fact>
          <Fact label="Engine">
            <EngineLogo engine={chat.engine} /> {ENGINES[chat.engine]}
          </Fact>
          <Fact label="Model">
            <span className="truncate">{nameOf(models?.models ?? [], chat.model)}</span>
          </Fact>
          {!!model?.levels.length && (
            <Fact label="Reasoning">{reasoningName(chat.reasoning || model.defaultLevel || '')}</Fact>
          )}
          <Fact label="Access">{ACCESS.find((a) => a.id === chat.access)?.name}</Fact>
          {machine && (
            <Fact label="Machine">
              <span className="truncate">{machine}</span>
            </Fact>
          )}
          {context && (
            <Fact label="Context">
              <Meter {...context} />
            </Fact>
          )}
          <Fact label="Started">
            <span className="truncate">
              {shortDate.format(chat.createdAt)}, {clock(chat.createdAt)}
            </span>
          </Fact>
        </dl>
        <section className="px-4 py-3">
          <h3 className="mb-1 text-xs text-muted-foreground">Activity</h3>
          {error && <Alert>Could not load activity.</Alert>}
          {steps.length ? (
            <ChatIdCtx.Provider value={chat.id}>
              <NestedCtx.Provider value={nestedOf(items)}>
                <div className="-mx-2">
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

// Artifacts: HTML pages a bot made. In the chat each is a card. Opened, it fills a panel next to the chat, where its
// elements can be commented on. The page runs in a sandboxed frame; a small script in it (the server's picker.js) says
// where elements are. All that is drawn over the page, and everything typed, stays out here.
import {
  ARTIFACTS_PATH,
  COMMENT_MAX,
  type Anchor,
  type Artifact,
  type Chat,
  type Comment,
  type Item,
  isBusy,
} from '@acobot/shared';
import {
  ArrowUp,
  ChevronDown,
  CornerLeftUp,
  ExternalLink,
  LayoutTemplate,
  Loader2,
  MessageSquare,
  MessageSquarePlus,
  X,
} from 'lucide-react';
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from 'react';
import { endpoint, useOwner } from './machines';
import { request } from './store';

// The artifacts of the chat on screen, and how to open one in the panel.
export const Artifacts = createContext<{ list: Artifact[]; open: (id: string) => void }>({ list: [], open: () => {} });
// The message a picture or page is drawn in: its artifacts by path, and whether it is still being written.
export const InMessage = createContext<Pick<Extract<Item, { kind: 'message' }>, 'artifacts' | 'live'>>({});

const SANDBOX = 'allow-scripts allow-popups';
const cardSize = 'my-1 block w-72 max-w-full overflow-hidden rounded-xl border border-border bg-card';

export function ArtifactCard({ id, name }: { id?: string; name?: string }) {
  const owner = useOwner();
  const { list, open } = useContext(Artifacts);
  const artifact = list.find((x) => x.id === id);
  const title = artifact?.title ?? name;
  const count = artifact?.comments.length ?? 0;
  return (
    <span className={`relative ${cardSize} ${artifact ? 'hover:border-muted-foreground' : 'animate-pulse'}`}>
      <span className="block h-40 overflow-hidden border-b border-border bg-white">
        {artifact && (
          // The whole page, a quarter of its size.
          <iframe
            key={artifact.version}
            src={endpoint(owner, `${ARTIFACTS_PATH}/${id}?v=${artifact.version}`)}
            sandbox="allow-scripts"
            loading="lazy"
            aria-hidden
            tabIndex={-1}
            className="pointer-events-none h-[640px] w-[1152px] origin-top-left scale-25"
          />
        )}
      </span>
      <span className="flex h-10 items-center gap-2 px-3 text-sm font-medium">
        <LayoutTemplate className="size-4 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {count > 0 && (
          <span className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
            <MessageSquare className="size-3.5" />
            {count}
          </span>
        )}
      </span>
      {artifact && (
        <button
          type="button"
          aria-label={`Open ${title}`}
          onClick={() => open(artifact.id)}
          className="absolute inset-0 rounded-xl"
        />
      )}
    </span>
  );
}

// A sent batch in the chat: just what was asked. The text the bot got also says where each comment points.
export function Batch({ batch }: { batch: NonNullable<Extract<Item, { kind: 'message' }>['batch']> }) {
  const { open } = useContext(Artifacts);
  return (
    <>
      <button
        type="button"
        onClick={() => open(batch.artifact)}
        className="flex max-w-full items-center gap-1.5 text-xs opacity-70 hover:opacity-100"
      >
        <LayoutTemplate className="size-3.5 shrink-0" />
        <span className="truncate">{batch.title}</span>
      </button>
      <ol className="list-decimal pl-5">
        {batch.comments.map((text, i) => (
          <li key={i}>{text}</li>
        ))}
      </ol>
    </>
  );
}

type Box = { x: number; y: number; width: number; height: number };
type View = { hovered: Box | null; tag: string; picked: Box | null; watched: (Box | null)[]; scroll: number[] };
const NOTHING: View = { hovered: null, tag: '', picked: null, watched: [], scroll: [0, 0] };

// The page may say anything, so take only the parts we know, as plain numbers and short text.
const text = (value: unknown, max = 500) => (typeof value === 'string' ? value.slice(0, max) : '');
const number = (value: unknown) => (Number.isFinite(value) ? (value as number) : 0);
function box(value: any): Box | null {
  if (!value || typeof value !== 'object') return null;
  return { x: number(value.x), y: number(value.y), width: number(value.width), height: number(value.height) };
}
export function readPicker(data: any) {
  if (!data || typeof data !== 'object') return null;
  if (data.picker === 'ready' || data.picker === 'escape') return { kind: data.picker as 'ready' | 'escape' };
  if (data.picker === 'pick') {
    const { tag, selector, html, near } = data;
    const anchor = { tag: text(tag, 40), selector: text(selector), html: text(html), near: text(near) };
    return { kind: 'pick' as const, anchor };
  }
  if (data.picker !== 'state') return null;
  const list = (value: unknown) => (Array.isArray(value) ? value.slice(0, 100) : []);
  const view: View = {
    hovered: box(data.hovered),
    tag: text(data.tag, 40),
    picked: box(data.picked),
    watched: list(data.watched).map(box),
    scroll: [number(data.scroll?.[0]), number(data.scroll?.[1])],
  };
  return { kind: 'state' as const, view };
}

const Outline = ({ at, strong }: { at: Box | null; strong?: boolean }) =>
  at && (
    <div
      style={{ left: at.x - 3, top: at.y - 3, width: at.width + 6, height: at.height + 6 }}
      className={`absolute rounded-md border-2 border-warn ${strong ? 'bg-warn/20' : 'bg-warn/10'}`}
    />
  );

const icon = 'grid size-10 shrink-0 place-items-center rounded-full hover:bg-muted md:size-9';

export function ArtifactPanel({ artifact, chat, onClose }: { artifact: Artifact; chat: Chat; onClose: () => void }) {
  const { id, title, version, comments } = artifact;
  const owner = useOwner();
  const path = `${ARTIFACTS_PATH}/${id}`;
  const url = endpoint(owner, path);
  const frame = useRef<HTMLIFrameElement>(null);
  const popover = useRef<HTMLFormElement>(null);
  const [picking, setPicking] = useState(false);
  const [view, setView] = useState(NOTHING);
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [draft, setDraft] = useState('');
  const [listed, setListed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // They wait until the bot is done, and it keeps those it is working on.
  const working = isBusy(chat.status);
  const taken = (comment: Comment) => working && comment.sent;
  // On a phone the comment box takes room under the page. Floating, it would hide what it is about.
  const docked = matchMedia('(max-width: 639px)').matches;

  // The page has an origin of its own, so there is no address to name here. It learns nothing it does not know.
  const tell = (message: object) => frame.current?.contentWindow?.postMessage(message, '*');
  const watched = JSON.stringify(comments.map((c) => c.selector));
  const settle = () => tell({ picking, watched: JSON.parse(watched) });
  useEffect(settle, [picking, watched]);

  const heard = useEffectEvent((event: MessageEvent) => {
    if (!frame.current || event.source !== frame.current.contentWindow) return;
    const message = readPicker(event.data);
    if (message?.kind === 'state') setView(message.view);
    if (message?.kind === 'escape') setPicking(false);
    if (message?.kind === 'pick') {
      setAnchor(message.anchor);
      setError('');
    }
    // A new version starts where the reader was.
    if (message?.kind === 'ready') {
      settle();
      tell({ scroll: view.scroll });
    }
  });
  useEffect(() => {
    addEventListener('message', heard);
    return () => removeEventListener('message', heard);
  }, []);

  const open = anchor !== null;
  const opened = useEffectEvent(() => {
    popover.current?.querySelector('textarea')?.focus();
    // Once the page has made room for the box.
    if (docked) requestAnimationFrame(() => tell({ show: anchor!.selector }));
  });
  useEffect(() => {
    if (open) opened();
  }, [open]);
  // Under the element, else above it, and always inside the panel.
  useLayoutEffect(() => {
    const el = popover.current;
    const at = view.picked;
    if (!el || docked || !at) return;
    const area = el.parentElement!;
    const below = at.y + at.height + 10;
    const top = below + el.offsetHeight < area.clientHeight ? below : at.y - el.offsetHeight - 10;
    el.style.left = Math.max(8, Math.min(at.x, area.clientWidth - el.offsetWidth - 8)) + 'px';
    el.style.top = Math.max(8, Math.min(top, area.clientHeight - el.offsetHeight - 8)) + 'px';
  });

  function dismiss() {
    setAnchor(null);
    setDraft('');
    tell({ done: true });
  }
  // One request at a time. What was typed stays when it fails.
  async function run(route: string, body: object, after?: () => void) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await request(`${url}/${route}`, body);
      after?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const queue = () => draft.trim() && void run('comments', { ...anchor, text: draft }, dismiss);
  const send = () => void run('send', {}, () => (setListed(false), setPicking(false)));

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    if (open) dismiss();
    else setPicking(false);
  };

  const composer = open && (
    <form
      ref={popover}
      onSubmit={(event) => (event.preventDefault(), queue())}
      className={
        docked
          ? 'border-t border-border p-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]'
          : 'pointer-events-auto absolute w-80 rounded-xl border border-border bg-card p-3 shadow-xl'
      }
    >
      <div className="mb-2 flex items-center gap-1 text-sm font-medium">
        <span className="min-w-0 flex-1 truncate">Annotate &lt;{anchor.tag}&gt;</span>
        <button
          type="button"
          aria-label="Select the parent"
          title="Select the parent"
          onClick={() => tell({ parent: true })}
          className="-my-1 grid size-9 place-items-center rounded-full text-muted-foreground hover:bg-muted md:size-7"
        >
          <CornerLeftUp className="size-4" />
        </button>
      </div>
      <textarea
        aria-label="Comment"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          if (matchMedia('(pointer: coarse)').matches) return;
          event.preventDefault();
          queue();
        }}
        maxLength={COMMENT_MAX}
        rows={3}
        className="block w-full resize-none rounded-lg border border-border bg-background px-3 py-2 text-base outline-none focus:border-warn md:text-sm"
      />
      <div className="mt-2 flex justify-end gap-2 text-sm">
        <button type="button" onClick={dismiss} className="h-9 rounded-lg px-3 hover:bg-muted">
          Cancel
        </button>
        <button
          disabled={busy || !draft.trim()}
          className="h-9 rounded-lg bg-warn px-3 font-medium text-black disabled:opacity-40"
        >
          Queue
        </button>
      </div>
    </form>
  );

  return (
    <aside
      aria-label={title}
      onKeyDown={onKeyDown}
      className="fixed inset-0 z-20 flex flex-col bg-background pt-[env(safe-area-inset-top)] transition-transform duration-200 motion-reduce:transition-none max-lg:starting:translate-x-full lg:static lg:w-[clamp(30rem,50vw,72rem)] lg:shrink-0 lg:border-l lg:border-border"
    >
      <header className="flex h-14 shrink-0 items-center gap-1 border-b border-border px-2 pl-4">
        <h2 className="min-w-0 flex-1 truncate font-medium">{title}</h2>
        <button
          aria-label="Comment"
          title="Comment on an element"
          aria-pressed={picking}
          onClick={() => setPicking(!picking)}
          className={`${icon} pointer-coarse:hidden ${picking ? 'bg-warn/20 text-warn' : ''}`}
        >
          <MessageSquarePlus className="size-4.5" />
        </button>
        <a
          href={url}
          target="_blank"
          rel="noopener"
          aria-label="Open in a new tab"
          title="Open in a new tab"
          className={icon}
        >
          <ExternalLink className="size-4.5" />
        </a>
        <button aria-label="Close" onClick={onClose} className={icon}>
          <X className="size-4.5" />
        </button>
      </header>

      <div className="relative min-h-0 flex-1 overflow-hidden bg-white">
        {/* A fresh frame per version: changing its address instead would add steps to the browser's Back button. */}
        <iframe
          key={version}
          ref={frame}
          src={`${url}?pick&v=${version}`}
          title={title}
          sandbox={SANDBOX}
          className="absolute inset-0 size-full"
        />
        <div className="pointer-events-none absolute inset-0 overflow-hidden">
          {!open && <Outline at={view.hovered} />}
          {!open && view.hovered && (
            <span
              style={{ left: Math.max(2, view.hovered.x - 3), top: Math.max(2, view.hovered.y - 24) }}
              className="absolute rounded bg-warn px-1.5 font-mono text-[11px] leading-4.5 text-black"
            >
              {view.tag}
            </span>
          )}
          {open && <Outline at={view.picked} strong />}
          {comments.map((comment, i) => {
            const at = view.watched[i];
            return (
              at && (
                <span
                  key={comment.id}
                  style={{ left: Math.max(0, at.x - 10), top: Math.max(0, at.y - 10) }}
                  className={`absolute grid size-5 place-items-center rounded-full bg-warn text-[11px] font-semibold text-black shadow ${taken(comment) ? 'opacity-50' : ''}`}
                >
                  {i + 1}
                </span>
              )
            );
          })}
          {!docked && composer}
        </div>
      </div>

      {docked && composer}
      {error && (
        <p role="alert" className="border-t border-border px-4 py-2 text-sm text-bad">
          {error}
        </p>
      )}
      {!(docked && open) && (
        <footer
          className={`shrink-0 border-t border-border pb-[env(safe-area-inset-bottom)] ${comments.length ? '' : 'hidden pointer-coarse:block'}`}
        >
          {!comments.length && (
            <p className="py-2.5 text-center text-xs text-muted-foreground">Hold anything to comment</p>
          )}
          {listed && comments.length > 0 && (
            <ol className="max-h-[40dvh] overflow-y-auto border-b border-border py-1 scroll-thin">
              {comments.map((comment, i) => (
                <li key={comment.id} className="flex items-start gap-1 pr-2 text-sm hover:bg-muted">
                  <button
                    onClick={() => tell({ show: comment.selector })}
                    className="flex min-w-0 flex-1 items-start gap-2.5 py-2.5 pl-4 text-left"
                  >
                    <span className="grid size-5 shrink-0 place-items-center rounded-full bg-warn text-[11px] font-semibold text-black">
                      {i + 1}
                    </span>
                    <span className="min-w-0 wrap-anywhere whitespace-pre-wrap">{comment.text}</span>
                  </button>
                  {!taken(comment) && (
                    <button
                      aria-label={`Remove comment ${i + 1}`}
                      onClick={() => void run(`comments/${comment.id}/delete`, {})}
                      className="grid size-10 shrink-0 place-items-center rounded-full text-muted-foreground hover:text-foreground"
                    >
                      <X className="size-4" />
                    </button>
                  )}
                </li>
              ))}
            </ol>
          )}
          {comments.length > 0 && (
            <div className="flex h-14 items-center gap-2 px-2">
              <button
                aria-expanded={listed}
                aria-label={`${comments.length} ${comments.length === 1 ? 'comment' : 'comments'}`}
                onClick={() => setListed(!listed)}
                className="flex h-10 items-center gap-2 rounded-lg px-2 text-sm tabular-nums hover:bg-muted"
              >
                <MessageSquare className="size-4" />
                {comments.length}
                <ChevronDown className={`size-4 text-muted-foreground ${listed ? '' : 'rotate-180'}`} />
              </button>
              <span className="flex-1" />
              {working &&
                (chat.status === 'needs' ? (
                  <button onClick={onClose} className="h-9 rounded-lg px-3 text-sm text-warn hover:bg-muted lg:hidden">
                    Answer in chat
                  </button>
                ) : (
                  <Loader2 aria-label="Editing" className="mx-2 size-4 animate-spin text-muted-foreground" />
                ))}
              {!working && (
                <button
                  disabled={busy}
                  onClick={send}
                  className="flex h-9 items-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground disabled:opacity-40"
                >
                  <ArrowUp className="size-4" /> Send {comments.length}
                </button>
              )}
            </div>
          )}
        </footer>
      )}
    </aside>
  );
}

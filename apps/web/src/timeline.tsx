import { shownText, type Chat, type ChatPage, type Item, type UserMarker } from '@acobot/shared';
import { ArrowDown, X } from 'lucide-react';
import {
  memo,
  type RefObject,
  useEffectEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { clock, dayOf, shortDate } from './days';
import { markerPreview, markerWindow } from './scroll';
import { request, useApp } from './store';
import { Alert, IconButton, Ring } from './kit';
import { blocksOf, Dock, Messages, useStickToBottom } from './ui';
import { mergeItems } from './feed';

type TimelineProps = { chat: Chat; target?: string; jump: (target?: string) => void };

export const Timeline = memo(function Timeline(props: TimelineProps) {
  const { chat, target } = props;
  const { feed, online } = useApp();
  const page = useSyncExternalStore(feed.subscribe, () => feed.read(chat.id));
  const [older, setOlder] = useState<UserMarker[]>([]);
  const before = page?.before;
  useEffect(() => {
    if (!online || before == null) return;
    const controller = new AbortController();
    request<UserMarker[]>(`/api/chats/${chat.id}/markers`, undefined, controller.signal).then(
      (rows) => setOlder(rows.filter((row) => row.at < before)),
      () => {},
    );
    return () => controller.abort();
  }, [chat.id, before, online]);
  if (!page)
    return (
      <div className="grid flex-1 place-items-center text-sm text-muted-foreground">
        {!online && 'Messages load once connected'}
      </div>
    );
  const markers = before == null ? [] : older.slice();
  for (const item of page.items) {
    if (!item.parent && item.kind === 'message' && item.by === 'user') markers.push({ ...item, text: shownText(item) });
  }
  return <Window key={target} {...props} latest={page} markers={markers} />;
});

// Start with a screenful of recent blocks. Keep the rest ready for scrolling up. Steps in a row count once, the way
// they fold into a few lines: counted one by one, a long run would leave a page too short to fill the view.
export function cutBefore(items: Item[], count: number, end = Infinity) {
  const blocks = blocksOf(items.filter((i) => i.at < end));
  if (blocks.length <= count) return 0;
  return [blocks[blocks.length - count]].flat()[0].at;
}

// Search opens a window around a single message. Keep receiving the latest page independently,
// so Jump to latest never has to fetch the messages in between.
function Window({ chat, latest, target, jump, markers }: TimelineProps & { latest: ChatPage; markers: UserMarker[] }) {
  const path = '/api/chats/' + chat.id + '/items?';
  const at = target ? Number(target.split(':', 1)[0]) : undefined;
  const [distant] = useState(() => at !== undefined && latest.before !== null && at < latest.before);
  const [history, setHistory] = useState<ChatPage>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const [cut, setCut] = useState(() => (target ? 0 : cutBefore(latest.items, 18)));
  const { ref, onScroll, onWheel, onClick, pause, setTop } = useStickToBottom(latest, chat.id, !target);
  // How many blocks fill the view. A tall window needs more of them.
  const keep = useRef(48);
  // A long live session can add hundreds of cards. Trim in batches only while at the
  // bottom, leaving an expanded history or a reader who scrolled up alone.
  function scrolled() {
    onScroll();
    const el = ref.current;
    if (target || history || !el || latest.items.length < 72 || el.scrollHeight - el.scrollTop - el.clientHeight > 2)
      return;
    if (blocksOf(items).length > keep.current + 24) setCut(cutBefore(latest.items, keep.current));
  }
  const gap = history?.after != null && latest.before !== null && history.after < latest.before;
  const before = history ? history.before : latest.before;
  const after = gap ? history.after : null;
  const top = useRef<HTMLButtonElement>(null);
  const anchor = useRef<number | null>(null);
  const waiting = distant && !history;
  useEffect(() => {
    if (!distant) return;
    const controller = new AbortController();
    request<ChatPage>(path + 'around=' + at, undefined, controller.signal).then(setHistory, () => {
      if (!controller.signal.aborted) setError(true);
    });
    return () => controller.abort();
  }, [path, distant, at, retry]);

  // Wait for the matching page to mount. A later stream update must not pull the reader back.
  useLayoutEffect(() => {
    if (!target || waiting) return;
    const match = ref.current?.querySelector('[data-match]');
    match?.scrollIntoView({ block: 'start' });
  }, [ref, target, waiting]);
  const remember = () => {
    const el = ref.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 2) pause();
    // More was needed while at the bottom: what was there did not fill the view.
    else keep.current += 48;
    anchor.current = el.scrollHeight - el.scrollTop;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && anchor.current !== null) {
      setTop(el, el.scrollHeight - anchor.current);
      anchor.current = null;
    }
  }, [history, cut, ref, setTop]);

  async function extend(direction: 'before' | 'after') {
    if (loading) return;
    const earlier = direction === 'before';
    if (earlier && cut) {
      remember();
      setCut(cutBefore(latest.items, 48, cut));
      return;
    }
    const time = earlier ? before : after;
    if (time === null) return;
    setLoading(true);
    setError(false);
    try {
      const page = await request<ChatPage>(path + direction + '=' + time);
      if (earlier) remember();
      const old = history?.items ?? [];
      setHistory({
        items: earlier ? mergeItems(page.items, old) : mergeItems(old, page.items),
        before: earlier ? page.before : before,
        after: earlier ? after : page.after,
      });
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }
  const loadEarlier = useEffectEvent(() => void extend('before'));
  useEffect(() => {
    const button = top.current;
    if (!button || loading || error || waiting) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) loadEarlier();
      },
      { root: ref.current, rootMargin: '160px 0px 0px' },
    );
    observer.observe(button);
    return () => observer.disconnect();
  }, [before, cut, loading, error, waiting, ref]);

  const all = history ? mergeItems(history.items, latest.items) : latest.items;
  // Keep active tasks and requests reachable even when their cards predate the opening page.
  const items = all.filter(
    (i) =>
      i.parent ||
      (i.kind === 'tool' && (i.ask?.state === 'pending' || i.job?.status === 'running')) ||
      (i.kind === 'form' && i.state === 'pending') ||
      (i.at >= cut && (after === null || i.at <= after)),
  );
  const more =
    'mx-auto flex h-ctl-sm items-center gap-1.5 rounded-md px-3 text-xs text-muted-foreground hover:bg-muted';
  return (
    <>
      <div className="relative flex min-h-0 flex-1">
        <div
          ref={ref}
          onScroll={scrolled}
          onWheel={onWheel}
          onClick={onClick}
          // The scrollbar's room is kept on both sides, so the messages line up with the box below.
          className="min-h-0 flex-1 items-start overflow-y-auto scroll-thin [scrollbar-gutter:stable_both-edges] md:flex"
        >
          <div className="min-w-0 flex-1 px-4 pt-2 pb-4 md:px-12">
            <div className="mx-auto max-w-3xl">
              {error && (
                <Alert
                  retry={
                    waiting
                      ? () => {
                          setError(false);
                          setRetry(retry + 1);
                        }
                      : undefined
                  }
                >
                  Could not load messages.
                </Alert>
              )}
              {waiting ? (
                !error && (
                  <span className="late">
                    <Ring label="Loading message" className="size-4 text-muted-foreground" />
                  </span>
                )
              ) : (
                <>
                  {(before !== null || cut > 0) && (
                    <button ref={top} disabled={loading} onClick={() => void extend('before')} className={more}>
                      Earlier messages
                    </button>
                  )}
                  <Messages chat={chat} items={items} target={target} historical={gap} />
                  {gap && (
                    <button className={more} onClick={() => void extend('after')} disabled={loading}>
                      Show newer messages
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
          {!waiting && (
            <JumpRail
              viewport={ref}
              markers={markers}
              jump={jump}
              pause={pause}
              gap={gap}
              target={target}
              first={cut || before || 0}
            />
          )}
        </div>
      </div>
      <div className="px-3 md:px-12">
        <div className="mx-auto max-w-3xl">
          <Dock chat={chat} items={latest.items} />
        </div>
      </div>
    </>
  );
}

function JumpRail({
  viewport,
  markers,
  jump,
  pause,
  gap,
  target,
  first,
}: {
  viewport: RefObject<HTMLDivElement | null>;
  markers: UserMarker[];
  jump: TimelineProps['jump'];
  pause: () => void;
  gap: boolean;
  target?: string;
  first: number;
}) {
  const [position, setPosition] = useState(first);
  const [bottom, setBottom] = useState(true);
  const [count, setCount] = useState(31);
  // The parent scroll view gets its ref after its children run their layout effects.
  useEffect(() => {
    const el = viewport.current!;
    const measure = () => {
      const end = el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
      setBottom(end);
      if (end && !gap) {
        setPosition(Infinity);
        return;
      }
      // The page can start halfway through a long answer, before any user bubble is mounted.
      const line = el.getBoundingClientRect().top + 56;
      let at = first;
      for (const bubble of el.querySelectorAll<HTMLElement>('[data-user-at]')) {
        if (bubble.getBoundingClientRect().top > line) break;
        at = Number(bubble.dataset.userAt);
      }
      setPosition(at);
    };
    const resize = new ResizeObserver(() => {
      const step = matchMedia('(pointer: coarse), (max-width: 767px)').matches ? 40 : 16;
      setCount(Math.max(0, Math.min(31, Math.floor((el.clientHeight - 48) / step))));
      measure();
    });
    resize.observe(el);
    resize.observe(el.firstElementChild!);
    measure();
    el.addEventListener('scroll', measure);
    return () => {
      resize.disconnect();
      el.removeEventListener('scroll', measure);
    };
  }, [viewport, first, gap]);

  const active = Math.max(
    0,
    markers.findLastIndex((m) => m.at <= position),
  );
  function pick(marker: UserMarker) {
    const el = viewport.current!;
    const bubble = el.querySelector(`[data-user-at="${marker.at}"]`);
    if (!bubble) return jump(marker.at + ':' + marker.id);
    bubble.scrollIntoView({ block: 'start' });
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 2) pause();
  }
  function latest() {
    if (gap) return jump();
    const el = viewport.current!;
    el.scrollTo({ top: el.scrollHeight });
    if (target) jump();
  }
  const toBottom = (!bottom || gap) && (
    <IconButton
      icon={ArrowDown}
      label="Scroll to bottom"
      onClick={latest}
      className="border border-border bg-card hover:border-strong"
    />
  );
  return (
    <>
      {/* In the scroll view, so the wheel works over it, but without a width, so the messages stay centered. */}
      <nav aria-label="Chat navigation" className="sticky top-0 -ml-10 hidden h-full w-10 shrink-0 flex-col md:flex">
        <div className="flex min-h-0 flex-1 flex-col justify-center">
          {markerWindow(markers, active, count).map((marker) => {
            const current = marker === markers[active];
            const preview = marker.text.slice(0, 120) || 'Attachment';
            return (
              <button
                key={marker.id}
                data-tip={preview}
                aria-label={`Jump to: ${preview}`}
                aria-current={current || undefined}
                className="group grid h-10 w-10 place-items-center md:h-4 pointer-coarse:h-10"
                onClick={() => pick(marker)}
              >
                <span
                  className={`h-0.5 rounded-full group-hover:bg-foreground ${current ? 'w-4 bg-foreground' : 'w-2 bg-strong'}`}
                />
              </button>
            );
          })}
        </div>
        <div className="grid h-12 place-items-center">{toBottom}</div>
      </nav>
      <PullTab markers={markers} active={active} pick={pick} />
      {toBottom && <div className="absolute right-4 bottom-3 md:hidden">{toBottom}</div>}
    </>
  );
}

const stamp = (at: number) => (dayOf(at) === dayOf(Date.now()) ? clock(at) : `${shortDate.format(at)}, ${clock(at)}`);

// Phones have no room for the rail. A slim tab in the page's right padding opens a list of your messages instead.
// Tap it or swipe left from it; picking a row jumps there and closes the list.
function PullTab({ markers, active, pick }: { markers: UserMarker[]; active: number; pick: (m: UserMarker) => void }) {
  const panel = useRef<HTMLDialogElement>(null);
  const start = useRef<number | null>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    panel.current?.showModal();
    panel.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'center' });
  }, [open]);
  if (!markers.length) return null;
  return (
    <>
      <button
        aria-label="Your messages"
        onClick={() => setOpen(true)}
        onPointerDown={(e) => (start.current = e.clientX)}
        onPointerMove={(e) => {
          if (start.current !== null && start.current - e.clientX > 16) {
            start.current = null;
            setOpen(true);
          }
        }}
        onPointerUp={() => (start.current = null)}
        className="absolute top-1/2 right-0 grid h-16 w-3 -translate-y-1/2 touch-none place-items-center md:hidden"
      >
        <span className="h-10 w-1 rounded-full bg-strong" />
      </button>
      {open && (
        <dialog
          ref={panel}
          aria-label="Your messages"
          onClose={() => setOpen(false)}
          onClick={(e) => e.target === panel.current && panel.current?.close()}
          className="fixed inset-y-0 right-0 left-auto m-0 flex h-dvh max-h-none w-[85vw] max-w-sm flex-col border-l border-border bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] text-foreground shadow-float transition-transform duration-200 ease-out backdrop:bg-black/50 motion-reduce:transition-none starting:translate-x-full md:hidden"
        >
          <div className="flex h-bar shrink-0 items-center gap-2 border-b border-border pr-2 pl-4">
            <p className="flex-1 text-sm font-medium">
              Your messages <span className="num text-xs text-muted-foreground">{markers.length}</span>
            </p>
            <IconButton icon={X} label="Close" onClick={() => panel.current?.close()} />
          </div>
          <ol className="min-h-0 flex-1 overflow-y-auto py-1">
            {markers.map((marker, i) => {
              const preview = markerPreview(marker.text);
              return (
                <li key={marker.id}>
                  <button
                    aria-current={i === active || undefined}
                    onClick={() => {
                      panel.current?.close();
                      pick(marker);
                    }}
                    className="flex w-full flex-col gap-0.5 px-4 py-2.5 text-left text-sm -outline-offset-2 hover:bg-hover aria-[current]:bg-muted"
                  >
                    <span className="line-clamp-2">{preview.text}</span>
                    <span className="text-xs text-muted-foreground">
                      {stamp(marker.at)}
                      {preview.relayed && ' · from another chat'}
                    </span>
                  </button>
                </li>
              );
            })}
          </ol>
        </dialog>
      )}
    </>
  );
}

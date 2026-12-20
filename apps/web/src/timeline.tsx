import type { Chat, ChatPage, UserMarker } from '@acobot/shared';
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
import { clock, dayOf } from './days';
import { markerPreview, markerWindow } from './scroll';
import { request, useApp } from './store';
import { Messages, useStickToBottom } from './ui';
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
  if (!page) return <div className="flex-1" />;
  const markers = before == null ? [] : older.slice();
  for (const item of page.items) {
    if (!item.parent && item.kind === 'message' && item.by === 'user') markers.push(item);
  }
  return <Window key={target} {...props} latest={page} markers={markers} />;
});

// Start with a screenful of recent rows. Keep the rest ready for scrolling up.
function cutBefore(page: ChatPage, count: number, end = Infinity) {
  const roots = page.items.filter((i) => !i.parent && i.at < end);
  return roots.length > count ? roots[roots.length - count].at : 0;
}

// Offscreen answers have estimated heights. Align again after the browser paints the newly visible rows.
function alignMessage(message: Element) {
  const align = () => message.scrollIntoView({ block: 'start' });
  align();
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(align);
  });
  return () => cancelAnimationFrame(frame);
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
  const [cut, setCut] = useState(() => (target ? 0 : cutBefore(latest, 18)));
  const { ref, onScroll, onWheel, pause } = useStickToBottom(latest, chat.id, !target);
  // A long live session can add hundreds of cards. Trim in batches only while at the
  // bottom, leaving an expanded history or a reader who scrolled up alone.
  function scrolled() {
    onScroll();
    const el = ref.current;
    if (target || history || !el || latest.items.length < 72 || el.scrollHeight - el.scrollTop - el.clientHeight > 2)
      return;
    if (items.filter((i) => !i.parent).length > 72) setCut(cutBefore(latest, 48));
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
    if (match) return alignMessage(match);
  }, [ref, target, waiting]);
  const remember = () => {
    const el = ref.current;
    if (!el) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 2) pause();
    anchor.current = el.scrollHeight - el.scrollTop;
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && anchor.current !== null) {
      el.scrollTop = el.scrollHeight - anchor.current;
      anchor.current = null;
    }
  }, [history, cut, ref]);

  async function extend(direction: 'before' | 'after') {
    if (loading) return;
    const earlier = direction === 'before';
    if (earlier && cut) {
      remember();
      setCut(cutBefore(latest, 48, cut));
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
  const more = 'mx-auto block rounded-full px-3 py-1.5 text-xs text-muted-foreground hover:bg-muted';
  return (
    <div className="relative flex min-h-0 flex-1">
      <div ref={ref} onScroll={scrolled} onWheel={onWheel} className="min-h-0 flex-1 overflow-y-auto scroll-thin">
        <div className="px-3 py-4 md:px-6">
          {error && (
            <p role="alert" className="p-2 text-sm text-bad">
              Could not load messages.{' '}
              {waiting && (
                <button
                  className="underline"
                  onClick={() => {
                    setError(false);
                    setRetry(retry + 1);
                  }}
                >
                  Retry
                </button>
              )}
            </p>
          )}
          {waiting ? (
            !error && <p className="text-sm text-muted-foreground">Loading message…</p>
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
  useLayoutEffect(() => {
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
    alignMessage(bubble);
    if (el.scrollHeight - el.scrollTop - el.clientHeight > 2) pause();
  }
  function latest() {
    if (gap) return jump();
    const el = viewport.current!;
    const destination = el.scrollHeight - el.clientHeight;
    // During the animation replies can grow or estimated heights can shrink.
    el.addEventListener(
      'scrollend',
      () => {
        if (!el.isConnected || el.scrollTop < Math.min(destination, el.scrollHeight - el.clientHeight) - 2) return;
        if (target) jump();
        else el.scrollTop = el.scrollHeight;
      },
      { once: true },
    );
    el.scrollTo({
      top: el.scrollHeight,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    });
  }
  const toBottom = (!bottom || gap) && (
    <button
      aria-label="Scroll to bottom"
      onClick={latest}
      className="grid size-10 place-items-center rounded-full border border-border bg-background hover:bg-muted"
    >
      <ArrowDown className="size-4" />
    </button>
  );
  return (
    <>
      <nav aria-label="Chat navigation" className="hidden w-10 shrink-0 flex-col items-center pb-1 md:flex">
        <div className="flex min-h-0 flex-1 flex-col justify-center">
          {markerWindow(markers, active, count).map((marker) => {
            const current = marker === markers[active];
            const preview = marker.text.slice(0, 120) || 'Attachment';
            return (
              <button
                key={marker.id}
                title={preview}
                aria-label={`Jump to: ${preview}`}
                aria-current={current || undefined}
                className="group grid h-10 w-10 place-items-center md:h-4 pointer-coarse:h-10"
                onClick={() => pick(marker)}
              >
                <span
                  className={`h-0.5 rounded-full group-hover:bg-foreground ${current ? 'w-5 bg-foreground' : 'w-2.5 bg-muted-foreground/40'}`}
                />
              </button>
            );
          })}
        </div>
        <div className="h-10">{toBottom}</div>
      </nav>
      <PullTab markers={markers} active={active} pick={pick} />
      {toBottom && <div className="absolute right-3 bottom-3 rounded-full shadow-md md:hidden">{toBottom}</div>}
    </>
  );
}

const shortDate = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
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
        <span className="h-12 w-1 rounded-full bg-muted-foreground/70" />
      </button>
      {open && (
        <dialog
          ref={panel}
          aria-label="Your messages"
          onClose={() => setOpen(false)}
          onClick={(e) => e.target === panel.current && panel.current?.close()}
          className="fixed inset-y-0 right-0 left-auto m-0 flex h-dvh max-h-none w-[85vw] max-w-sm flex-col border-l border-border bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] text-foreground shadow-xl transition-transform duration-200 backdrop:bg-black/40 starting:translate-x-full md:hidden"
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-border py-1 pr-1 pl-4">
            <p className="flex-1 text-sm font-medium">
              Your messages <span className="text-muted-foreground">{markers.length}</span>
            </p>
            <button
              aria-label="Close"
              onClick={() => panel.current?.close()}
              className="grid size-10 place-items-center rounded-full hover:bg-muted"
            >
              <X className="size-4" />
            </button>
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
                    className="flex w-full flex-col gap-0.5 px-4 py-2.5 text-left text-sm hover:bg-muted aria-[current]:bg-muted aria-[current]:font-medium"
                  >
                    <span className="line-clamp-2">{preview.text}</span>
                    <span className="text-xs font-normal text-muted-foreground">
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

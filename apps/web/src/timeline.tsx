import type { Chat, ChatPage } from '@acobot/shared';
import { memo, useEffectEvent, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { request, useApp } from './store';
import { Messages, useStickToBottom } from './ui';
import { mergeItems } from './feed';

function usePage(id: string) {
  const { feed } = useApp();
  return useSyncExternalStore(feed.subscribe, () => feed.read(id));
}

export const Timeline = memo(function Timeline({ chat, target }: { chat: Chat; target?: string }) {
  const page = usePage(chat.id);
  if (!page) return <div className="flex-1" />;
  return <Window key={target} chat={chat} latest={page} target={target} />;
});

// Start with a screenful of recent rows. Keep the rest ready for scrolling up.
function cutBefore(page: ChatPage, count: number, end = Infinity) {
  const roots = page.items.filter((i) => !i.parent && i.at < end);
  return roots.length > count ? roots[roots.length - count].at : 0;
}

// Search opens a window around a single message. Keep receiving the latest page independently,
// so Jump to latest never has to fetch the messages in between.
function Window({ chat, latest, target }: { chat: Chat; latest: ChatPage; target?: string }) {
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
    if (!match) return;
    match.scrollIntoView({ block: 'start' });
    // Offscreen markdown uses an estimated height until the first layout near the match.
    const frame = requestAnimationFrame(() => match.scrollIntoView({ block: 'start' }));
    return () => cancelAnimationFrame(frame);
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
    <div ref={ref} onScroll={scrolled} onWheel={onWheel} className="min-h-0 flex-1 overflow-y-auto scroll-thin">
      <div className="mx-auto max-w-3xl px-3 py-4 md:px-6">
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
  );
}

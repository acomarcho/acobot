import { matcher, searchWord, type Chat, type MessageHit } from '@acobot/shared';
import { ArrowUpRight, MessageSquare, Search, X } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { request, useApp, useBots } from './store';
import { endpoint, ownerOf, scoped } from './machines';

type Result = { chat: Chat; hit?: MessageHit };
export function results(chats: Chat[], bot: string, query: string, hits: MessageHit[]): Result[] {
  const visible = chats.filter((chat) => !bot || chat.botId === bot);
  const lower = query.toLowerCase();
  const titles = lower ? visible.filter((chat) => chat.title.toLowerCase().includes(lower)) : visible.slice(0, 12);
  const byId = new Map(visible.map((chat) => [chat.id, chat]));
  return [
    ...titles.map((chat) => ({ chat })),
    ...hits.flatMap((hit) => {
      const chat = byId.get(hit.chatId);
      return chat ? [{ chat, hit }] : [];
    }),
  ];
}

function mark(text: string, query: string, title = false) {
  const paint = (word: string, i: number) => (
    <mark key={i} className="rounded-sm bg-amber-400/35 font-medium text-foreground">
      {word}
    </mark>
  );
  if (title) {
    const index = text.toLowerCase().indexOf(query.toLowerCase());
    if (index < 0 || !query) return text;
    return (
      <>
        {text.slice(0, index)}
        {paint(text.slice(index, index + query.length), index)}
        {text.slice(index + query.length)}
      </>
    );
  }
  const matches = matcher(query);
  return text.split(searchWord).map((part, i) => (i % 2 && matches(part) ? paint(part, i) : part));
}
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

export function ChatSearch({
  chats,
  close,
  pick,
}: {
  chats: Chat[];
  close: () => void;
  pick: (chat: string, target?: string) => void;
}) {
  const { bots } = useBots();
  const { connected, machines } = useApp();
  const owners = ['', ...connected.filter(Boolean)].join(',');
  const names = new Map(bots.map((b) => [b.id, b.name]));
  for (const chat of chats) if (!names.has(chat.botId)) names.set(chat.botId, chat.botId);
  const modal = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const id = useId();
  const [query, setQuery] = useState('');
  const [bot, setBot] = useState('');
  const [selected, setSelected] = useState(0);
  const [found, setFound] = useState<{ url: string; hits: MessageHit[] | null }>();
  const q = query.trim();
  const url = '/api/search?' + new URLSearchParams({ q, bot });
  useLayoutEffect(() => {
    modal.current?.showModal();
  }, []);
  useEffect(() => {
    if (!q) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const hits: MessageHit[] = [];
      const ids = owners.split(',');
      let pending = ids.length,
        success = false;
      for (const owner of ids) {
        void request<MessageHit[]>(endpoint(owner, url), undefined, controller.signal)
          .then(
            (rows) => {
              success = true;
              hits.push(...rows.map((row) => ({ ...row, chatId: scoped(owner, row.chatId) })));
            },
            () => {},
          )
          .finally(() => {
            pending--;
            if (!controller.signal.aborted && (success || !pending))
              setFound({ url, hits: success ? [...hits].sort((a, b) => b.at - a.at) : null });
          });
      }
    }, 45);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [q, url, owners]);
  const hits = found?.url === url ? found.hits : undefined;
  const rows = useMemo(() => results(chats, bot, q, hits ?? []), [chats, bot, q, hits]);
  // Moving the selection should never tokenize all the snippets again.
  const labels = useMemo(
    () =>
      rows.map(({ chat, hit }) => ({
        title: mark(chat.title, q, true),
        date: date.format(hit?.at ?? chat.updatedAt),
        snippet: hit && mark(hit.snippet, q),
      })),
    [rows, q],
  );
  const active = Math.min(selected, rows.length - 1);
  function open({ chat, hit }: Result) {
    modal.current?.close();
    pick(chat.id, hit ? hit.at + ':' + hit.id : undefined);
  }
  const status = !q
    ? 'Recent chats'
    : hits === undefined
      ? 'Searching messages…'
      : hits === null
        ? 'Could not search messages. Try again.'
        : rows.length
          ? rows.length + ' matches'
          : 'No matching chats or messages.';
  return (
    <dialog
      ref={modal}
      onClose={close}
      aria-label="Search chats and messages"
      onClick={(e) => {
        if (e.target === e.currentTarget) modal.current?.close();
      }}
      className="fixed top-[max(2dvh,env(safe-area-inset-top))] mx-auto flex max-h-[88dvh] w-[calc(100%-1rem)] max-w-xl flex-col overflow-hidden rounded-2xl border border-border bg-background text-foreground shadow-xl backdrop:bg-black/40 md:top-[12dvh] md:max-h-[72dvh]"
    >
      <div className="flex shrink-0 items-center gap-3 px-4 py-2">
        <Search className="size-5 shrink-0 text-muted-foreground" />
        <input
          role="combobox"
          aria-label="Search chats and messages"
          aria-controls={id}
          aria-activedescendant={active >= 0 ? id + '-' + active : undefined}
          aria-expanded={!!rows.length}
          aria-autocomplete="list"
          autoComplete="off"
          maxLength={200}
          placeholder="Search chats and messages"
          value={query}
          className="min-w-0 flex-1 bg-transparent text-base outline-none placeholder:text-muted-foreground"
          onChange={(e) => {
            setQuery(e.target.value);
            setSelected(0);
          }}
          onKeyDown={(e) => {
            if (!rows.length || e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              open(rows[active]);
              return;
            }
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
            e.preventDefault();
            const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
            setSelected(next);
            list.current?.children[next]?.scrollIntoView({ block: 'nearest' });
          }}
        />
        <button
          aria-label="Close search"
          onClick={() => modal.current?.close()}
          className="grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground hover:bg-muted"
        >
          <X className="size-5" />
        </button>
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-y border-border bg-sidebar px-4 py-2 text-xs text-muted-foreground">
        <div role="status">{status}</div>
        <select
          aria-label="Filter by bot"
          className="max-w-1/2 rounded-lg border border-border bg-background px-2 py-1.5 text-foreground"
          value={bot}
          onChange={(e) => {
            setBot(e.target.value);
            setSelected(0);
          }}
        >
          <option value="">All bots</option>
          {[...names].map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </div>
      <div
        ref={list}
        id={id}
        key={url}
        role="listbox"
        aria-label="Search results"
        className="min-h-0 overflow-y-auto overscroll-contain p-1.5 scroll-thin"
      >
        {rows.map(({ chat, hit }, i) => (
          <button
            role="option"
            key={JSON.stringify([chat.id, hit?.id])}
            id={id + '-' + i}
            tabIndex={-1}
            aria-selected={i === active}
            onMouseMove={() => setSelected(i)}
            onClick={() => open(rows[i])}
            className="flex w-full items-start gap-3 rounded-xl px-3 py-3 text-left text-sm aria-selected:bg-muted"
          >
            {hit ? (
              <ArrowUpRight className="mt-0.5 size-4 shrink-0 text-accent" />
            ) : (
              <MessageSquare className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            )}
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-2">
                <span className="flex-1 truncate font-medium">
                  {machines.length > 0 && `${machines.find((m) => m.id === ownerOf(chat.id))?.host ?? 'Local'} · `}
                  {labels[i].title}
                </span>
                <span className="text-xs text-muted-foreground">{labels[i].date}</span>
              </span>
              {hit && (
                <span className="mt-1 block wrap-anywhere text-foreground/80">
                  <span className="mr-1 font-medium text-muted-foreground">{hit.by === 'user' ? 'You' : 'Bot'} ·</span>
                  {labels[i].snippet}
                </span>
              )}
            </span>
          </button>
        ))}
      </div>
      <div className="hidden shrink-0 border-t border-border px-4 py-3 text-xs text-muted-foreground md:block">
        ↑ ↓ Select &nbsp; ↵ Open &nbsp; Esc Close
      </div>
    </dialog>
  );
}

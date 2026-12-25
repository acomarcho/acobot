import { matcher, searchWord, type Chat, type MessageHit } from '@acobot/shared';
import { MessageSquare, Search, Text, X, type LucideIcon } from 'lucide-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { IconButton, Kbd, Picker, pill, Ring } from './kit';
import { when } from './days';
import { request, useApp, useBots } from './store';
import { endpoint, ownerOf, scoped } from './machines';

type Result = { chat: Chat; hit?: MessageHit };
type Action = { name: string; icon: LucideIcon; run: () => void };
export function results(chats: Chat[], bot: string, query: string, hits: MessageHit[]): Result[] {
  const visible = chats.filter((chat) => !bot || chat.botId === bot);
  const lower = query.toLowerCase();
  const titles = lower ? visible.filter((chat) => chat.title.toLowerCase().includes(lower)) : visible.slice(0, 8);
  const byId = new Map(visible.map((chat) => [chat.id, chat]));
  return [
    ...titles.map((chat) => ({ chat })),
    ...hits.flatMap((hit) => {
      const chat = byId.get(hit.chatId);
      return chat ? [{ chat, hit }] : [];
    }),
  ];
}

// A link or a page reads as its name in a snippet, not as its address.
const link = /!?\[([^\]]*)\]\([^)\s]*\)?/g;

function mark(text: string, query: string, title = false) {
  const paint = (word: string, i: number) => (
    <mark key={i} className="rounded-sm bg-accent/30 text-foreground">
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

export function ChatSearch({
  chats,
  close,
  pick,
  actions,
}: {
  chats: Chat[];
  close: () => void;
  pick: (chat: string, target?: string) => void;
  actions: Action[];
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
  const [found, setFound] = useState<{
    url: string;
    owners: string;
    hits: MessageHit[];
    pending: number;
    missed: number;
  }>();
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
        missed = 0;
      for (const owner of ids) {
        void request<MessageHit[]>(endpoint(owner, url), undefined, controller.signal)
          .then(
            (rows) => {
              hits.push(...rows.map((row) => ({ ...row, chatId: scoped(owner, row.chatId) })));
            },
            () => missed++,
          )
          .finally(() => {
            pending--;
            if (!controller.signal.aborted)
              setFound({ url, owners, hits: [...hits].sort((a, b) => b.at - a.at), pending, missed });
          });
      }
    }, 45);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [q, url, owners]);
  const answer = found?.url === url ? found : undefined;
  const hits = answer?.hits;
  const rows = useMemo(() => results(chats, bot, q, hits ?? []), [chats, bot, q, hits]);
  // Moving the selection should never tokenize all the snippets again.
  const labels = useMemo(
    () =>
      rows.map(({ chat, hit }) => ({
        title: mark(chat.title, q, true),
        date: when(hit?.at ?? chat.updatedAt),
        snippet: hit && mark(hit.snippet.replace(link, '$1'), q),
      })),
    [rows, q],
  );
  // Places to go and things to do, under the chats until the words say which one is meant.
  const lower = q.toLowerCase();
  const doable = actions.filter((x) => x.name.toLowerCase().includes(lower));
  const total = rows.length + doable.length;
  const active = Math.min(selected, total - 1);
  const run = (i: number) => {
    if (i < rows.length) return open(rows[i]);
    modal.current?.close();
    doable[i - rows.length].run();
  };
  function open({ chat, hit }: Result) {
    modal.current?.close();
    pick(chat.id, hit ? hit.at + ':' + hit.id : undefined);
  }
  // A machine that answers first, or was the only one until now, can have nothing while another one still looks.
  const searching = !!q && (answer?.owners !== owners || answer.pending > 0);
  const missed = answer?.missed;
  const status =
    !q || searching
      ? ''
      : missed === owners.split(',').length
        ? 'Could not search messages. Try again.'
        : missed
          ? 'Could not search every machine. Some messages may be missing.'
          : total
            ? ''
            : 'No matching chats or messages.';
  const option = (i: number) => ({
    role: 'option',
    id: id + '-' + i,
    tabIndex: -1,
    'aria-selected': i === active,
    onMouseMove: () => i !== selected && setSelected(i),
    onClick: () => run(i),
    className: 'flex w-full gap-3 rounded-md px-2.5 py-2 text-left text-sm aria-selected:bg-muted max-md:py-2.5',
  });
  const heading = 'px-2.5 pt-2 pb-1 text-2xs text-muted-foreground';
  return (
    <dialog
      ref={modal}
      onClose={close}
      aria-label="Search chats and messages"
      onClick={(e) => {
        if (e.target === e.currentTarget) modal.current?.close();
      }}
      className="fixed top-0 mx-auto flex h-dvh max-h-none w-full max-w-none flex-col overflow-hidden bg-card pt-[env(safe-area-inset-top)] text-base text-foreground backdrop:bg-black/60 md:top-[12dvh] md:h-auto md:max-h-[68dvh] md:max-w-xl md:rounded-lg md:border md:border-border md:shadow-float"
    >
      <div className="flex h-bar shrink-0 items-center gap-3 border-b border-border pr-2 pl-4">
        {searching ? (
          <Ring label="Searching messages" className="size-4 text-muted-foreground" />
        ) : (
          <Search className="size-4 shrink-0 text-muted-foreground" />
        )}
        <input
          role="combobox"
          aria-label="Search chats and messages"
          aria-controls={id}
          aria-activedescendant={active >= 0 ? id + '-' + active : undefined}
          aria-expanded={!!total}
          aria-autocomplete="list"
          autoComplete="off"
          maxLength={200}
          placeholder="Search chats and messages"
          value={query}
          className="min-w-0 flex-1 bg-transparent placeholder:text-muted-foreground"
          onChange={(e) => {
            setQuery(e.target.value);
            setSelected(0);
          }}
          onKeyDown={(e) => {
            if (!total || e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              run(active);
              return;
            }
            if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
            e.preventDefault();
            const next = (active + (e.key === 'ArrowDown' ? 1 : -1) + total) % total;
            setSelected(next);
            list.current?.querySelectorAll('[role=option]')[next]?.scrollIntoView({ block: 'nearest' });
          }}
        />
        {names.size > 1 && (
          <Picker
            label="Filter by bot"
            options={[{ id: '', name: 'All bots' }, ...[...names].map(([id, name]) => ({ id, name }))]}
            value={bot}
            onChange={(next) => {
              setBot(next);
              setSelected(0);
            }}
            className={`${pill} max-w-32`}
            end
          />
        )}
        <IconButton
          icon={X}
          label="Close search"
          data-tip={undefined}
          onClick={() => modal.current?.close()}
          className="md:hidden"
        />
      </div>
      <p role="status" className={status ? 'px-4 py-6 text-center text-sm text-muted-foreground' : 'sr-only'}>
        {status || (q && !searching ? rows.length + ' matches' : '')}
      </p>
      <div
        ref={list}
        id={id}
        key={url}
        role="listbox"
        aria-label="Search results"
        className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
      >
        {!q && rows.length > 0 && <p className={heading}>Recent</p>}
        {rows.map(({ chat, hit }, i) => {
          const machine = ownerOf(chat.id);
          const Icon = hit ? Text : MessageSquare;
          return (
            <button key={JSON.stringify([chat.id, hit?.id])} {...option(i)}>
              <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2">
                  <span className="flex-1 truncate">
                    {machine && `${machines.find((m) => m.id === machine)?.host} · `}
                    {labels[i].title}
                  </span>
                  <span className="text-2xs text-muted-foreground">{labels[i].date}</span>
                </span>
                {hit && (
                  <span className="mt-0.5 block text-xs wrap-anywhere text-muted-foreground">
                    {hit.by === 'user' ? 'You: ' : ''}
                    {labels[i].snippet}
                  </span>
                )}
              </span>
            </button>
          );
        })}
        {doable.length > 0 && <p className={heading}>Actions</p>}
        {doable.map(({ name, icon: Icon }, i) => (
          <button key={name} {...option(rows.length + i)}>
            <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
            {name}
          </button>
        ))}
      </div>
      <div className="hidden h-9 shrink-0 items-center gap-4 border-t border-border px-4 text-2xs text-muted-foreground md:flex">
        <span className="space-x-1">
          <Kbd>↑</Kbd> <Kbd>↓</Kbd> <span>Select</span>
        </span>
        <span className="space-x-1">
          <Kbd>↵</Kbd> <span>Open</span>
        </span>
        <span className="space-x-1">
          <Kbd>Esc</Kbd> <span>Close</span>
        </span>
      </div>
    </dialog>
  );
}

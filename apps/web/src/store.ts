import {
  AUTOMATIONS_PATH,
  WS_PATH,
  type Access,
  type Engine,
  type Automation,
  type Bot,
  type Chat,
  type ChatGroup,
  type ClientEvent,
  type Decision,
  type Models,
  type Machine,
  type NewAutomation,
  type NewBot,
  type NewChat,
  type NewMessage,
  type Providers,
  type ServerEvent,
  type Settings,
} from '@acobot/shared';
import { createFeed } from './feed';
import { chatPath, endpoint, forOwner, ownedChat, ownerOf, qualify, scoped, useOwner } from './machines';
import { watchTouch } from './presence';
import { keepFiles, loadSaved, save } from './saved';
import { keepSocket } from './socket';
import {
  useSyncExternalStore,
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useReducer,
  useMemo,
  useState,
} from 'react';

export type SidebarGroup = ChatGroup & { members: Chat[]; updatedAt: number; pinnedAt: number | null };
export function chatSections(chats: Chat[], groups: ChatGroup[] = []) {
  const rows: (Chat | SidebarGroup)[] = [];
  const members = new Map(groups.map((g) => [g.id, [] as Chat[]]));
  for (const chat of chats) {
    const group = chat.groupId && members.get(chat.groupId);
    if (group) group.push(chat);
    else rows.push(chat);
  }
  for (const group of groups) {
    const children = members.get(group.id)!;
    // Chats arrive in activity order. Take the time before moving pinned members to the front.
    const updatedAt = children[0]?.updatedAt ?? group.createdAt;
    children.sort((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));
    rows.push({ ...group, members: children, updatedAt, pinnedAt: children[0]?.pinnedAt ?? null });
  }
  const pinned = rows.filter((x) => x.pinnedAt !== null).sort((a, b) => b.pinnedAt! - a.pinnedAt!);
  const recent = rows.filter((x) => x.pinnedAt === null).sort((a, b) => b.updatedAt - a.updatedAt);
  return { pinned, recent };
}

type State = {
  // False until there are chats to show, from the server or from the last visit.
  ready: boolean;
  online: boolean;
  connected: string[];
  chats: Chat[];
  groups: ChatGroup[];
  wakes: Record<string, number>;
  // Newest first.
  automations: Automation[];
  // How many minutes the server's clock is ahead of UTC. Automations run on that clock.
  utcOffset: number;
};

type Action = (Exclude<ServerEvent, { chatId: string }> | { type: 'offline' } | { type: 'created'; chat: Chat }) & {
  owner?: string;
};

const START: State = {
  ready: false,
  online: false,
  connected: [],
  chats: [],
  groups: [],
  wakes: {},
  automations: [],
  utcOffset: 0,
};

const upsert = <T extends { id: string }>(list: T[], next: T) =>
  list.some((x) => x.id === next.id) ? list.map((x) => (x.id === next.id ? next : x)) : [next, ...list];

function reduce(state: State, action: Action): State {
  const owner = action.owner ?? '';
  const others = () => state.chats.filter((c) => ownerOf(c.id) !== owner);
  const groups = (next: ChatGroup[] = []) => [
    ...state.groups.filter((g) => ownerOf(g.id) !== owner),
    ...next.map((g) => ({ ...g, id: scoped(owner, g.id) })),
  ];
  const wakes = (next: Record<string, number>) => ({
    ...Object.fromEntries(Object.entries(state.wakes).filter(([id]) => ownerOf(id) !== owner)),
    ...Object.fromEntries(Object.entries(next).map(([id, value]) => [scoped(owner, id), value])),
  });
  switch (action.type) {
    case 'hello':
      return {
        ...state,
        ready: !owner || state.ready,
        online: !owner || state.online,
        connected: [...new Set([...state.connected, owner])],
        chats: [...others(), ...action.chats.map((c) => ownedChat(owner, c))].sort((a, b) => b.updatedAt - a.updatedAt),
        groups: groups(action.groups),
        wakes: wakes(action.wakes),
        automations: owner ? state.automations : action.automations,
        utcOffset: owner ? state.utcOffset : action.utcOffset,
      };
    case 'groups':
      return { ...state, groups: groups(action.groups) };
    case 'wakes':
      return { ...state, wakes: wakes(action.wakes) };
    case 'offline':
      return {
        ...state,
        online: owner ? state.online : false,
        connected: state.connected.filter((x) => x !== owner),
        chats: owner ? others() : state.chats,
        groups: owner ? groups() : state.groups,
        wakes: wakes({}),
      };
    case 'created':
    case 'chat': {
      if (ownerOf(action.chat.id) && !state.connected.includes(ownerOf(action.chat.id))) return state;
      // Only the ordered socket can update an existing row: moves don't bump activity time.
      const known = state.chats.find((c) => c.id === action.chat.id);
      if (known && (action.type === 'created' || known.updatedAt > action.chat.updatedAt)) return state;
      const chats = upsert(state.chats, action.chat).sort((a, b) => b.updatedAt - a.updatedAt);
      return { ...state, chats };
    }
    case 'automation':
      return { ...state, automations: upsert(state.automations, action.automation) };
    case 'automation-gone':
      return { ...state, automations: state.automations.filter((a) => a.id !== action.id) };
    case 'deleted':
      return { ...state, chats: state.chats.filter((c) => c.id !== action.id) };
  }
}

export async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(chatPath(path), { ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

// The socket carries live changes. Older pages and card details load on demand.
export function useAppState() {
  const [saved] = useState(loadSaved);
  const [state, dispatch] = useReducer(reduce, START, (start) =>
    saved ? { ...reduce(start, saved.hello), online: false, connected: [] } : start,
  );
  const [feed] = useState(() => createFeed(saved?.page));
  // Remembered, so the list from the server seldom changes anything and the connections made at once can stay.
  const [machines, setMachines] = useState<Machine[]>(saved?.machines ?? []);
  const leave = useEffectEvent(() => {
    if (!document.hidden || !state.ready) return;
    // Chats of a paired machine come and go with it.
    const mine = <T extends { id: string }>(rows: T[]) => rows.filter((x) => !ownerOf(x.id));
    const { automations, utcOffset } = state;
    const page = feed.onScreen();
    save({
      hello: { type: 'hello', chats: mine(state.chats), groups: mine(state.groups), wakes: {}, automations, utcOffset },
      page: page && !ownerOf(page.chatId) ? page : undefined,
      machines,
    });
  });
  useEffect(() => {
    const hidden = () => leave();
    document.addEventListener('visibilitychange', hidden);
    return () => document.removeEventListener('visibilitychange', hidden);
  }, []);
  const machineIds = machines.map((m) => m.id).join(',');
  useEffect(() => {
    let stopped = false;
    const load = () =>
      request<Machine[]>('/api/machines', undefined, AbortSignal.timeout(8000)).then(
        (rows) => {
          if (!stopped) setMachines((prev) => (JSON.stringify(prev) === JSON.stringify(rows) ? prev : rows));
        },
        () => {},
      );
    void load();
    const timer = setInterval(load, 10000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, []);
  useEffect(() => {
    const sockets = new Map<string, WebSocket>();
    const touch = watchTouch((ago) => {
      const event: ClientEvent = { type: 'touch', ago, chatId: null, preview: true };
      for (const ws of sockets.values()) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
    });
    const send = (event: ClientEvent) => {
      // A touch is about the chat that is open, so it goes to the one being left and then to the one being opened.
      if (!event.preview) touch.flush();
      for (const [owner, ws] of sockets) {
        const outgoing = forOwner(owner, event);
        if (outgoing && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(outgoing));
      }
      if (!event.preview) touch.flush(true);
    };
    const watch = (owner: string) => {
      const stop = keepSocket(
        location.origin.replace(/^http/, 'ws') + endpoint(owner, WS_PATH) + '?groups=1&artifacts=1&ping=1',
        (data, ws) => {
          const event = qualify(owner, JSON.parse(data));
          if (owner && (event.type === 'automation' || event.type === 'automation-gone')) return;
          if (event.type === 'hello') {
            sockets.set(owner, ws);
            feed.connect(send, owner);
            retryLists();
            if (!owner) keepFiles();
          }
          feed.receive(event, data.length);
          if (!('chatId' in event)) dispatch({ ...event, owner });
        },
        () => {
          sockets.delete(owner);
          dispatch({ type: 'offline', owner });
        },
      );
      return () => {
        stop();
        if (owner) dispatch({ type: 'offline', owner });
      };
    };
    const stops = ['', ...machineIds.split(',').filter(Boolean)].map(watch);
    return () => {
      touch.stop();
      feed.reset();
      for (const stop of stops) stop();
    };
  }, [feed, machineIds]);

  const createChat = async (body: NewChat, owner: string) => {
    const chat = ownedChat(owner, await request<Chat>(endpoint(owner, '/api/chats'), body));
    dispatch({ type: 'created', chat });
    return chat;
  };
  // Catalog lookups can finish out of order. Keep each chat's edits and the
  // message that uses them in click order, even if its composer is reopened.
  const [pending] = useState(() => new Map<string, Promise<unknown>>());
  function write<T>(chatId: string, action: string, body: unknown) {
    const previous = pending.get(chatId) ?? Promise.resolve();
    const result = previous
      .then(() => request<T>(`/api/chats/${chatId}/${action}`, body))
      .finally(() => {
        if (pending.get(chatId) === result) pending.delete(chatId);
      });
    pending.set(chatId, result);
    return result;
  }
  const sendMessage = (chatId: string, body: NewMessage) => write<{ fork?: string }>(chatId, 'messages', body);
  const setSpeed = (chatId: string, speed: string) => write(chatId, 'reasoning', { speed });
  const setAccess = (chatId: string, access: Access) => write(chatId, 'access', { access });
  const setModel = (chatId: string, model: string) => write(chatId, 'model', { model });
  const setReasoning = (chatId: string, reasoning: string) => write(chatId, 'reasoning', { reasoning });
  const deleteChat = async (chatId: string) => {
    await request(`/api/chats/${chatId}/delete`, {});
    dispatch({ type: 'deleted', id: chatId });
  };
  const answer = (chatId: string, requestId: string, decision: Decision) =>
    request(`/api/chats/${chatId}/asks/${requestId}`, { decision });
  const answerForm = (chatId: string, formId: string, answer: Record<string, string | string[]>) =>
    request(`/api/chats/${chatId}/forms/${formId}`, { answer });
  const stop = (chatId: string) => request(`/api/chats/${chatId}/stop`, {});
  // Adds an automation, or changes the one with `id`.
  const saveAutomation = async (body: NewAutomation, id?: string) => {
    const automation = await request<Automation>(id ? `${AUTOMATIONS_PATH}/${id}` : AUTOMATIONS_PATH, body);
    dispatch({ type: 'automation', automation });
  };
  const deleteAutomation = async (id: string) => {
    await request(`${AUTOMATIONS_PATH}/${id}/delete`, {});
    dispatch({ type: 'automation-gone', id });
  };
  // Starts a run now, and gives back its chat.
  const runAutomation = async (id: string) => {
    const chat = await request<Chat>(`${AUTOMATIONS_PATH}/${id}/run`, {});
    dispatch({ type: 'created', chat });
    return chat;
  };

  return {
    ...state,
    machines,
    setMachines,
    feed,
    createChat,
    sendMessage,
    setAccess,
    setModel,
    setReasoning,
    setSpeed,
    deleteChat,
    answer,
    answerForm,
    stop,
    saveAutomation,
    deleteAutomation,
    runAutomation,
  };
}

export type App = ReturnType<typeof useAppState>;
export const Ctx = createContext<App>(null!);
export const useApp = () => useContext(Ctx);

// The context bar, message box and settings all use the same catalog. Share in-flight requests,
// update immediately on edits and recheck on the next mount after a short lifetime.
// Lists on screen that never came, for example because their request was lost with the connection.
const missing = new Set<() => void>();
export const retryLists = () => missing.forEach((retry) => retry());
// `failed` is what to show for a list that never came. It is still asked for again.
export function catalog<T>(initial: T, load: () => Promise<T>, failed?: (error: string) => T) {
  let value = initial,
    expires = 0;
  let loading: Promise<void> | undefined;
  let asked = 0;
  const listeners = new Set<() => void>();
  function show(next: T) {
    loading = undefined;
    value = next;
    for (const fn of listeners) fn();
  }
  function set(next: T) {
    expires = Date.now() + 30000;
    show(next);
  }
  function refresh(force = false) {
    if (!force && (loading || expires > Date.now())) return loading;
    asked = Date.now();
    const pending = load().then(
      (next) => {
        if (loading === pending) set(next);
      },
      (err: Error) => {
        if (loading !== pending) return;
        loading = undefined;
        if (failed && !expires) show(failed(err.message));
      },
    );
    return (loading = pending);
  }
  const retry = () => {
    if (!expires && !(loading && Date.now() - asked < 3000)) void refresh(true);
  };
  return {
    set,
    refresh,
    get: () => value,
    subscribe(fn: () => void) {
      listeners.add(fn);
      missing.add(retry);
      return () => {
        listeners.delete(fn);
        if (!listeners.size) missing.delete(retry);
      };
    },
  };
}
const makeCatalogs = (owner: string) => ({
  opencode: catalog<Models | null>(null, () => request(endpoint(owner, '/api/models'))),
  claude: catalog<Models | null>(null, () => request(endpoint(owner, '/api/models?engine=claude'))),
  codex: catalog<Models | null>(null, () => request(endpoint(owner, '/api/models?engine=codex'))),
  bots: catalog<Bot[]>([], () => request(endpoint(owner, '/api/bots'))),
});
const byMachine = new Map<string, ReturnType<typeof makeCatalogs>>();
function useCatalogs() {
  const owner = useOwner();
  if (!byMachine.has(owner)) byMachine.set(owner, makeCatalogs(owner));
  return byMachine.get(owner)!;
}
function useCatalog<T>(list: ReturnType<typeof catalog<T>>) {
  const value = useSyncExternalStore(list.subscribe, list.get, list.get);
  useEffect(() => {
    void list.refresh();
  }, [list]);
  return value;
}
// Resolve a fresh default for each new draft. Explicit choices share the usual model cache.
export function useChatModels(picked?: Engine) {
  const owner = useOwner();
  const catalogs = useCatalogs();
  const automatic = useMemo(
    () =>
      catalog<(Models & { engine?: Engine }) | null>(
        null,
        async () => {
          const result = await request<Models & { engine: Engine }>(endpoint(owner, '/api/models?engine=default'));
          if (result.engine) catalogs[result.engine].set(result);
          return result;
        },
        (error) => ({ error, default: '', defaultAccess: 'ask', models: [] }),
      ),
    [owner, catalogs],
  );
  const list = picked ? catalogs[picked] : automatic;
  const models = useCatalog<(Models & { engine?: Engine }) | null>(list);
  return { engine: picked ?? models?.engine, models, reload: () => void list.refresh(true) };
}

export function useModels(engine: Engine = 'opencode') {
  const catalogs = useCatalogs();
  const modelsList = catalogs[engine];
  const models = useCatalog(modelsList);
  const setDefault = async (settings: Partial<Settings>) => {
    const saved = await request<Models>('/api/settings', { ...settings, engine });
    modelsList.set(saved);
    if (settings.defaultAccess) {
      for (const other of [catalogs.opencode, catalogs.claude, catalogs.codex]) {
        const previous = other.get();
        if (previous && other !== modelsList) other.set({ ...previous, defaultAccess: saved.defaultAccess });
      }
    }
  };
  return { models, setDefault, reload: () => void modelsList.refresh(true) };
}

// The providers in use and the catalog, fetched when settings open. Neither they nor an `error` while loading. `onChange`
// runs after each change, since the models to pick from change with them.
export function useProviders(onChange: () => void) {
  const [list] = useState(() =>
    catalog<{ providers?: Providers; error?: string }>(
      {},
      async () => ({ providers: await request<Providers>('/api/providers') }),
      (error) => ({ error }),
    ),
  );
  const { providers, error } = useCatalog(list);
  const change = async (path: string, body: unknown) => {
    list.set({ providers: await request<Providers>(path, body) });
    onChange();
  };
  return {
    providers,
    error,
    reload: () => void list.refresh(true),
    connect: (id: string, key: string) => change(`/api/providers/${id}`, { key }),
    hide: (id: string, hidden: boolean) => change(`/api/providers/${id}`, { hidden }),
    remove: (id: string) => change(`/api/providers/${id}/delete`, {}),
  };
}

export function useBots() {
  const botsList = useCatalogs().bots;
  const bots = useCatalog(botsList);
  const save = async (bot: NewBot, id?: string) => {
    const saved = await request<Bot>(id ? `/api/bots/${id}` : '/api/bots', bot);
    const list = botsList.get();
    botsList.set(id ? list.map((b) => (b.id === id ? saved : b)) : [...list, saved]);
  };
  return { bots, save };
}

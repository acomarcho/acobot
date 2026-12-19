import {
  AUTOMATIONS_PATH,
  WS_PATH,
  type Access,
  type Engine,
  type Automation,
  type Bot,
  type Chat,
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
import { useSyncExternalStore, createContext, useContext, useEffect, useReducer, useState } from 'react';

// The chat list is already in activity order. Only the pinned section uses pin time.
export function chatSections(chats: Chat[]) {
  const pinned = chats.filter((chat) => chat.pinnedAt !== null).sort((a, b) => b.pinnedAt! - a.pinnedAt!);
  return { pinned, recent: pinned.length ? chats.filter((chat) => chat.pinnedAt === null) : chats };
}

type State = {
  // False until the server has sent the chats.
  ready: boolean;
  online: boolean;
  connected: string[];
  chats: Chat[];
  wakes: Record<string, number>;
  // Newest first.
  automations: Automation[];
  // How many minutes the server's clock is ahead of UTC. Automations run on that clock.
  utcOffset: number;
};

type Action = (Exclude<ServerEvent, { chatId: string }> | { type: 'offline' }) & { owner?: string };

const START: State = {
  ready: false,
  online: false,
  connected: [],
  chats: [],
  wakes: {},
  automations: [],
  utcOffset: 0,
};

const upsert = <T extends { id: string }>(list: T[], next: T) =>
  list.some((x) => x.id === next.id) ? list.map((x) => (x.id === next.id ? next : x)) : [next, ...list];

function reduce(state: State, action: Action): State {
  const owner = action.owner ?? '';
  const others = () => state.chats.filter((c) => ownerOf(c.id) !== owner);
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
        wakes: wakes(action.wakes),
        automations: owner ? state.automations : action.automations,
        utcOffset: owner ? state.utcOffset : action.utcOffset,
      };
    case 'wakes':
      return { ...state, wakes: wakes(action.wakes) };
    case 'offline':
      return {
        ...state,
        online: owner ? state.online : false,
        connected: state.connected.filter((x) => x !== owner),
        chats: owner ? others() : state.chats,
        wakes: wakes({}),
      };
    case 'chat': {
      if (ownerOf(action.chat.id) && !state.connected.includes(ownerOf(action.chat.id))) return state;
      // The same row can arrive twice (as the answer to a request and over the socket). The newest wins.
      const known = state.chats.find((c) => c.id === action.chat.id);
      if (known && known.updatedAt > action.chat.updatedAt) return state;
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
  const [state, dispatch] = useReducer(reduce, START);
  const [feed] = useState(createFeed);
  const [machines, setMachines] = useState<Machine[]>([]);
  const machineIds = machines.map((m) => m.id).join(',');
  useEffect(() => {
    let stopped = false;
    const load = () =>
      request<Machine[]>('/api/machines').then(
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
    const send = (event: import('@acobot/shared').ClientEvent) => {
      for (const [owner, ws] of sockets) {
        const outgoing = forOwner(owner, event);
        if (outgoing && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(outgoing));
      }
    };
    const watch = (owner: string) => {
      let socket: WebSocket;
      let retry: ReturnType<typeof setTimeout>;
      let stopped = false;
      let delay = 1000;
      const connect = () => {
        const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + endpoint(owner, WS_PATH));
        socket = ws;
        ws.onmessage = (message) => {
          if (stopped) return;
          const event = qualify(owner, JSON.parse(message.data));
          if (owner && (event.type === 'automation' || event.type === 'automation-gone')) return;
          if (event.type === 'hello') {
            delay = 1000;
            sockets.set(owner, ws);
            feed.connect(send);
          }
          feed.receive(event, message.data.length);
          if (!('chatId' in event)) dispatch({ ...event, owner });
        };
        ws.onclose = () => {
          if (stopped) return;
          sockets.delete(owner);
          dispatch({ type: 'offline', owner });
          retry = setTimeout(connect, delay);
          delay = Math.min(delay * 2, 10000);
        };
      };
      connect();
      return () => {
        stopped = true;
        if (owner) dispatch({ type: 'offline', owner });
        clearTimeout(retry);
        socket.close();
      };
    };
    const stops = ['', ...machineIds.split(',').filter(Boolean)].map(watch);
    return () => {
      feed.reset();
      for (const stop of stops) stop();
    };
  }, [feed, machineIds]);

  const createChat = async (body: NewChat, owner = '') => {
    const chat = ownedChat(owner, await request<Chat>(endpoint(owner, '/api/chats'), body));
    dispatch({ type: 'chat', chat });
    return chat;
  };
  const sendMessage = (chatId: string, body: NewMessage) => request(`/api/chats/${chatId}/messages`, body);
  const setAccess = async (chatId: string, access: Access) => {
    const chat = ownedChat(ownerOf(chatId), await request<Chat>(`/api/chats/${chatId}/access`, { access }));
    dispatch({ type: 'chat', chat });
  };
  const setModel = async (chatId: string, model: string) => {
    const chat = ownedChat(ownerOf(chatId), await request<Chat>(`/api/chats/${chatId}/model`, { model }));
    dispatch({ type: 'chat', chat });
  };
  const setReasoning = async (chatId: string, reasoning: string) => {
    const chat = ownedChat(ownerOf(chatId), await request<Chat>(`/api/chats/${chatId}/reasoning`, { reasoning }));
    dispatch({ type: 'chat', chat });
  };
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
    return automation;
  };
  const deleteAutomation = async (id: string) => {
    await request(`${AUTOMATIONS_PATH}/${id}/delete`, {});
    dispatch({ type: 'automation-gone', id });
  };
  // Starts a run now, and gives back its chat.
  const runAutomation = async (id: string) => {
    const chat = await request<Chat>(`${AUTOMATIONS_PATH}/${id}/run`, {});
    dispatch({ type: 'chat', chat });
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
export function catalog<T>(initial: T, load: () => Promise<T>) {
  let value = initial,
    expires = 0;
  let loading: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  function set(next: T) {
    loading = undefined;
    value = next;
    expires = Date.now() + 30000;
    for (const fn of listeners) fn();
  }
  function refresh(force = false) {
    if (!force && (loading || expires > Date.now())) return loading;
    const pending = load().then(
      (next) => {
        if (loading === pending) set(next);
      },
      () => {
        if (loading === pending) loading = undefined;
      },
    );
    return (loading = pending);
  }
  return {
    set,
    refresh,
    get: () => value,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
}
const makeCatalogs = (owner: string) => ({
  opencode: catalog<Models | null>(null, () => request(endpoint(owner, '/api/models'))),
  claude: catalog<Models | null>(null, () => request(endpoint(owner, '/api/models?engine=claude'))),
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
export function useModels(engine: Engine = 'opencode') {
  const catalogs = useCatalogs();
  const modelsList = catalogs[engine];
  const models = useCatalog(modelsList);
  const setDefault = async (settings: Partial<Settings>) => {
    const saved = await request<Models>('/api/settings', { ...settings, engine });
    modelsList.set(saved);
    if (settings.defaultAccess) {
      const other = catalogs[engine === 'claude' ? 'opencode' : 'claude'];
      const previous = other.get();
      if (previous) other.set({ ...previous, defaultAccess: saved.defaultAccess });
    }
  };
  return { models, setDefault, reload: () => void modelsList.refresh(true) };
}

// The providers in use and the catalog, fetched when settings open. Null while loading. `onChange` runs after each
// change, since the models to pick from change with them.
export function useProviders(onChange: () => void) {
  const [providers, setProviders] = useState<Providers | null>(null);
  useEffect(() => {
    request<Providers>('/api/providers').then(setProviders, () => {});
  }, []);
  const change = async (path: string, body: unknown) => {
    setProviders(await request<Providers>(path, body));
    onChange();
  };
  return {
    providers,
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
    return saved;
  };
  return { bots, save };
}

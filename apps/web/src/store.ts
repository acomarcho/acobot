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
  type NewAutomation,
  type NewBot,
  type NewChat,
  type NewMessage,
  type Providers,
  type ServerEvent,
  type Settings,
} from '@acobot/shared';
import { createFeed } from './feed';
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
  chats: Chat[];
  // Newest first.
  automations: Automation[];
  // How many minutes the server's clock is ahead of UTC. Automations run on that clock.
  utcOffset: number;
};

type Action = Exclude<ServerEvent, { chatId: string }> | { type: 'offline' };

const START: State = {
  ready: false,
  online: false,
  chats: [],
  automations: [],
  utcOffset: 0,
};

const upsert = <T extends { id: string }>(list: T[], next: T) =>
  list.some((x) => x.id === next.id) ? list.map((x) => (x.id === next.id ? next : x)) : [next, ...list];

function reduce(state: State, action: Action): State {
  switch (action.type) {
    case 'hello':
      return {
        ...state,
        ready: true,
        online: true,
        chats: action.chats,
        automations: action.automations,
        utcOffset: action.utcOffset,
      };
    case 'offline':
      return { ...state, online: false };
    case 'chat': {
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
  const res = await fetch(path, { ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}), signal });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}

// The socket carries live changes. Older pages and card details load on demand.
export function useAppState() {
  const [state, dispatch] = useReducer(reduce, START);
  const [feed] = useState(createFeed);
  useEffect(() => {
    let socket: WebSocket;
    let retry: ReturnType<typeof setTimeout>;
    let stopped = false;
    const connect = () => {
      const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + WS_PATH);
      socket = ws;
      // After a reconnect, ask again for the chat on screen so nothing is missed.
      ws.onopen = () => {
        if (stopped) return;
        feed.connect((event) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(event));
        });
      };
      ws.onmessage = (message) => {
        if (stopped) return;
        const event: ServerEvent = JSON.parse(message.data);
        feed.receive(event, message.data.length);
        if (!('chatId' in event)) dispatch(event);
      };
      ws.onclose = () => {
        if (stopped) return;
        feed.reset();
        dispatch({ type: 'offline' });
        retry = setTimeout(connect, 1000);
      };
    };
    connect();
    return () => {
      stopped = true;
      feed.reset();
      clearTimeout(retry);
      socket.close();
    };
  }, [feed]);

  const createChat = async (body: NewChat) => {
    const chat = await request<Chat>('/api/chats', body);
    dispatch({ type: 'chat', chat });
    return chat;
  };
  const sendMessage = (chatId: string, body: NewMessage) => request(`/api/chats/${chatId}/messages`, body);
  const setAccess = async (chatId: string, access: Access) => {
    const chat = await request<Chat>(`/api/chats/${chatId}/access`, { access });
    dispatch({ type: 'chat', chat });
  };
  const setModel = async (chatId: string, model: string) => {
    const chat = await request<Chat>(`/api/chats/${chatId}/model`, { model });
    dispatch({ type: 'chat', chat });
  };
  const setReasoning = async (chatId: string, reasoning: string) => {
    const chat = await request<Chat>(`/api/chats/${chatId}/reasoning`, { reasoning });
    dispatch({ type: 'chat', chat });
  };
  const retitle = async (chatId: string) => {
    const chat = await request<Chat>(`/api/chats/${chatId}/title`, {});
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
    feed,
    createChat,
    sendMessage,
    setAccess,
    setModel,
    setReasoning,
    retitle,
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
const catalogs = {
  opencode: catalog<Models | null>(null, () => request('/api/models')),
  claude: catalog<Models | null>(null, () => request('/api/models?engine=claude')),
};
const botsList = catalog<Bot[]>([], () => request('/api/bots'));
function useCatalog<T>(list: ReturnType<typeof catalog<T>>) {
  const value = useSyncExternalStore(list.subscribe, list.get, list.get);
  useEffect(() => {
    void list.refresh();
  }, [list]);
  return value;
}
export function useModels(engine: Engine = 'opencode') {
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
  const bots = useCatalog(botsList);
  const save = async (bot: NewBot, id?: string) => {
    const saved = await request<Bot>(id ? `/api/bots/${id}` : '/api/bots', bot);
    const list = botsList.get();
    botsList.set(id ? list.map((b) => (b.id === id ? saved : b)) : [...list, saved]);
    return saved;
  };
  return { bots, save };
}

// Types and constants used by both the web app and the server.
export * from './cron.ts';

// working: the agent is in a turn. background: only jobs are running. needs: it waits for an approval or an answer. idle: nothing going on.
export type Status = 'working' | 'background' | 'needs' | 'idle';
export const isBusy = (status: Status) => status === 'working' || status === 'needs';

// ask: the agent asks before running commands or changing files. full: it does everything without asking.
export type Access = 'ask' | 'full';

export const ACCESS: { id: Access; name: string; hint: string }[] = [
  { id: 'ask', name: 'Ask first', hint: 'Asks before running commands or changing files' },
  { id: 'full', name: 'Full access', hint: 'Does everything without asking' },
];

export const ENGINES = { opencode: 'OpenCode', claude: 'Claude Code', codex: 'Codex' } as const;
export type Engine = keyof typeof ENGINES;
export const isEngine = (value: unknown): value is Engine => typeof value === 'string' && Object.hasOwn(ENGINES, value);
export const codexAskHint = 'Runs commands in a read-only sandbox. Asks before allowing changes or broader access.';

export const CHAT_TITLE_MAX = 70;
export type ChatGroup = { id: string; name: string; createdAt: number };
export type Chat = {
  groupId: string | null;
  speed?: string;
  plan?: boolean;
  engine: Engine;
  pending?: string[] | null;
  id: string;
  // The bot it talks to. It stays the same for the whole chat.
  botId: string;
  title: string;
  // The start of the last thing said, or of the error it ended on.
  preview: string;
  access: Access;
  // In OpenCode `provider/model`, like `opencode-go/kimi-k3.1-pro`. Empty for chats made before models could be picked.
  model: string;
  // How hard the model thinks before it answers: one of its reasoning levels, like `high`. Empty for the model's own
  // default (OpenCode calls it `default`).
  reasoning: string;
  // How many tokens the model's latest call took: what it read plus what it wrote. Null until it answers once,
  // and again after a summary until the next answer. The window it fills is `contextWindow`, else the model's `context`.
  contextUsed: number | null;
  // The window as Claude Code or Codex reported it for this chat's model. Null until it does, and for OpenCode chats.
  contextWindow: number | null;
  status: Status;
  // When `status` last changed.
  statusAt: number;
  // Something new happened since the chat was last open.
  unread: boolean;
  // Its last turn ended on an error, and `preview` is the text of that.
  failed: boolean;
  createdAt: number;
  pinnedAt: number | null;
  updatedAt: number;
  // The automation that started this chat. Null when a person did, or when that automation is deleted.
  automationId: string | null;
};

// A file someone uploaded. It sits on the server and is served at `FILES_PATH/<id>`.
export type FileRef = { id: string; name: string; size: number };

// Which element of an artifact a comment is about, as its page described it. The page wrote these, so treat them as
// text from outside. `selector` finds it in the page on screen. The bot gets `html`, the start of its markup, and
// `near`, the words around it with its own in [brackets].
export type Anchor = { tag: string; selector: string; html: string; near: string };
// `sent` once it went to the chat. It stays until the artifact changes.
export type Comment = Anchor & { id: string; text: string; sent: boolean };
// An HTML page a bot made and showed in its chat. `version` goes up each time the page changes.
export type Artifact = { id: string; title: string; version: number; comments: Comment[] };
// A message as a person reads it. In a batch of comments the rest is only for the bot.
export const shownText = ({ text, batch }: Extract<Item, { kind: 'message' }>) => batch?.comments.join('\n') ?? text;

// One question in a form the agent shows. `options` empty means a free text answer.
export type Field = {
  key: string;
  title: string;
  description: string;
  options: { value: string; label: string; description?: string }[];
  multiple: boolean;
  custom: boolean;
};

// One thing shown in a chat. `at` is a timestamp in milliseconds. `parent` is set on what a subagent did: the id of
// the tool card that started that subagent.
export type Item = { id: string; at: number; parent?: string } & (
  | {
      kind: 'message';
      by: 'user' | 'bot';
      text: string;
      files?: FileRef[];
      // Still being written.
      live?: boolean;
      // The artifacts it shows: the path in the text -> the artifact's id.
      artifacts?: Record<string, string>;
      // Set when it is a batch of comments, to show them without the parts only the bot needs.
      batch?: { artifact: string; title: string; comments: string[] };
    }
  | {
      kind: 'tool';
      name: string;
      // A short line saying what the tool works on, like the command or the file path.
      detail: string;
      // All of it, when `detail` leaves something out. An approval shows this.
      input?: string;
      output: string;
      // On opening, a finished card can keep its input, output and nested steps on the server.
      hasInput?: boolean;
      hasOutput?: boolean;
      steps?: number;
      state: 'running' | 'done' | 'failed';
      job?: {
        id: string;
        started: number;
        sessionID: string;
        status: 'running' | 'completed' | 'error' | 'cancelled' | 'unknown';
        childID?: string;
        shellID?: string;
      };
      progress?: string;
      // Set when the engine had to ask before running it. The answer goes to `requestId` in `sessionId`, which is the
      // chat's own session or one of its subagents'.
      ask?: {
        canAlways?: boolean;
        scope?: 'turn';
        requestId: string;
        sessionId: string;
        state: 'pending' | 'once' | 'always' | 'reject' | 'expired';
      };
    }
  | {
      kind: 'form';
      formId: string;
      // The session that asked: the chat's own, or one of its subagents'.
      sessionId: string;
      fields: Field[];
      state: 'pending' | 'answered' | 'cancelled' | 'expired';
      answer?: Record<string, string | string[]>;
    }
  | { kind: 'error'; text: string }
  | { kind: 'notice'; text: string }
);

export type Decision = 'once' | 'always' | 'reject';
export const DECISIONS: Decision[] = ['once', 'always', 'reject'];

// What the browser sends to start a chat or add to one. `files` are ids from an earlier upload.
export type NewMessage = { text: string; files: string[] };
// Without `access`, `model`, `reasoning` or `botId` the chat starts on the default one.
export type NewChat = NewMessage & {
  speed?: string;
  engine?: Engine;
  access?: Access;
  model?: string;
  reasoning?: string;
  botId?: string;
  group?: string;
};

// A bot: a name and a prompt (its character) that starts every chat it is in. `memory` is the folder of Markdown
// files it keeps notes in for later chats; its GLOBAL.md goes along when a chat starts, the rest are read when needed.
export type NewBot = { name: string; prompt: string };
export type Bot = NewBot & { id: string; memory: string };

// Picked by typing `/name` in a message: one of acobot's commands, or a skill the agent can load.
export type Command = { name: string; description: string; skill: boolean };

// A model chats can use. In OpenCode `id` is `provider/model`. `levels` are the ways it can think, cheapest first; some models
// have none, and are left on their own default. `context` is how many tokens it keeps in view.
export type Model = {
  id: string;
  name: string;
  group: string;
  levels: string[];
  context: number;
  defaultLevel?: string;
  speeds?: { id: string; name: string; description?: string }[];
};
// The models to pick from, and the model and access new chats start on.
export type Models = { error?: string; models: Model[]; default: string; defaultAccess: Access };

// A provider chats can use models of. `models` is how many it has, in the model picker unless `hidden`. Without a `key`
// found, its models fail unless it needs none (like a model on this machine). `removable` when its key was saved in OpenCode (through acobot or OpenCode's login), not
// written into OpenCode's config.
export type Provider = { id: string; name: string; models: number; key: boolean; hidden: boolean; removable: boolean };
// The providers in use, and the ones from OpenCode's catalog a key can be added for.
export type Providers = { connected: Provider[]; catalog: { id: string; name: string }[] };

// The words for a reasoning level (`xhigh` is "Extra high"), and the model's own default for ''.
const LEVEL_NAMES: Record<string, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  thinking: 'Thinking',
};
export const reasoningName = (id: string) => LEVEL_NAMES[id] ?? (id ? id[0].toUpperCase() + id.slice(1) : 'Default');

export type Settings = {
  codexModel: string;
  claudeModel: string;
  defaultEngine: Engine;
  defaultModel: string;
  defaultAccess: Access;
  voiceModel: string;
};
export type MemorySchedule = { on: boolean; time: string; engine: Engine; model: string };
export type MemorySettings = MemorySchedule & { zone: string; nextAt: number };

// When an automation runs: a cron expression (see cron.ts) on the server machine's own clock. The first WebSocket
// message says which clock that is (`utcOffset`).
export type Schedule = { cron: string };

// A message sent to a bot in a fresh chat at set times, with the same settings a new chat has. `on` is false while
// it is paused. Without a name it goes by the first line of its message.
export type NewAutomation = Schedule & {
  speed?: string;
  engine?: Engine;
  name: string;
  text: string;
  botId: string;
  model: string;
  // The model's reasoning level, or '' for its own default.
  reasoning: string;
  access: Access;
  on: boolean;
};
// `nextAt` is the moment it runs next, or null while it is paused.
export type Automation = NewAutomation & { id: string; nextAt: number | null };

export type UserMarker = { id: string; at: number; text: string };
export type ChatPage = { items: Item[]; before: number | null; after: number | null };
export type Message = Extract<Item, { kind: 'message' }>;
export type Tool = Extract<Item, { kind: 'tool' }>;
export type Form = Extract<Item, { kind: 'form' }>;
// What a person filled in on a form, by field.
export type Answers = Record<string, string | string[]>;
export type ToolDetails = { input?: string; output: string; children: Tool[] };
export type MessageHit = { chatId: string; id: string; at: number; by: 'user' | 'bot'; snippet: string };

export const searchWord = /([\p{L}\p{N}\p{M}]+)/gu;
export const wordsOf = (query: string) => query.slice(0, 200).match(searchWord) ?? [];
export function matcher(query: string) {
  const normalize = (word: string) => word.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  const words = wordsOf(query).map(normalize);
  const prefix = words.pop();
  const exact = new Set(words);
  return (word: string) => {
    const value = normalize(word);
    return exact.has(value) || Boolean(prefix && value.startsWith(prefix));
  };
}

// What the server pushes over the WebSocket. `item` carries the whole item, so getting it twice is harmless.
// `utcOffset` is how many minutes the server machine's clock is ahead of UTC right now (420 for UTC+7).
export type ServerEvent =
  | {
      type: 'hello';
      chats: Chat[];
      groups: ChatGroup[];
      wakes: Record<string, number>;
      automations: Automation[];
      utcOffset: number;
    }
  | { type: 'groups'; groups: ChatGroup[] }
  | { type: 'wakes'; wakes: Record<string, number> }
  // An automation was made or changed, or has just run (so it runs next at another time).
  | { type: 'automation'; automation: Automation }
  | { type: 'automation-gone'; id: string }
  | { type: 'chat'; chat: Chat }
  // A chat that was deleted. Not `chatId`: every browser drops it from the list, not only the one that has it open.
  | { type: 'deleted'; id: string }
  | ({ type: 'items'; chatId: string; preview?: boolean; version?: number } & ChatPage)
  | { type: 'item'; chatId: string; item: Item }
  // Every artifact of the chat. Only for browsers that asked for them (`?artifacts=1`).
  | { type: 'artifacts'; chatId: string; artifacts: Artifact[] }
  // Words to add to the end of a bubble that is still being written.
  | { type: 'delta'; chatId: string; itemId: string; text: string };

// What the web app sends over the WebSocket: which chat it is looking at, or null for none.
// Previewing leaves the current subscription and read state alone. A reconnect keeps its loaded range.
export type ClientEvent =
  | { type: 'open'; chatId: string | null; preview?: boolean; known?: number; from?: number }
  // How many milliseconds ago someone touched the page, or null when they left it. It is about the chat the page has
  // open. An older paired machine takes every event for an `open`: as a preview of no chat it does nothing there.
  | { type: 'touch'; ago: number | null; chatId: null; preview: true };

// The page asks for a sign of life, and whoever holds the other end of its socket answers. With `?ping=1` the first
// message is such an answer, so the page knows not to wait for one from an older server. There a ping is a preview of no
// chat, which does nothing.
export const PING = '{"type":"ping","chatId":null,"preview":true}';
export const PONG = '{"type":"pong"}';

export const FILE_MAX_BYTES = 50 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};
// The image type of an uploaded file, going by its name, or undefined when it is not an image browsers show.
export const imageType = (name: string): string | undefined => IMAGE_TYPES[name.split('.').pop()!.toLowerCase()];

export type Machine = { id: string; host: string };
export const SERVER_PORT = 5374;
export const WS_PATH = '/ws';
export const FILES_PATH = '/api/files';
export const ARTIFACTS_PATH = '/api/artifacts';
export const COMMENT_MAX = 2000;
export const AUTOMATIONS_PATH = '/api/automations';
export const VOICE_PATH = '/api/voice';

// The most speech one take holds, in milliseconds. Longer takes stop on their own.
export const VOICE_MAX_MS = 5 * 60 * 1000;

// One speech model acobot can download and dictate with, like Hex's list. `bytes` is the size of all its files, shown
// before a download starts.
export type SpeechModel = {
  id: string;
  name: string;
  bytes: number;
  // The languages it hears, in a few words.
  languages: string;
};

// `installed`: models whose files were all downloaded, complete. `downloading`: the share downloaded so far, from 0 to
// 1, for each download that is running. `failed`: why a model's last download stopped, until it is tried again.
// `picked`: the model dictation uses, or '' before one is picked.
export type VoiceModels = {
  models: SpeechModel[];
  installed: string[];
  downloading: Record<string, number>;
  failed: Record<string, string>;
  picked: string;
};

// A take that is being recorded and transcribed. `text` is what is worked out so far.
export type VoiceTake = { id: string; text: string };

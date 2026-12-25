import {
  ACCESS,
  codexAskHint,
  ENGINES,
  type Engine,
  type MemorySettings,
  VOICE_PATH,
  type Bot,
  type Machine,
  type NewBot,
  type VoiceModels,
} from '@acobot/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import {
  ArrowLeft,
  Bot as BotIcon,
  Boxes,
  ChevronRight,
  Download,
  Mic,
  Monitor,
  Moon,
  Plus,
  Search,
  SlidersHorizontal,
  Sun,
  Trash2,
  type LucideIcon,
} from 'lucide-react';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  Alert,
  Button,
  Confirm,
  field,
  IconButton,
  iconButton,
  input,
  notify,
  Picker,
  Ring,
  Segmented,
  Toggle,
} from '../kit';
import { usePush } from '../push';
import { request, useApp, useBots, useModels, useProviders } from '../store';
import { EngineLogo, engineOptions, ModelPicker, useTheme } from '../ui';

const SECTIONS = [
  { id: 'general', name: 'General', icon: SlidersHorizontal, view: General },
  { id: 'models', name: 'Models', icon: Boxes, view: Models },
  { id: 'bots', name: 'Bots', icon: BotIcon, view: Bots },
  { id: 'dictation', name: 'Dictation', icon: Mic, view: Dictation },
  { id: 'machines', name: 'Machines', icon: Monitor, view: Machines },
] as const satisfies { id: string; name: string; icon: LucideIcon; view: () => ReactNode }[];
type Section = (typeof SECTIONS)[number]['id'];

// `?s=` is the section on screen.
export const Route = createFileRoute('/settings')({
  validateSearch: (s: Record<string, unknown>): { s?: Section } => ({ s: SECTIONS.find((x) => x.id === s.s)?.id }),
  component: Settings,
});

function Settings() {
  const { s = 'general' } = Route.useSearch();
  const engine = useDefaultEngine();
  const page = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    page.current!.scrollTop = 0;
  }, [s]);
  return (
    <div className="flex h-full flex-col pt-[env(safe-area-inset-top)] md:flex-row">
      <aside className="shrink-0 bg-sidebar max-md:border-b max-md:border-border md:w-74 md:border-r md:border-border">
        <header className="flex h-bar items-center gap-1 px-2">
          <Link to="/" aria-label="Back" data-tip="Back" className={iconButton}>
            <ArrowLeft className="size-ico" />
          </Link>
          <h1 className="px-1 text-sm font-medium">Settings</h1>
        </header>
        <nav className="flex gap-0.5 overflow-x-auto px-2 pb-2 [scrollbar-width:none] md:flex-col md:pt-2">
          {SECTIONS.map(({ id, name, icon: Icon }) => (
            <Link
              key={id}
              to="/settings"
              search={{ s: id }}
              replace
              aria-current={id === s ? 'page' : undefined}
              className="flex h-ctl shrink-0 items-center gap-2.5 rounded-md px-2.5 text-sm text-muted-foreground hover:bg-hover hover:text-foreground max-md:px-2 aria-[current=page]:bg-muted aria-[current=page]:text-foreground"
            >
              <Icon className="size-4 shrink-0 max-md:hidden" />
              {name}
            </Link>
          ))}
        </nav>
      </aside>
      <main
        ref={page}
        className="min-h-0 min-w-0 flex-1 overflow-y-auto scroll-thin [scrollbar-gutter:stable_both-edges]"
      >
        {/* All of them stay, so what is half typed in one is still there after a look at another. */}
        {SECTIONS.map(({ id, view: View }) => (
          <div
            key={id}
            hidden={id !== s}
            className="mx-auto max-w-2xl space-y-8 px-4 pt-6 pb-[max(3rem,env(safe-area-inset-bottom))] md:px-8 md:pt-14"
          >
            <DefaultEngine value={engine}>
              <View />
            </DefaultEngine>
          </div>
        ))}
      </main>
    </div>
  );
}

// ---------- Rows ----------

// A card of rows with its name above it.
function Group({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-2 flex min-h-ctl-sm items-end justify-between gap-2">
        <h2 className="text-sm font-medium">{title}</h2>
        {action}
      </div>
      <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">{children}</div>
    </section>
  );
}

const rowClass = 'flex min-h-14 items-center gap-3 px-4 py-2.5 text-sm';

// One setting: its name, and one line only where the name is not enough, on the left. The control on the right.
function Row({
  icon,
  label,
  hint,
  children,
}: {
  icon?: ReactNode;
  label: ReactNode;
  hint?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className={rowClass}>
      {icon && <span className="shrink-0 text-muted-foreground">{icon}</span>}
      <span className="min-w-0 flex-1">
        <span className="block wrap-anywhere md:truncate">{label}</span>
        {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
      </span>
      {children}
    </div>
  );
}
const Rest = () => (
  <div className={`${rowClass} late text-muted-foreground`}>
    <Ring label="Loading" />
  </div>
);
const Notice = ({ children }: { children: ReactNode }) => <div className="px-4 py-3">{children}</div>;
const control = 'w-48 max-md:w-[clamp(8rem,45vw,11rem)]';
const iconPicker = `flex items-center gap-1.5 ${input}`;
const picker = `flex items-center gap-2 text-left ${input} ${control}`;

const Switch = ({ on, label, onClick }: { on: boolean; label: string; onClick: () => void }) => (
  <button
    type="button"
    role="switch"
    aria-checked={on}
    aria-label={label}
    onClick={onClick}
    className="rounded-full py-2"
  >
    <Toggle on={on} />
  </button>
);

// ---------- General ----------

const harnessPath = '/api/settings/harness';

// The engine new chats start on. Undefined while it loads. General changes it and Bots shows it.
const DefaultEngine = createContext<ReturnType<typeof useDefaultEngine>>(null!);
function useDefaultEngine() {
  const [engine, setEngine] = useState<Engine>();
  const [error, setError] = useState('');
  const load = () =>
    void request<{ engine: Engine }>(harnessPath).then(
      (saved) => (setError(''), setEngine(saved.engine)),
      (err: Error) => setError(err.message),
    );
  useEffect(load, []);
  const save = (value: Engine) =>
    request(harnessPath, { engine: value }).then(
      () => setEngine(value),
      (err: Error) => notify(err),
    );
  return { engine, error, load, save };
}

function General() {
  const { dark, setDark } = useTheme();
  const harness = useContext(DefaultEngine);
  const { models, setDefault } = useModels(harness.engine);
  const access = models?.defaultAccess;
  const mode = ACCESS.find((a) => a.id === access);
  const push = usePush();
  return (
    <>
      <Group title="Appearance">
        <Row label="Theme">
          <Segmented
            label="Theme"
            value={dark ? 'dark' : 'light'}
            onChange={(id) => setDark(id === 'dark')}
            options={[
              { id: 'dark', name: 'Dark', icon: Moon },
              { id: 'light', name: 'Light', icon: Sun },
            ]}
          />
        </Row>
      </Group>
      <Group title="Notifications">
        <Row label="On this device" hint={push.why ?? 'When a chat finishes, fails or needs you'}>
          {!push.why &&
            (push.on === undefined ? (
              <Ring label="Loading" className="late size-4 text-muted-foreground" />
            ) : (
              <Switch on={push.on} label="Notifications on this device" onClick={push.toggle} />
            ))}
        </Row>
      </Group>
      <Group title="New chats">
        {harness.error ? (
          <Notice>
            <Alert retry={harness.load}>{harness.error}</Alert>
          </Notice>
        ) : (
          <Row label="Engine">
            <Picker
              label="Default engine"
              options={engineOptions}
              value={harness.engine ?? ''}
              disabled={!harness.engine}
              onChange={(id) => void harness.save(id as Engine)}
              className={picker}
              end
            />
          </Row>
        )}
        <Row label="Access" hint={mode && (harness.engine === 'codex' && mode.id === 'ask' ? codexAskHint : mode.hint)}>
          <Segmented
            label="Default access"
            value={access}
            options={ACCESS}
            onChange={(id) => void setDefault({ defaultAccess: id }).catch(notify)}
          />
        </Row>
      </Group>
    </>
  );
}

// ---------- Models ----------

function DefaultModel({ engine }: { engine: Engine }) {
  const { models, setDefault, reload } = useModels(engine);
  return (
    <Row
      icon={<EngineLogo engine={engine} />}
      label={ENGINES[engine]}
      hint={models?.error && <Alert retry={reload}>{models.error}</Alert>}
    >
      {!models ? (
        <span className="late text-muted-foreground">
          <Ring label="Loading" />
        </span>
      ) : (
        !models.error && (
          <ModelPicker
            models={models.models}
            value={models.default}
            onChange={(id) => void setDefault({ defaultModel: id }).catch(notify)}
            className={picker}
            end
          />
        )
      )}
    </Row>
  );
}

function Models() {
  const { reload } = useModels('opencode');
  return (
    <>
      <Group title="Default model">
        {(Object.keys(ENGINES) as Engine[]).map((engine) => (
          <DefaultModel key={engine} engine={engine} />
        ))}
      </Group>
      <Providers onChange={reload} />
    </>
  );
}

type Named = { id: string; name: string };
const matches = (p: Named, words: string[]) => words.every((w) => `${p.name} ${p.id}`.toLowerCase().includes(w));

// The key being typed for a provider.
function KeyForm({
  provider,
  onConnect,
  onClose,
}: {
  provider: Named;
  onConnect: (id: string, key: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const [key, setKey] = useState('');
  const [saving, setSaving] = useState(false);
  const connect = () => {
    setSaving(true);
    onConnect(provider.id, key)
      .then(onClose, notify)
      .finally(() => setSaving(false));
  };
  return (
    <form onSubmit={(e) => (e.preventDefault(), connect())} className="space-y-3 p-4">
      <p className="text-sm font-medium">{provider.name}</p>
      <input
        aria-label="Key"
        type="password"
        autoComplete="off"
        autoFocus
        placeholder="API key"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        className={`w-full ${input}`}
      />
      <div className="flex items-center justify-end gap-2">
        <p className="mr-auto text-xs text-muted-foreground">Stays on this machine</p>
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" tone="primary" disabled={saving || !key.trim()}>
          Connect
        </Button>
      </div>
    </form>
  );
}

// Searches OpenCode's catalog for a provider to add. One already in use is pointed to instead of found again.
function FindProvider({
  catalog,
  added,
  onPick,
  onClose,
}: {
  catalog: Named[];
  added: Named[];
  onPick: (provider: Named) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState('');
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = catalog.filter((p) => matches(p, words)).slice(0, 8);
  const already = added.find((p) => matches(p, words));
  return (
    <div>
      <div className="flex h-12 items-center gap-2.5 border-b border-border pr-2 pl-4">
        <Search className="size-4 shrink-0 text-muted-foreground" />
        <input
          autoFocus
          aria-label="Find a provider"
          placeholder="Find a provider"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          className="min-w-0 flex-1 bg-transparent text-sm placeholder:text-muted-foreground max-md:text-base"
        />
        <Button tone="ghost" small onClick={onClose}>
          Cancel
        </Button>
      </div>
      <div className="p-2">
        {found.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => onPick(p)}
            className="block h-ctl w-full rounded-md px-2 text-left text-sm hover:bg-hover"
          >
            {p.name}
          </button>
        ))}
        {words.length > 0 && !found.length && (
          <p className="px-2 py-1.5 text-sm text-muted-foreground">
            {already ? `${already.name} is already added.` : 'No provider by that name.'}
          </p>
        )}
      </div>
    </div>
  );
}

// OpenCode's providers in use, each shown in the model picker or not, and a way to add one from its catalog. A
// provider without a key gets one here too.
function Providers({ onChange }: { onChange: () => void }) {
  const { providers, error, reload, connect, hide, remove } = useProviders(onChange);
  // The search, or the provider a key is being typed for.
  const [open, setOpen] = useState<'find' | Named>();
  const [removing, setRemoving] = useState<Named>();
  const close = () => setOpen(undefined);
  const typing = typeof open === 'object' ? open : undefined;
  return (
    <Group
      title="OpenCode providers"
      action={
        <Button small disabled={!providers} onClick={() => setOpen('find')}>
          <Plus className="size-3.5" /> Add
        </Button>
      }
    >
      {open === 'find' && providers && (
        <FindProvider catalog={providers.catalog} added={providers.connected} onPick={setOpen} onClose={close} />
      )}
      {typing && !providers?.connected.some((p) => p.id === typing.id) && (
        <KeyForm provider={typing} onConnect={connect} onClose={close} />
      )}
      {error ? (
        <Notice>
          <Alert retry={reload}>{error}</Alert>
        </Notice>
      ) : (
        !providers && <Rest />
      )}
      {providers?.connected.map((p) =>
        typing?.id === p.id ? (
          <KeyForm key={p.id} provider={p} onConnect={connect} onClose={close} />
        ) : (
          <Row
            key={p.id}
            label={p.name}
            hint={
              <>
                {p.models} {p.models === 1 ? 'model' : 'models'}
                {!p.key && <span className="text-warn"> · No key</span>}
              </>
            }
          >
            {!p.key && (
              <Button small onClick={() => setOpen(p)}>
                Add key
              </Button>
            )}
            {p.removable && (
              <IconButton
                icon={Trash2}
                label={`Remove the key for ${p.name}`}
                className="hover:text-bad!"
                onClick={() => setRemoving(p)}
              />
            )}
            <span data-tip="Show in the model picker" className="flex">
              <Switch
                on={!p.hidden}
                label={`Show ${p.name} in the model picker`}
                onClick={() => void hide(p.id, !p.hidden).catch(notify)}
              />
            </span>
          </Row>
        ),
      )}
      {removing && (
        <Confirm
          title="Remove key"
          body={`The key for ${removing.name} is deleted from this machine. Its models stop working.`}
          action="Remove"
          onConfirm={() => remove(removing.id)}
          onClose={() => setRemoving(undefined)}
        />
      )}
    </Group>
  );
}

// ---------- Bots ----------

const memoryPath = '/api/settings/memory';

function DailyMemory() {
  const [saved, setSaved] = useState<MemorySettings>();
  const [draft, setDraft] = useState<MemorySettings>();
  const [preview, setPreview] = useState<MemorySettings>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const value = draft ?? saved;
  const { models } = useModels(value?.engine);
  const time = value?.time;

  useEffect(() => {
    request<MemorySettings>(memoryPath).then(setSaved, (err) => setError(err.message));
  }, []);
  useEffect(() => {
    if (!time || time === saved?.time) return;
    const controller = new AbortController();
    request<MemorySettings>(`${memoryPath}?time=${time}`, undefined, controller.signal).then(setPreview, (err) => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [time, saved?.time]);

  if (!saved || !value)
    return (
      <Group title="Memory">
        {error ? (
          <Notice>
            <Alert>{error}</Alert>
          </Notice>
        ) : (
          <Rest />
        )}
      </Group>
    );
  const next = [saved, preview].find((item) => item?.time === time)?.nextAt;
  const model = value.model || models?.default || '';
  const save = async () => {
    setBusy(true);
    setError('');
    try {
      setSaved(await request<MemorySettings>(memoryPath, { ...value, model }));
      setDraft(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const own = (at: number) =>
    new Date(at).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  return (
    <Group title="Memory">
      <fieldset disabled={busy} className="min-w-0 divide-y divide-border">
        <Row label="Clean up daily" hint="Tidies every bot’s memory. The old files stay in memories.bak.">
          <Switch
            on={value.on}
            label="Clean up memory daily"
            onClick={() => setDraft({ ...value, on: !value.on, time: value.time || saved.time })}
          />
        </Row>
        {value.on && (
          <>
            <Row label={`Time (${value.zone})`} hint={next && `Next: ${own(next)} your time`}>
              <input
                type="time"
                aria-label="Time"
                className={`${input} ${control}`}
                value={value.time}
                onChange={(e) => setDraft({ ...value, time: e.target.value })}
              />
            </Row>
            <Row label="Engine">
              <Picker
                label="Engine"
                options={engineOptions}
                value={value.engine}
                onChange={(id) => setDraft({ ...value, engine: id as Engine, model: '' })}
                className={picker}
                end
              />
            </Row>
            <Row label="Model" hint={models?.error && <Alert>{models.error}</Alert>}>
              {models && !models.error && (
                <ModelPicker
                  models={models.models}
                  value={model}
                  onChange={(id) => setDraft({ ...value, model: id })}
                  className={picker}
                  end
                />
              )}
            </Row>
          </>
        )}
        {(draft || error) && (
          <div className="flex items-center justify-end gap-2 px-4 py-3">
            <span className="mr-auto">{error && <Alert>{error}</Alert>}</span>
            {draft && (
              <>
                <Button onClick={() => (setDraft(undefined), setError(''))}>Cancel</Button>
                <Button tone="primary" disabled={!time || (value.on && !model)} onClick={save}>
                  Save
                </Button>
              </>
            )}
          </div>
        )}
      </fieldset>
    </Group>
  );
}

// Sorts what the bot remembers. The engine that does it is the default one, until another is picked here.
function Memory({ bot, preset }: { bot: Bot; preset?: Engine }) {
  const [picked, setPicked] = useState<Engine>();
  const engine = picked ?? preset ?? 'opencode';
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const run = async () => {
    setBusy(true);
    setNotice('');
    try {
      const { files, changed } = await request<{ files: string[]; changed: boolean }>(`/api/bots/${bot.id}/memory`, {
        engine,
      });
      setNotice(
        !files.length
          ? 'No memories yet.'
          : changed
            ? `Saved as ${files.join(', ')}.`
            : 'Already tidy. Nothing changed.',
      );
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-3 border-t border-border p-4">
      <p className="font-mono text-xs wrap-anywhere text-muted-foreground">{bot.memory}</p>
      <div className="flex items-center gap-2">
        <p role="status" className="min-w-0 flex-1 text-xs wrap-anywhere text-muted-foreground">
          {notice || 'Tidying sorts it into short files. The old ones stay in memories.bak.'}
        </p>
        <Picker
          label="Tidy with"
          options={engineOptions}
          value={engine}
          disabled={busy}
          onChange={(id) => setPicked(id as Engine)}
          className={iconPicker}
          end
        >
          <EngineLogo engine={engine} />
        </Picker>
        <Button disabled={busy} onClick={run}>
          {busy && <Ring />} Tidy
        </Button>
      </div>
    </div>
  );
}

// A bot opened for changes, or a new one when there is no `bot`.
function BotForm({
  bot,
  onSave,
  onClose,
}: {
  bot?: Bot;
  onSave: (bot: NewBot) => Promise<unknown>;
  onClose: () => void;
}) {
  const [name, setName] = useState(bot?.name ?? '');
  const [prompt, setPrompt] = useState(bot?.prompt ?? '');
  const [saving, setSaving] = useState(false);
  const save = () => {
    setSaving(true);
    onSave({ name, prompt })
      .then(onClose, notify)
      .finally(() => setSaving(false));
  };
  return (
    <form onSubmit={(e) => (e.preventDefault(), save())} className="space-y-3 p-4">
      <input
        aria-label="Name"
        placeholder="Name"
        autoFocus={!bot}
        maxLength={40}
        value={name}
        onChange={(e) => setName(e.target.value)}
        className={`w-full ${input}`}
      />
      <textarea
        aria-label="Prompt"
        placeholder="Who the bot is and how it works, like: You help me write code. Keep answers short."
        rows={8}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        className={`block w-full resize-y py-2 ${field}`}
      />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose}>Cancel</Button>
        <Button type="submit" tone="primary" disabled={saving || !name.trim()}>
          Save
        </Button>
      </div>
    </form>
  );
}

function Bots() {
  const { bots, save } = useBots();
  const { engine } = useContext(DefaultEngine);
  // The bot open for changes, `new` for one being added, or none.
  const [open, setOpen] = useState<string>();
  const close = () => setOpen(undefined);
  return (
    <>
      <Group
        title="Bots"
        action={
          <Button small onClick={() => setOpen('new')}>
            <Plus className="size-3.5" /> Add
          </Button>
        }
      >
        {open === 'new' && <BotForm onSave={save} onClose={close} />}
        {bots.map((b) =>
          open === b.id ? (
            <div key={b.id}>
              <BotForm bot={b} onSave={(next) => save(next, b.id)} onClose={close} />
              <Memory bot={b} preset={engine} />
            </div>
          ) : (
            <button
              key={b.id}
              type="button"
              onClick={() => setOpen(b.id)}
              className={`${rowClass} w-full text-left -outline-offset-2 hover:bg-hover`}
            >
              <BotIcon className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                {b.name}
                <span className="block truncate text-xs text-muted-foreground">
                  {b.prompt.split('\n')[0] || 'No prompt'}
                </span>
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
            </button>
          ),
        )}
      </Group>
      <DailyMemory />
    </>
  );
}

// ---------- Dictation ----------

// The speech models: one is downloaded here, and every dictation runs on it, on the computer that runs the server.
// Sizes are shown before a download starts, so a big one is a choice, never a surprise.
function Dictation() {
  const [models, setModels] = useState<VoiceModels | null>(null);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<VoiceModels['models'][number]>();
  const load = () => request<VoiceModels>(`${VOICE_PATH}/models`).then(setModels, (err) => setError(err.message));
  useEffect(() => {
    void load();
  }, []);
  // While a download runs, its share fills in.
  const downloading = !!models && Object.keys(models.downloading).length > 0;
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(load, 800);
    return () => clearInterval(timer);
  }, [downloading]);
  const act = (path: string, body: object = {}) =>
    void request<VoiceModels>(`${VOICE_PATH}/${path}`, body).then(setModels, notify);
  // Sizes are shown as megabytes, the way the file lists give them.
  const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;
  return (
    <>
      <Group title="Speech model">
        {error && (
          <Notice>
            <Alert>{error}</Alert>
          </Notice>
        )}
        {!models && !error && <Rest />}
        {models?.models.map((m) => {
          const share = models.downloading[m.id];
          const there = models.installed.includes(m.id);
          const picked = models.picked === m.id;
          const percent = Math.round((share ?? 0) * 100);
          return (
            <Row
              key={m.id}
              label={m.name}
              hint={
                <>
                  {m.languages}
                  {models.failed[m.id] && (
                    <span className="mt-1 block break-words text-bad">{models.failed[m.id]}</span>
                  )}
                </>
              }
            >
              <span className="num shrink-0 text-xs text-muted-foreground">{mb(m.bytes)}</span>
              {picked ? (
                <span className="flex h-ctl-sm items-center gap-2 px-2 text-xs">
                  <span className="size-1.5 rounded-full bg-ok" /> In use
                </span>
              ) : share !== undefined ? (
                <span role="progressbar" aria-label={`Downloading ${m.name}`} aria-valuenow={percent} className="w-20">
                  <span className="num block text-right text-2xs text-muted-foreground">{percent}%</span>
                  <span className="mt-1 block h-1 overflow-hidden rounded-full bg-muted">
                    <span className="block h-full bg-foreground" style={{ width: `${percent}%` }} />
                  </span>
                </span>
              ) : there ? (
                <Button small onClick={() => act('model', { id: m.id })}>
                  Use
                </Button>
              ) : (
                <IconButton icon={Download} label={`Download ${m.name}`} onClick={() => act(`models/${m.id}`)} />
              )}
              {/* A failed download keeps the files it finished, so they can be removed too. */}
              {(there || models.failed[m.id]) && (
                <IconButton
                  icon={Trash2}
                  label={`Remove ${m.name}`}
                  className="hover:text-bad!"
                  onClick={() => setRemoving(m)}
                />
              )}
            </Row>
          );
        })}
      </Group>
      <p className="-mt-5 text-xs text-muted-foreground">Runs on this machine. Nothing you say leaves it.</p>
      {removing && (
        <Confirm
          title="Remove speech model"
          body={`Removing ${removing.name} frees ${mb(removing.bytes)}. You can download it again later.`}
          action="Remove"
          onConfirm={() =>
            request<VoiceModels>(`${VOICE_PATH}/models/${removing.id}/delete`, {}).then((next) => setModels(next))
          }
          onClose={() => setRemoving(undefined)}
        />
      )}
    </>
  );
}

// ---------- Machines ----------

function Machines() {
  const { machines, setMachines, connected } = useApp();
  const [host, setHost] = useState('');
  const [back, setBack] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [leaving, setLeaving] = useState<Machine>();
  async function pair() {
    setBusy(true);
    setError('');
    try {
      setMachines(await request<Machine[]>('/api/machines/pair', { host: host.trim(), back: back.trim() }));
      setHost('');
      setBack('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const wide = 'w-60 max-md:w-44';
  return (
    <>
      {machines.length > 0 && (
        <Group title="Machines">
          {machines.map((m) => {
            const on = connected.includes(m.id);
            return (
              <Row key={m.id} icon={<Monitor className="size-4" />} label={m.host}>
                <span className="flex items-center gap-2 text-xs text-muted-foreground">
                  <span className={`size-1.5 rounded-full ${on ? 'bg-ok' : 'bg-strong'}`} />
                  {on ? 'Connected' : 'Offline'}
                </span>
                <Button small onClick={() => setLeaving(m)}>
                  Disconnect
                </Button>
              </Row>
            );
          })}
        </Group>
      )}
      <form onSubmit={(e) => (e.preventDefault(), void pair())}>
        <Group title="Pair a machine">
          <Row label="SSH host">
            <input
              aria-label="SSH host"
              required
              value={host}
              onChange={(e) => setHost(e.target.value)}
              className={`${input} ${wide}`}
              placeholder="work-laptop"
            />
          </Row>
          <Row label="This machine’s SSH name">
            <input
              aria-label="Return SSH host"
              value={back}
              onChange={(e) => setBack(e.target.value)}
              className={`${input} ${wide}`}
              placeholder="Hostname"
            />
          </Row>
          <div className="flex items-center justify-between gap-4 px-4 py-3">
            {error ? (
              <Alert>{error}</Alert>
            ) : (
              <p className="text-xs text-muted-foreground">
                Only pair machines you trust. Each can read chats and run commands on the other. SSH must work both ways
                without a password.
              </p>
            )}
            <Button type="submit" tone="primary" disabled={busy || !host.trim()}>
              {busy && <Ring />} Pair
            </Button>
          </div>
        </Group>
      </form>
      {leaving && (
        <Confirm
          title="Disconnect machine"
          body={`Chats on ${leaving.host} leave this list. Nothing on it is deleted.`}
          action="Disconnect"
          onConfirm={() => request<Machine[]>(`/api/machines/${leaving.id}/disconnect`, {}).then(setMachines)}
          onClose={() => setLeaving(undefined)}
        />
      )}
    </>
  );
}

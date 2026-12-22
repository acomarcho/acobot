import {
  ACCESS,
  codexAskHint,
  ENGINES,
  type Engine,
  type MemorySettings,
  VOICE_PATH,
  type Bot,
  type NewBot,
  type Settings as Defaults,
  type VoiceModels,
} from '@acobot/shared';
import { createFileRoute, Link } from '@tanstack/react-router';
import { diffLines } from 'diff';
import { ArrowLeft, Bot as BotIcon, Check, ChevronRight, Plus } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { request, useApp, useBots, useModels, useProviders } from '../store';
import type { Machine } from '@acobot/shared';
import { ModelPicker, SearchBox, Toggle } from '../ui';

export const Route = createFileRoute('/settings')({ component: Settings });

function Section({ title, hint, children }: { title: string; hint: string; children: ReactNode }) {
  return (
    <section className="mx-auto max-w-xl px-4 py-4">
      <h2 className="font-medium">{title}</h2>
      <p className="mt-0.5 mb-3 text-sm text-muted-foreground">{hint}</p>
      {children}
    </section>
  );
}

const field = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-base outline-none md:text-sm';

type Review = { before: string; after: string };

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

  if (!saved || !value) return <p role="status">{error || 'Loading schedule…'}</p>;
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
  return (
    <fieldset disabled={busy} className="mt-3 min-w-0 space-y-3 rounded-xl border border-border bg-card p-3 text-sm">
      <button
        type="button"
        role="switch"
        aria-checked={value.on}
        className="flex w-full items-center justify-between font-medium"
        onClick={() => setDraft({ ...value, on: !value.on, time: value.time || saved.time })}
      >
        Auto-consolidate memory
        <Toggle on={value.on} />
      </button>
      {value.on && (
        <>
          <p className="text-xs text-muted-foreground">
            Automatically apply daily cleanup to all bots on this machine. Each bot keeps its previous memory in
            MEMORY.md.bak.
          </p>
          <label className="flex items-center justify-between gap-2">
            Daily at ({value.zone})
            <input
              type="time"
              className="rounded-lg border border-border bg-background px-2 py-1"
              value={value.time}
              onChange={(e) => setDraft({ ...value, time: e.target.value })}
            />
          </label>
          {next && (
            <p className="text-xs text-muted-foreground">
              In your browser:{' '}
              {new Date(next).toLocaleString(undefined, {
                weekday: 'short',
                hour: '2-digit',
                minute: '2-digit',
                hourCycle: 'h23',
                timeZoneName: 'short',
              })}
            </p>
          )}
          <label className="flex items-center justify-between gap-2">
            Harness
            <select
              className="rounded-lg border border-border bg-background px-2 py-1"
              value={value.engine}
              onChange={(e) => setDraft({ ...value, engine: e.target.value as Engine, model: '' })}
            >
              {Object.entries(ENGINES).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </select>
          </label>
          {models?.error ? (
            <p role="alert" className="text-bad">
              {models.error}
            </p>
          ) : (
            models && (
              <ModelPicker
                models={models.models}
                value={model}
                onChange={(id) => setDraft({ ...value, model: id })}
                className="flex w-full items-center gap-2 rounded-lg border border-border px-3 py-2 text-left [&>span]:flex-1"
              />
            )
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-bad">
          {error}
        </p>
      )}
      {draft && (
        <button
          type="button"
          disabled={!time || (value.on && !model)}
          onClick={save}
          className="rounded-lg border border-border px-3 py-1.5 hover:bg-muted disabled:opacity-50"
        >
          {busy ? 'Saving…' : 'Save schedule'}
        </button>
      )}
    </fieldset>
  );
}

function Memory({ bot, engine }: { bot: Bot; engine: Engine }) {
  const [review, setReview] = useState<Review>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const path = `/api/bots/${bot.id}/memory`;
  const run = async () => {
    setBusy(true);
    setNotice('');
    try {
      if (review) {
        await request(path, review);
        setReview(undefined);
        setNotice('Memory updated for new chats.');
      } else {
        const next = await request<Review>(path + '/preview', { engine });
        if (!next.before.trim()) setNotice('No memories yet.');
        else if (next.before === next.after) setNotice('No changes suggested.');
        else setReview(next);
      }
    } catch (err) {
      setNotice((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2 border-t border-border px-3 py-3 text-sm">
      <p className="text-xs break-words text-muted-foreground">
        {review
          ? 'Review changes: − original, + proposed. Unmarked lines stay.'
          : `Preview a cleanup of ${bot.memory} with the default ${ENGINES[engine]} model.`}
      </p>
      {review && (
        <div className="max-h-[45vh] overflow-y-auto rounded-lg border border-border bg-background font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]">
          {diffLines(review.before, review.after).map(({ added, removed, value }, i) => (
            <div key={i} className={added ? 'bg-green-500/15' : removed ? 'bg-red-500/15' : ''}>
              {value
                .replace(/\n$/, '')
                .split('\n')
                .map((line, j) => (
                  <div key={j} className="flex gap-2 px-2 py-0.5">
                    <span>{added ? '+' : removed ? '−' : ' '}</span>
                    <span>{line}</span>
                  </div>
                ))}
            </div>
          ))}
        </div>
      )}
      {notice && <p role="status">{notice}</p>}
      <div className="flex gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={run}
          className="rounded-lg border border-border px-3 py-1.5 hover:bg-muted disabled:opacity-50"
        >
          {review ? (busy ? 'Applying…' : 'Apply changes') : busy ? 'Consolidating…' : 'Consolidate memory'}
        </button>
        {review && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setReview(undefined);
              setNotice('');
            }}
            className="rounded-lg px-3 py-1.5 hover:bg-muted"
          >
            Discard
          </button>
        )}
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
      .then(onClose, (err) => alert(err.message))
      .finally(() => setSaving(false));
  };
  return (
    <form
      onSubmit={(e) => (e.preventDefault(), save())}
      className="space-y-3 border-border px-3 py-3 not-first:border-t"
    >
      <input
        aria-label="Name"
        placeholder="Name"
        maxLength={40}
        value={name}
        onChange={(e) => setName(e.target.value)}
        className={field}
      />
      <textarea
        aria-label="Prompt"
        placeholder="Who the bot is and how it works, like: You help me write code. Keep answers short."
        rows={7}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        className={`${field} resize-y`}
      />
      {!bot && (
        <p className="text-xs text-muted-foreground">It gets a memory of its own, kept apart from the other bots.</p>
      )}
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm hover:bg-muted">
          Cancel
        </button>
        <button
          disabled={saving || !name.trim()}
          className="rounded-lg bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-40"
        >
          Save
        </button>
      </div>
    </form>
  );
}

function Bots({ engine }: { engine: Engine }) {
  const { bots, save } = useBots();
  // The bot open for changes, `new` for one being added, or none.
  const [open, setOpen] = useState<string>();
  const close = () => setOpen(undefined);
  const row =
    'flex w-full items-center gap-2.5 border-border px-3 py-2.5 text-left text-sm not-first:border-t hover:bg-muted';
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      {bots.map((b) =>
        open === b.id ? (
          <div key={b.id} className="border-border not-first:border-t">
            <BotForm bot={b} onSave={(next) => save(next, b.id)} onClose={close} />
            <Memory bot={b} engine={engine} />
          </div>
        ) : (
          <button key={b.id} type="button" onClick={() => setOpen(b.id)} className={row}>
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
      {open === 'new' ? (
        <BotForm onSave={save} onClose={close} />
      ) : (
        <button type="button" onClick={() => setOpen('new')} className={row}>
          <Plus className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex-1">Add a bot</span>
        </button>
      )}
    </div>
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
      .then(onClose, (err) => alert(err.message))
      .finally(() => setSaving(false));
  };
  return (
    <form
      onSubmit={(e) => (e.preventDefault(), connect())}
      className="space-y-3 border-border px-3 py-3 not-first:border-t"
    >
      <p className="text-sm">{provider.name}</p>
      <input
        aria-label="Key"
        type="password"
        autoComplete="off"
        placeholder="Paste the key"
        value={key}
        onChange={(e) => setKey(e.target.value)}
        className={field}
      />
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm hover:bg-muted">
          Cancel
        </button>
        <button
          disabled={saving || !key.trim()}
          className="rounded-lg bg-primary px-3 py-1.5 text-sm text-primary-foreground disabled:opacity-40"
        >
          Connect
        </button>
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
    <div className="space-y-1 border-border px-3 py-3 not-first:border-t">
      <SearchBox value={q} onChange={setQ} />
      {found.map((p) => (
        <button
          key={p.id}
          type="button"
          onClick={() => onPick(p)}
          className="block w-full rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"
        >
          {p.name}
        </button>
      ))}
      {words.length > 0 && !found.length && (
        <p className="px-2 py-1.5 text-sm text-muted-foreground">
          {already ? `${already.name} is already added, above.` : 'No provider by that name.'}
        </p>
      )}
      <div className="flex justify-end">
        <button type="button" onClick={onClose} className="rounded-lg px-3 py-1.5 text-sm hover:bg-muted">
          Cancel
        </button>
      </div>
    </div>
  );
}

// The providers in use, each shown in the model picker or not, and a way to add one from OpenCode's catalog. A
// provider without a key gets one here too.
function Providers({ onChange }: { onChange: () => void }) {
  const { providers, connect, hide, remove } = useProviders(onChange);
  // The search, or the provider a key is being typed for.
  const [open, setOpen] = useState<'find' | Named>();
  const close = () => setOpen(undefined);
  const act = (done: Promise<unknown>) => void done.catch((err) => alert(err.message));
  if (!providers) return <div className="h-11 animate-pulse rounded-xl bg-muted" />;
  const typing = typeof open === 'object' ? open : undefined;
  const row = 'flex w-full items-center gap-2.5 border-border px-3 py-2.5 text-left text-sm not-first:border-t';
  const small = 'rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-muted';
  return (
    <div className="overflow-hidden rounded-xl border border-border bg-card">
      {providers.connected.map((p) =>
        typing?.id === p.id ? (
          <KeyForm key={p.id} provider={p} onConnect={connect} onClose={close} />
        ) : (
          <div key={p.id} className={row}>
            <span className="min-w-0 flex-1">
              {p.name}
              <span className="block truncate text-xs text-muted-foreground">
                {p.models} {p.models === 1 ? 'model' : 'models'}
                {!p.key && ', no key saved'}
                {p.hidden && ', not in the model picker'}
              </span>
            </span>
            {!p.key && (
              <button type="button" onClick={() => setOpen(p)} className={small}>
                Add key
              </button>
            )}
            {p.removable && (
              <button
                type="button"
                onClick={() => confirm(`Remove the key for ${p.name}?`) && act(remove(p.id))}
                className={small}
              >
                Remove
              </button>
            )}
            <button
              type="button"
              role="switch"
              aria-checked={!p.hidden}
              aria-label={`Show ${p.name} in the model picker`}
              onClick={() => act(hide(p.id, !p.hidden))}
            >
              <Toggle on={!p.hidden} />
            </button>
          </div>
        ),
      )}
      {typing && !providers.connected.some((p) => p.id === typing.id) ? (
        <KeyForm provider={typing} onConnect={connect} onClose={close} />
      ) : open === 'find' ? (
        <FindProvider catalog={providers.catalog} added={providers.connected} onPick={setOpen} onClose={close} />
      ) : (
        <button type="button" onClick={() => setOpen('find')} className={`${row} hover:bg-muted`}>
          <Plus className="size-4 shrink-0 text-muted-foreground" />
          <span className="flex-1">Add a provider</span>
        </button>
      )}
    </div>
  );
}

// The speech models: one is downloaded here, and every dictation runs on it, on the computer that runs the server.
// Sizes are shown before a download starts, so a big one is a choice, never a surprise.
function Dictation() {
  const [models, setModels] = useState<VoiceModels | null>(null);
  const [error, setError] = useState('');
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
  const act = (done: Promise<VoiceModels>) => void done.then(setModels, (err) => setError(err.message));
  // Sizes are shown as megabytes, the way the file lists give them.
  const mb = (bytes: number) => `${Math.round(bytes / 1e6)} MB`;
  const row = 'flex items-center gap-2.5 border-border px-3 py-3 not-first:border-t';
  const small = 'rounded-lg px-2 py-1 text-xs text-muted-foreground hover:bg-muted';
  if (!models)
    return error ? (
      <p className="text-sm text-bad">{error}</p>
    ) : (
      <div className="h-11 animate-pulse rounded-xl bg-muted" />
    );
  return (
    <>
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        {models.models.map((m) => {
          const share = models.downloading[m.id];
          const there = models.installed.includes(m.id);
          const picked = models.picked === m.id;
          return (
            <div key={m.id} className={row}>
              <span className="min-w-0 flex-1">
                <span className="font-medium">{m.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{m.languages}</span>
                {models.failed[m.id] && (
                  <span className="mt-1 block text-xs break-words text-bad">{models.failed[m.id]}</span>
                )}
                {share !== undefined && share < 1 && (
                  <span
                    role="progressbar"
                    aria-valuenow={Math.round(share * 100)}
                    className="mt-1.5 block h-1 overflow-hidden rounded-full bg-muted"
                  >
                    <i className="block h-full rounded-full bg-ok" style={{ width: `${Math.round(share * 100)}%` }} />
                  </span>
                )}
              </span>
              <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{mb(m.bytes)}</span>
              {picked ? (
                <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-ok">
                  <Check className="size-3.5" /> Used
                </span>
              ) : share !== undefined ? (
                <span className="shrink-0 text-xs text-muted-foreground">Downloading</span>
              ) : there ? (
                <button
                  type="button"
                  onClick={() => act(request(`${VOICE_PATH}/model`, { id: m.id }))}
                  className={small}
                >
                  Use
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => act(request(`${VOICE_PATH}/models/${m.id}`, {}))}
                  className={small}
                >
                  Download
                </button>
              )}
              {/* A failed download keeps the files it finished, so they can be removed too. */}
              {(there || models.failed[m.id]) && (
                <button
                  type="button"
                  onClick={() =>
                    confirm(`Remove ${m.name}? Freeing ${mb(m.bytes)}.`) &&
                    act(request(`${VOICE_PATH}/models/${m.id}/delete`, {}))
                  }
                  className={small}
                >
                  Remove
                </button>
              )}
            </div>
          );
        })}
      </div>
      {error && <p className="mt-2 text-sm text-bad">{error}</p>}
    </>
  );
}

function Machines() {
  const { machines, setMachines, connected } = useApp();
  const [host, setHost] = useState('');
  const [back, setBack] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function change(id?: string) {
    setBusy(true);
    setError('');
    try {
      setMachines(
        await request<Machine[]>(
          '/api/machines/' + (id ? `${id}/disconnect` : 'pair'),
          id ? {} : { host: host.trim(), back: back.trim() },
        ),
      );
      setHost('');
      setBack('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Section
      title="Machines"
      hint="Pair trusted Acobot installations. Each side can read chats and run commands on the other. SSH must work both ways without a password."
    >
      {machines.map((m) => (
        <div key={m.id} className="mb-2 flex items-center gap-2 rounded-xl border border-border px-3 py-2.5 text-sm">
          <div className="min-w-0 flex-1">
            <div className="truncate">{m.host}</div>
            <div className="text-xs text-muted-foreground">{connected.includes(m.id) ? 'Connected' : 'Offline'}</div>
          </div>
          <button disabled={busy} onClick={() => void change(m.id)} className="text-bad">
            Disconnect
          </button>
        </div>
      ))}
      <form
        className="flex flex-col gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void change();
        }}
      >
        <input
          aria-label="SSH host"
          required
          value={host}
          onChange={(e) => setHost(e.target.value)}
          className={field}
          placeholder="SSH host, e.g. work-laptop"
        />
        <input
          aria-label="Return SSH host"
          value={back}
          onChange={(e) => setBack(e.target.value)}
          className={field}
          placeholder="SSH name of this computer (defaults to hostname)"
        />
        <button
          disabled={busy || !host.trim()}
          className="self-start rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground disabled:opacity-50"
        >
          {busy ? 'Updating…' : 'Pair machine'}
        </button>
        {error && (
          <p role="alert" className="text-sm break-words text-bad">
            {error}
          </p>
        )}
      </form>
    </Section>
  );
}

function DefaultHarness() {
  const [engine, setEngine] = useState<Engine>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const path = '/api/settings/harness';
  const load = () => {
    void request<{ engine: Engine }>(path)
      .then((saved) => {
        setError('');
        setEngine(saved.engine);
      })
      .catch((err) => setError(err.message));
  };
  useEffect(load, []);
  const save = async (value: Engine) => {
    setSaving(true);
    try {
      await request(path, { engine: value });
      setEngine(value);
    } catch (err) {
      alert((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Section title="Default harness" hint="Used for new chats with any bot.">
      {error ? (
        <p role="alert" className="text-sm text-bad">
          {error}{' '}
          <button className="underline" onClick={load}>
            Retry
          </button>
        </p>
      ) : (
        <select
          aria-label="Default harness"
          className={field}
          disabled={!engine || saving}
          value={engine ?? ''}
          onChange={(e) => void save(e.target.value as Engine)}
        >
          {!engine && <option value="">Loading…</option>}
          {Object.entries(ENGINES).map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      )}
    </Section>
  );
}

function Settings() {
  const [engine, setEngine] = useState<Engine>('opencode');
  const { models, setDefault, reload } = useModels(engine);
  const save = (settings: Partial<Defaults>) => void setDefault(settings).catch((err) => alert(err.message));
  const loading = <div className="h-11 animate-pulse rounded-xl bg-muted" />;
  return (
    <div className="h-full overflow-y-auto pt-[env(safe-area-inset-top)]">
      <header className="mx-auto flex h-14 max-w-xl items-center gap-2 px-2 md:px-4">
        <Link to="/" aria-label="Back" className="grid size-10 place-items-center rounded-full hover:bg-muted">
          <ArrowLeft className="size-5" />
        </Link>
        <h1 className="font-semibold">Settings</h1>
      </header>
      <Machines />
      <Section title="Bots" hint="Each bot has its own prompt and its own memory. Pick one when you start a chat.">
        <Bots engine={engine} />
        <DailyMemory />
      </Section>
      <DefaultHarness />
      <div className="mx-auto max-w-xl px-4 pt-4">
        <div role="group" aria-label="Engine settings" className="flex rounded-xl bg-muted p-1">
          {Object.entries(ENGINES).map(([id, name]) => (
            <button
              key={id}
              type="button"
              aria-pressed={engine === id}
              onClick={() => setEngine(id as Engine)}
              className="flex-1 rounded-lg py-2 text-sm font-medium text-muted-foreground aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-sm"
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      <Section title="Default model" hint={`New ${ENGINES[engine]} chats and automations start on this model.`}>
        {models?.error ? (
          <div role="alert" className="text-sm text-bad">
            {models.error}{' '}
            <button type="button" onClick={reload} className="underline">
              Retry
            </button>
          </div>
        ) : models ? (
          <ModelPicker
            models={models.models}
            value={models.default}
            onChange={(id) => save({ defaultModel: id })}
            className="flex w-full items-center gap-2 rounded-xl border border-border bg-card px-3 py-2.5 text-left text-sm [&>span]:flex-1"
          />
        ) : (
          loading
        )}
      </Section>
      {engine === 'opencode' && (
        <Section
          title="Providers"
          hint="Where models come from. Add a key to use a provider's models; it stays on this machine and is never shown again."
        >
          <Providers onChange={reload} />
        </Section>
      )}
      <Section
        title="Dictation"
        hint="Where the mic in the message box gets its words. It runs here, on the machine with the server, so nothing said leaves this computer."
      >
        <Dictation />
      </Section>
      <Section title="Default access" hint="New chats start with this access. Each chat can still switch.">
        {models ? (
          <div role="radiogroup" className="overflow-hidden rounded-xl border border-border bg-card">
            {ACCESS.map((a) => (
              <button
                key={a.id}
                type="button"
                role="radio"
                aria-checked={a.id === models.defaultAccess}
                onClick={() => a.id !== models.defaultAccess && save({ defaultAccess: a.id })}
                className="flex w-full items-center gap-2 border-border px-3 py-2.5 text-left text-sm not-first:border-t hover:bg-muted"
              >
                <span className="flex-1">
                  {a.name}
                  <span className="block text-xs text-muted-foreground">
                    {engine === 'codex' && a.id === 'ask' ? codexAskHint : a.hint}
                  </span>
                </span>
                {a.id === models.defaultAccess && <Check className="size-4 shrink-0" />}
              </button>
            ))}
          </div>
        ) : (
          loading
        )}
      </Section>
    </div>
  );
}

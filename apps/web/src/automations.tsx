// Automations: a message sent to a bot in a fresh chat at set times. Shown as cards in the sidebar's Automations tab,
// each with its latest run, and made or changed in a popup.
import { ACCESS, codexAskHint, type Automation, type Engine, type NewAutomation, type Schedule } from '@acobot/shared';
import { ArrowUpRight, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { clock } from './days';
import { useApp, useBots, useModels } from './store';
import {
  Alert,
  Button,
  Confirm,
  field,
  IconButton,
  input,
  Modal,
  ModalFooter,
  notify,
  Picker,
  Segmented,
  Toggle,
} from './kit';
import { botOptions, engineOptions, ModelPicker, Preview, ReasoningPicker, SpeedPicker, Status } from './ui';

const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WEEKDAYS = [0, 1, 2, 3, 4];
const same = (a: number[], b: number[]) => a.length === b.length && a.every((day) => b.includes(day));

// Days of the week in words: "Weekdays", "Mon, Thu".
function daysOf(days: number[]) {
  if (days.length === 7) return 'Every day';
  if (same(days, WEEKDAYS)) return 'Weekdays';
  if (same(days, [5, 6])) return 'Weekends';
  return days.map((day) => DAYS[day]).join(', ') || 'No day picked';
}

// A time of day in words: "9:00 AM". It is counted in minutes since midnight. Minutes before midnight or after the
// day is over give the time on the day before or after.
const clockOf = (minutes: number) => clock(new Date(2000, 0, 1, 0, minutes).getTime());
const minutesOf = (time: string) => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
};

// The name of a clock that is `utcOffset` minutes ahead of UTC: "UTC", "UTC+7", "UTC-3:30".
export function zoneName(utcOffset: number) {
  if (!utcOffset) return 'UTC';
  const hours = Math.floor(Math.abs(utcOffset) / 60);
  const minutes = Math.abs(utcOffset) % 60;
  return `UTC${utcOffset < 0 ? '-' : '+'}${hours}${minutes ? `:${String(minutes).padStart(2, '0')}` : ''}`;
}

// A schedule in words, on the server's clock: "Weekdays at 9:00 AM UTC".
export const describe = ({ time, days }: Schedule, utcOffset: number) =>
  `${daysOf(days)} at ${clockOf(minutesOf(time))} ${zoneName(utcOffset)}`;

// What goes behind that for a reader whose own clock is another one: " (4:00 PM your time)". Past midnight the days
// move along with the time, and are said too: " (Tue at 3:00 AM your time)". It uses how far apart the two clocks are
// today, so around a change to or from summer time it can be an hour off for a few days. "Next:" is always right.
export function inYourTime({ time, days }: Schedule, utcOffset: number, own = -new Date().getTimezoneOffset()) {
  if (own === utcOffset) return '';
  const theirs = minutesOf(time) + own - utcOffset;
  const daysOn = Math.floor(theirs / (24 * 60));
  const moved = days.map((day) => (day + daysOn + 7) % 7).sort();
  return ` (${same(moved, days) ? '' : `${daysOf(moved)} at `}${clockOf(theirs)} your time)`;
}

// When it runs next, on this device's clock: "Next: Tomorrow, 9:00 AM". "Paused" when it does not.
export function nextLabel(nextAt: number | null, now = Date.now()) {
  if (nextAt === null) return 'Paused';
  const day = (ms: number) => new Date(ms).setHours(0, 0, 0, 0);
  const ahead = Math.round((day(nextAt) - day(now)) / 86_400_000);
  const name =
    ahead === 0
      ? 'Today'
      : ahead === 1
        ? 'Tomorrow'
        : new Date(nextAt).toLocaleDateString([], ahead < 7 ? { weekday: 'long' } : { month: 'short', day: 'numeric' });
  return `Next: ${name}, ${clock(nextAt)}`;
}

// One setting: what it is on the left, the control on the right.
const Setting = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="flex min-h-13 items-center justify-between gap-4 px-4 py-2 text-sm">
    <span className="shrink-0">{label}</span>
    {children}
  </div>
);
const control = `w-56 max-md:w-48 ${input}`;
const picker = `flex items-center gap-2 text-left ${control}`;

// Makes a new automation, or changes `automation`. Esc, Cancel or a tap outside closes it.
function AutomationDialog({ automation, onClose }: { automation?: Automation; onClose: () => void }) {
  const { saveAutomation, deleteAutomation, utcOffset } = useApp();
  const { bots } = useBots();

  const [draft, setDraft] = useState<NewAutomation>(
    () =>
      automation ?? {
        name: '',
        text: '',
        botId: '',
        model: '',
        reasoning: '',
        access: 'full',
        time: '09:00',
        days: WEEKDAYS,
        on: true,
      },
  );
  const { models, reload } = useModels(draft.engine);
  const [saving, setSaving] = useState(false);
  // The first bot and the default model, until others are picked.
  const value = { ...draft, botId: draft.botId || bots[0]?.id || '', model: draft.model || models?.default || '' };
  const selected = models?.models.find((m) => m.id === value.model);
  const set = (change: Partial<NewAutomation>) => setDraft((d) => ({ ...d, ...change }));
  const ready = value.text.trim() && value.days.length && value.time && value.botId && value.model && !saving;
  const [removing, setRemoving] = useState(false);
  const engine = draft.engine ?? 'opencode';
  const hint =
    value.access === 'full'
      ? 'Each run starts and finishes on its own.'
      : engine === 'codex'
        ? codexAskHint
        : 'A run waits for you before commands and edits.';

  return (
    <Modal
      title={automation ? 'Edit automation' : 'New automation'}
      onClose={onClose}
      className="w-[min(34rem,calc(100%-1.5rem))]"
    >
      {(close) => (
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            if (!ready) return;
            setSaving(true);
            saveAutomation(value, automation?.id)
              .then(close, notify)
              .finally(() => setSaving(false));
          }}
        >
          <div className="min-h-0 divide-y divide-border overflow-y-auto">
            <div className="space-y-2 p-4">
              <input
                aria-label="Name"
                placeholder="Name"
                maxLength={60}
                value={value.name}
                onChange={(e) => set({ name: e.target.value })}
                className={`w-full ${input}`}
              />
              <textarea
                aria-label="Message"
                rows={4}
                placeholder="What should the bot do each time?"
                value={value.text}
                onChange={(e) => set({ text: e.target.value })}
                className={`block w-full resize-y py-2 ${field}`}
              />
            </div>
            <div className="space-y-3 p-4">
              <div className="flex items-center justify-between gap-4 text-sm max-md:flex-col max-md:items-stretch">
                Days
                <div role="group" aria-label="Days" className="flex gap-1">
                  {DAYS.map((name, day) => {
                    const on = value.days.includes(day);
                    return (
                      <button
                        key={name}
                        type="button"
                        aria-label={name}
                        aria-pressed={on}
                        onClick={() =>
                          set({ days: on ? value.days.filter((d) => d !== day) : [...value.days, day].sort() })
                        }
                        className="grid h-ctl w-9 place-items-center rounded-md border border-border text-xs text-muted-foreground hover:border-strong hover:text-foreground aria-pressed:border-primary aria-pressed:bg-primary aria-pressed:text-primary-foreground max-md:flex-1"
                      >
                        {name.slice(0, 2)}
                      </button>
                    );
                  })}
                </div>
              </div>
              <label className="flex items-center justify-between gap-4 text-sm">
                Time
                <input
                  type="time"
                  value={value.time}
                  onChange={(e) => set({ time: e.target.value })}
                  className={control}
                />
              </label>
              <p className="text-xs text-muted-foreground">
                {/* The time box can be emptied while typing. */}
                {value.time && `${describe(value, utcOffset)}${inYourTime(value, utcOffset)}. `}
                Skipped if the server is off.
              </p>
            </div>
            <Setting label="Bot">
              <Picker
                label="Bot"
                options={botOptions(bots)}
                value={value.botId}
                onChange={(botId) => set({ botId })}
                className={picker}
                end
              />
            </Setting>
            <Setting label="Engine">
              <Picker
                label="Engine"
                options={engineOptions}
                value={engine}
                onChange={(id) => set({ engine: id as Engine, model: '', reasoning: '', speed: '' })}
                className={picker}
                end
              />
            </Setting>
            {models?.error && (
              <div className="px-4 py-3">
                <Alert retry={reload}>{models.error}</Alert>
              </div>
            )}
            {models && !models.error && (
              <Setting label="Model">
                <ModelPicker
                  models={models.models}
                  value={value.model}
                  onChange={(model) =>
                    set({
                      model,
                      speed: '',
                      // A level the new model does not have goes back to its own default.
                      reasoning: (models.models.find((m) => m.id === model)?.levels ?? []).includes(value.reasoning)
                        ? value.reasoning
                        : '',
                    })
                  }
                  className={picker}
                  end
                />
              </Setting>
            )}
            {!!selected?.levels.length && (
              <Setting label="Reasoning">
                <ReasoningPicker
                  model={selected}
                  value={value.reasoning}
                  onChange={(reasoning) => set({ reasoning })}
                  className={picker}
                  end
                />
              </Setting>
            )}
            {!!selected?.speeds?.length && (
              <Setting label="Speed">
                <SpeedPicker
                  model={selected}
                  value={value.speed ?? ''}
                  onChange={(speed) => set({ speed })}
                  className={picker}
                  end
                />
              </Setting>
            )}
            <div className="space-y-1 pb-3">
              <Setting label="Access">
                <Segmented
                  label="Access"
                  value={value.access}
                  options={ACCESS}
                  onChange={(access) => set({ access })}
                />
              </Setting>
              <p className="px-4 text-xs text-muted-foreground">{hint}</p>
            </div>
          </div>
          <ModalFooter>
            {automation && (
              <IconButton
                icon={Trash2}
                label="Delete automation"
                onClick={() => setRemoving(true)}
                className="mr-auto hover:text-bad!"
              />
            )}
            <Button onClick={close}>Cancel</Button>
            <Button type="submit" tone="primary" disabled={!ready}>
              {automation ? 'Save' : 'Create'}
            </Button>
          </ModalFooter>
          {removing && (
            <Confirm
              title="Delete automation"
              body={`“${automation!.name}” stops running. The chats it started stay.`}
              action="Delete"
              onConfirm={() => deleteAutomation(automation!.id).then(close)}
              onClose={() => setRemoving(false)}
            />
          )}
        </form>
      )}
    </Modal>
  );
}

// One automation: name, schedule and on/off on top, then its latest run, and when it runs next.
function Card({
  automation,
  open,
  onOpen,
  onEdit,
}: {
  automation: Automation;
  open?: string;
  onOpen: (chatId: string) => void;
  onEdit: () => void;
}) {
  const { chats, saveAutomation, runAutomation, utcOffset } = useApp();
  const { bots } = useBots();
  // The run started last, even when an older one was replied to since.
  const runs = chats.filter((c) => c.automationId === automation.id).sort((a, b) => b.createdAt - a.createdAt);
  const last = runs[0];
  const toggle = () => void saveAutomation({ ...automation, on: !automation.on }, automation.id).catch(notify);
  const run = () => void runAutomation(automation.id).then((chat) => onOpen(chat.id), notify);
  const bot = bots.find((b) => b.id === automation.botId)?.name;
  return (
    <section aria-label={automation.name} className="border-b border-border px-4 py-3">
      <div className="flex items-center gap-1">
        <h2 className={`min-w-0 flex-1 truncate text-sm font-medium ${automation.on ? '' : 'text-muted-foreground'}`}>
          {automation.name}
        </h2>
        <IconButton icon={Play} label="Run now" onClick={run} className="size-ctl-sm!" iconClass="size-3.5" />
        <IconButton icon={Pencil} label="Edit" onClick={onEdit} className="size-ctl-sm!" iconClass="size-3.5" />
        <button
          role="switch"
          aria-checked={automation.on}
          aria-label={`${automation.name} on`}
          data-tip={automation.on ? 'Pause' : 'Resume'}
          onClick={toggle}
          className="ml-1 flex h-ctl-sm items-center rounded-full"
        >
          <Toggle on={automation.on} />
        </button>
      </div>
      <p className="text-xs text-muted-foreground">
        {describe(automation, utcOffset)}
        {inYourTime(automation, utcOffset)}
        {bot && ` · ${bot}`}
      </p>
      {automation.on && <p className="text-xs text-muted-foreground">{nextLabel(automation.nextAt)}</p>}
      {last && (
        <button
          onClick={() => onOpen(last.id)}
          aria-current={last.id === open || undefined}
          className="mt-2 -ml-2 flex w-[calc(100%+1rem)] items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-hover aria-[current]:bg-muted"
        >
          <span className="grid h-4 w-3.5 shrink-0 place-items-center">
            {last.status !== 'idle' ? (
              <Status is={last.status} />
            ) : last.unread ? (
              <Status is="unread" />
            ) : (
              <ArrowUpRight className="size-3.5 text-muted-foreground" />
            )}
          </span>
          <span className="line-clamp-2 min-w-0 flex-1">
            <Preview chat={last} />
          </span>
          <span className="shrink-0 text-2xs text-muted-foreground">
            {new Date(last.createdAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}
            {runs.length > 1 && <span className="num block text-right">{runs.length} runs</span>}
          </span>
        </button>
      )}
    </section>
  );
}

// The Automations tab. `open` is the chat on screen, and `onOpen` puts a run on screen.
export function Automations({ open, onOpen }: { open?: string; onOpen: (chatId: string) => void }) {
  const { automations } = useApp();
  // The automation in the popup, as it was when opened, 'new' for one being made, or none.
  const [editing, setEditing] = useState<Automation | 'new'>();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {automations.map((a) => (
        <Card key={a.id} automation={a} open={open} onOpen={onOpen} onEdit={() => setEditing(a)} />
      ))}
      <div className="flex flex-col items-center gap-3 p-4">
        {!automations.length && (
          <p className="pt-10 text-center text-sm text-muted-foreground">
            Send a bot the same message at set times. Each run is a new chat.
          </p>
        )}
        <Button onClick={() => setEditing('new')} className="w-full">
          <Plus className="size-4" /> New automation
        </Button>
      </div>
      {editing && (
        <AutomationDialog automation={editing === 'new' ? undefined : editing} onClose={() => setEditing(undefined)} />
      )}
    </div>
  );
}

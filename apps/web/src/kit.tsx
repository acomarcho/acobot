// The parts every screen is built from: buttons, fields, the popup and what goes in it, dialogs and small signs.
import { Check, ChevronDown, Search, X, type LucideIcon } from 'lucide-react';
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from 'react';

// Something is running. Motion always means that and nothing else.
export const Ring = ({ className = 'size-3.5', label }: { className?: string; label?: string }) => (
  <svg viewBox="0 0 16 16" className={`shrink-0 animate-spin ${className}`} aria-label={label} aria-hidden={!label}>
    <circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" strokeWidth="2" opacity="0.25" />
    <path d="M8 2a6 6 0 0 1 6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

export const Kbd = ({ children }: { children: ReactNode }) => (
  <kbd className="rounded-sm border border-border px-1 font-sans text-2xs text-muted-foreground">{children}</kbd>
);
export const MOD = /Mac|iP(hone|ad)/.test(globalThis.navigator?.platform ?? '') ? '⌘' : 'Ctrl ';

// ---------- Buttons ----------

const TONES = {
  primary: 'bg-primary text-primary-foreground hover:opacity-85',
  outline: 'border border-border hover:border-strong hover:bg-muted',
  ghost: 'text-muted-foreground hover:bg-muted hover:text-foreground',
  danger: 'border border-border text-bad hover:border-bad/50 hover:bg-bad/10',
};
export const Button = ({
  tone = 'outline',
  small,
  className = '',
  ...rest
}: ComponentProps<'button'> & { tone?: keyof typeof TONES; small?: boolean }) => (
  <button
    type="button"
    className={`inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium whitespace-nowrap disabled:pointer-events-none disabled:opacity-40 ${small ? 'h-ctl-sm px-2 text-xs' : 'h-ctl px-3 text-sm'} ${TONES[tone]} ${className}`}
    {...rest}
  />
);

export const iconButton =
  'grid size-ctl shrink-0 place-items-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 aria-pressed:bg-muted aria-pressed:text-foreground has-[+:popover-open]:bg-muted has-[+:popover-open]:text-foreground';
// An icon that says what it does in its tooltip and to a screen reader.
export const IconButton = ({
  icon: Icon,
  label,
  className = '',
  iconClass = 'size-ico',
  ...rest
}: ComponentProps<'button'> & { icon: LucideIcon; label: string; iconClass?: string; 'data-keys'?: string }) => (
  <button type="button" aria-label={label} data-tip={label} className={`${iconButton} ${className}`} {...rest}>
    <Icon className={iconClass} />
  </button>
);

export const Toggle = ({ on }: { on: boolean }) => (
  <span className={`flex h-5 w-8 shrink-0 items-center rounded-full p-0.5 ${on ? 'bg-primary' : 'bg-strong'}`}>
    <span
      className={`size-4 rounded-full ${on ? 'translate-x-3 bg-primary-foreground' : 'bg-white dark:bg-background'}`}
    />
  </span>
);

// A few choices side by side, all visible.
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value?: T;
  options: { id: T; name: string; icon?: LucideIcon; tip?: string }[];
  onChange: (id: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex shrink-0 rounded-md border border-border p-0.5">
      {options.map(({ id, name, icon: Icon, tip }) => (
        <button
          key={id}
          type="button"
          role="radio"
          aria-checked={id === value}
          data-tip={tip}
          onClick={() => id !== value && onChange(id)}
          className="flex h-[calc(var(--spacing-ctl)-6px)] flex-1 items-center justify-center gap-1.5 rounded-sm px-2.5 text-sm whitespace-nowrap text-muted-foreground hover:text-foreground aria-checked:bg-muted aria-checked:text-foreground"
        >
          {Icon && <Icon className="size-3.5" />}
          {name}
        </button>
      ))}
    </div>
  );
}

// ---------- Fields ----------

export const field =
  'min-w-0 rounded-md border border-border bg-background px-2.5 text-sm placeholder:text-muted-foreground hover:border-strong focus:border-muted-foreground max-md:text-base';
export const input = `h-ctl ${field}`;

export const Alert = ({ children, retry }: { children: ReactNode; retry?: () => void }) => (
  <p role="alert" className="text-sm break-words text-bad">
    {children}
    {retry && (
      <button type="button" className="ml-1.5 underline underline-offset-2" onClick={retry}>
        Retry
      </button>
    )}
  </p>
);

// ---------- Popup ----------

const phone = () => matchMedia('(max-width: 767px)').matches;
const Close = createContext(() => {});
const useClose = () => useContext(Close);

// What a button opens: a panel beside it, or a sheet from the bottom on a phone. The button names it with
// `popoverTarget`. The browser draws it over everything, so no box can clip it, and closes it on Escape or a press
// elsewhere. It is empty while closed.
export function Popup({
  id,
  end,
  className = 'md:w-64',
  children,
}: {
  id: string;
  end?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    if (!open) return;
    const el = ref.current!;
    const button = document.querySelector(`[popovertarget="${id}"]`)!;
    let at = button.getBoundingClientRect();
    const place = () => {
      el.removeAttribute('style');
      if (phone()) return;
      at = button.getBoundingClientRect();
      const above = at.top - 14;
      const below = innerHeight - at.bottom - 14;
      const up = el.offsetHeight > below && above > below;
      const left = end ? at.right - el.offsetWidth : at.left;
      el.style.maxHeight = Math.min(400, up ? above : below) + 'px';
      el.style.left = Math.max(8, Math.min(left, innerWidth - el.offsetWidth - 8)) + 'px';
      // Held at the edge next to the button, so a list that gets shorter while searching stays there.
      if (up) el.style.bottom = innerHeight - at.top + 6 + 'px';
      else el.style.top = at.bottom + 6 + 'px';
    };
    // Placing it again takes its list back to the top, so only when its button moved, not each time a reply grows.
    const moved = () => {
      const now = button.getBoundingClientRect();
      if (now.top !== at.top || now.left !== at.left) place();
    };
    // The browser shows it right after this runs, still before anything is painted.
    const frame = requestAnimationFrame(() => {
      place();
      el.querySelector('[data-current=true]')?.scrollIntoView({ block: 'nearest' });
      // Not the search box on a touch screen: its keyboard would cover the list.
      const first = matchMedia('(pointer: coarse)').matches ? '[data-focus]' : 'input, [data-focus]';
      (el.querySelector<HTMLElement>(first) ?? el).focus();
    });
    addEventListener('resize', place);
    addEventListener('scroll', moved, true);
    return () => {
      cancelAnimationFrame(frame);
      removeEventListener('resize', place);
      removeEventListener('scroll', moved, true);
    };
  }, [open, id, end]);
  return (
    <div
      ref={ref}
      id={id}
      popover="auto"
      tabIndex={-1}
      onBeforeToggle={(e) => e.target === e.currentTarget && setOpen(e.newState === 'open')}
      className={`fixed inset-x-0 top-auto bottom-0 m-0 max-h-[80dvh] w-full max-w-none flex-col overflow-hidden rounded-t-2xl border border-border bg-card pb-[env(safe-area-inset-bottom)] text-left text-foreground shadow-float backdrop:bg-black/50 open:flex max-md:border-x-0 max-md:border-b-0 md:inset-auto md:rounded-lg md:pb-0 md:backdrop:bg-transparent ${className}`}
    >
      {open && <Close.Provider value={() => ref.current?.hidePopover()}>{children}</Close.Provider>}
    </div>
  );
}

const row =
  'flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left text-sm data-[current=true]:bg-muted disabled:opacity-40 md:py-1.5';
const heading = 'px-2 pt-2 pb-1 text-xs text-muted-foreground';

export type Option = {
  id: string;
  name: string;
  hint?: string;
  group?: string;
  icon?: ReactNode;
  disabled?: boolean;
};

function Options({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: Option[];
  value: string;
  onChange: (id: string) => void;
}) {
  const close = useClose();
  const id = useId();
  const searchable = options.length > 8;
  const list = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState('');
  // The lit row, moved with the arrow keys. It opens on the current choice.
  const [at, setAt] = useState(() =>
    Math.max(
      0,
      options.findIndex((o) => o.id === value),
    ),
  );
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const found = options.filter((o) => words.every((w) => `${o.name} ${o.id}`.toLowerCase().includes(w)));
  // A block body on purpose: newer browsers return a Promise from scrollIntoView, and React would call it later.
  useEffect(() => {
    list.current?.querySelector('[data-current=true]')?.scrollIntoView({ block: 'nearest' });
  }, [at]);
  const pick = (option?: Option) => {
    if (!option || option.disabled) return;
    close();
    if (option.id !== value) onChange(option.id);
  };
  // Enter is taken here too, so it never sends the message the picker sits under.
  const onKeyDown = (event: KeyboardEvent) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    // A letter goes to the next choice that starts with it. A long list has a search box for that.
    if (!searchable && /^\S$/.test(event.key) && !event.ctrlKey && !event.metaKey) {
      const starts = (o: Option) => o.name.toLowerCase().startsWith(event.key.toLowerCase());
      const next = options.findIndex((o, i) => i > at && starts(o));
      const to = next < 0 ? options.findIndex(starts) : next;
      if (to >= 0) setAt(to);
      return;
    }
    if (event.nativeEvent.isComposing || (!step && event.key !== 'Enter')) return;
    event.preventDefault();
    if (step) setAt(Math.max(0, Math.min(at + step, found.length - 1)));
    else pick(found[at]);
  };
  return (
    <div onKeyDown={onKeyDown} className="flex min-h-0 flex-col">
      {searchable && (
        <label className="flex h-11 shrink-0 items-center gap-2.5 border-b border-border px-3 text-muted-foreground md:h-10">
          <Search className="size-4 shrink-0" />
          <input
            value={q}
            onChange={(e) => (setQ(e.target.value), setAt(0))}
            placeholder={label}
            role="combobox"
            aria-label={`Search: ${label}`}
            aria-expanded
            aria-controls={id}
            aria-activedescendant={found.length ? id + at : undefined}
            className="w-full bg-transparent text-base text-foreground placeholder:text-muted-foreground md:text-sm"
          />
        </label>
      )}
      <div
        ref={list}
        id={id}
        role="listbox"
        aria-label={label}
        aria-activedescendant={found.length ? id + at : undefined}
        tabIndex={-1}
        data-focus
        className="min-h-0 flex-1 overflow-y-auto p-1"
      >
        {found.map((o, i) => (
          <div key={o.id}>
            {o.group && o.group !== found[i - 1]?.group && <p className={heading}>{o.group}</p>}
            <button
              type="button"
              id={id + i}
              role="option"
              tabIndex={-1}
              aria-selected={o.id === value}
              data-current={i === at}
              disabled={o.disabled}
              onClick={() => pick(o)}
              onMouseMove={() => i !== at && setAt(i)}
              className={row}
            >
              {o.icon}
              <span className="min-w-0 flex-1">
                <span className="block truncate">{o.name}</span>
                {o.hint && <span className="block text-xs text-muted-foreground">{o.hint}</span>}
              </span>
              {o.id === value && <Check className="size-4 shrink-0" />}
            </button>
          </div>
        ))}
        {!found.length && <p className="px-2 py-6 text-center text-sm text-muted-foreground">Nothing found</p>}
      </div>
    </div>
  );
}

// The control a picker shows. `pill` sits in the message box, `field` in a form.
export const pill =
  'flex h-ctl-sm min-w-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-50 has-[+:popover-open]:bg-muted has-[+:popover-open]:text-foreground';
export const select = `flex items-center gap-2 ${input} text-left disabled:opacity-50`;

// A button that shows the current choice and opens the list of the others.
export function Picker({
  label,
  options,
  value,
  onChange,
  children,
  className = select,
  popup,
  end,
  disabled,
}: {
  label: string;
  options: Option[];
  value: string;
  onChange: (id: string) => void;
  // What the button shows instead of the choice's name.
  children?: ReactNode;
  className?: string;
  popup?: string;
  end?: boolean;
  disabled?: boolean;
}) {
  const id = useId();
  const chosen = options.find((o) => o.id === value);
  return (
    <>
      <button
        type="button"
        aria-label={`${label}: ${chosen?.name ?? value}`}
        aria-haspopup="listbox"
        data-tip={className.includes(pill) ? label : undefined}
        popoverTarget={id}
        disabled={disabled}
        className={className}
      >
        {children ?? (
          <>
            {chosen?.icon}
            <span className="min-w-0 flex-1 truncate">{chosen?.name ?? value}</span>
          </>
        )}
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </button>
      <Popup id={id} end={end} className={popup}>
        <Options label={label} options={options} value={value} onChange={onChange} />
      </Popup>
    </>
  );
}

// Things to do, behind one icon.
export function Menu({
  label,
  icon,
  items,
  className,
}: {
  label: string;
  icon: LucideIcon;
  items: { name: string; icon: LucideIcon; run: () => void; danger?: boolean; className?: string }[];
  className?: string;
}) {
  const id = useId();
  return (
    <>
      <IconButton icon={icon} label={label} aria-haspopup="menu" popoverTarget={id} className={className} />
      <Popup id={id} end className="md:w-48">
        <MenuItems items={items} />
      </Popup>
    </>
  );
}
function MenuItems({ items }: { items: Parameters<typeof Menu>[0]['items'] }) {
  const close = useClose();
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const all = [...event.currentTarget.querySelectorAll('button')].filter((x) => x.offsetParent);
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    // From none of them, up starts at the last one.
    all.at((at < 0 && step < 0 ? step : at + step) % all.length)?.focus();
  };
  return (
    <div role="menu" tabIndex={-1} data-focus onKeyDown={onKeyDown} className="p-1">
      {items.map(({ name, icon: Icon, run, danger, className = '' }) => (
        <button
          key={name}
          type="button"
          role="menuitem"
          onClick={() => (close(), run())}
          className={`${row} hover:bg-muted focus-visible:bg-muted ${danger ? 'text-bad' : ''} ${className}`}
        >
          <Icon className={`size-4 shrink-0 ${danger ? '' : 'text-muted-foreground'}`} />
          {name}
        </button>
      ))}
    </div>
  );
}

// ---------- Dialogs ----------

// Esc, a press outside or the X closes it. `children` gets the way to close it.
export function Modal({
  title,
  onClose,
  className = 'w-[min(26rem,calc(100%-2rem))]',
  children,
}: {
  title: string;
  onClose: () => void;
  className?: string;
  children: (close: () => void) => ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  // Straight to what is asked for. The browser would pick the X, the first thing in it.
  useLayoutEffect(() => {
    ref.current!.showModal();
    ref.current!.querySelector<HTMLElement>('form input, form textarea, footer button')?.focus();
  }, []);
  const close = () => ref.current?.close();
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onClose={(e) => e.target === ref.current && onClose()}
      onClick={(e) => e.target === ref.current && close()}
      className={`m-auto max-h-[calc(100dvh-2rem)] flex-col overflow-hidden rounded-lg border border-border bg-card text-base text-foreground shadow-float backdrop:bg-black/60 open:flex ${className}`}
    >
      <header className="flex h-bar shrink-0 items-center border-b border-border pr-2 pl-4">
        <h2 className="flex-1 truncate text-sm font-medium">{title}</h2>
        <IconButton icon={X} label="Close" data-tip={undefined} onClick={close} />
      </header>
      {children(close)}
    </dialog>
  );
}
export const ModalFooter = ({ children }: { children: ReactNode }) => (
  <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-border px-4 py-3">{children}</footer>
);

// Asks before something is gone for good. An error stays in the dialog, so it can be tried again.
export function Confirm({
  title,
  body,
  action,
  onConfirm,
  onClose,
}: {
  title: string;
  body: string;
  action: string;
  onConfirm: () => Promise<unknown>;
  onClose: () => void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={title} onClose={onClose}>
      {(close) => (
        <>
          <div className="space-y-2 p-4">
            <p className="text-sm break-words text-muted-foreground">{body}</p>
            {error && <Alert>{error}</Alert>}
          </div>
          <ModalFooter>
            <Button onClick={close}>Cancel</Button>
            <Button
              tone="danger"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                onConfirm()
                  .then(close, (err: Error) => setError(err.message))
                  .finally(() => setBusy(false));
              }}
            >
              {action}
            </Button>
          </ModalFooter>
        </>
      )}
    </Modal>
  );
}

// Says what went wrong without stopping the page. It goes after a while, or with a press. Inside an open dialog,
// everything outside of it cannot be pressed or read out, so it goes in there.
export function notify(error: unknown) {
  const el = document.createElement('div');
  el.popover = 'manual';
  el.role = 'alert';
  el.textContent = error instanceof Error ? error.message : String(error);
  el.className =
    'fixed inset-x-0 top-15 bottom-auto mx-auto w-max max-w-[min(28rem,calc(100vw-2rem))] cursor-pointer rounded-lg border border-border border-l-2 border-l-bad bg-card px-4 py-3 text-sm wrap-anywhere text-foreground shadow-float';
  ([...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body).append(el);
  el.showPopover();
  el.onclick = () => el.remove();
  setTimeout(() => el.remove(), 8000);
}

// Shows the chats and groups of some machines only. With none picked every machine shows, also one paired later.
import type { Machine } from '@acobot/shared';
import { Check, Layers, ListFilter, Monitor } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { iconButton, menuKeys, pill, Popup, row } from './kit';

const KEY = 'acobot-machines';

// This machine has no id of its own, so it is ''. Picking every machine is the same as picking none.
export function toggleMachine(picked: string[], id: string, machines: Machine[]) {
  const next = picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id];
  return next.length > machines.length ? [] : next;
}
// One that is not paired any more is not in the menu, so it could never be unpicked.
export const stillPaired = (picked: string[], machines: Machine[]) =>
  machines.length ? picked.filter((id) => !id || machines.some((m) => m.id === id)) : [];

// Remembered on this device.
export function useMachineFilter(machines: Machine[]) {
  const [saved, setSaved] = useState<string[]>(() => JSON.parse(localStorage.getItem(KEY) ?? '[]'));
  const picked = useMemo(() => stillPaired(saved, machines), [saved, machines]);
  const setPicked = (next: string[]) => {
    setSaved(next);
    localStorage.setItem(KEY, JSON.stringify(next));
  };
  return { picked, setPicked };
}

// An icon while everything shows. With a filter on, it says which machine, or how many.
export function MachineFilter({
  machines,
  connected,
  picked,
  onChange,
}: {
  machines: Machine[];
  connected: string[];
  picked: string[];
  onChange: (picked: string[]) => void;
}) {
  const id = useId();
  const all = [{ id: '', host: 'This machine' }, ...machines];
  const names = all.filter((m) => picked.includes(m.id)).map((m) => m.host);
  const on = names.length > 0;
  const label = on ? `Machines: ${names.join(', ')}` : 'Filter by machine';
  const item = `${row} hover:bg-muted focus-visible:bg-muted`;
  const check = (checked: boolean) => <Check className={`size-4 shrink-0 ${checked ? '' : 'invisible'}`} />;
  return (
    <>
      <button
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        data-tip={label}
        popoverTarget={id}
        className={on ? `${pill} bg-muted text-foreground!` : iconButton}
      >
        {on ? (
          <>
            <Monitor className="size-3.5 shrink-0" />
            <span className="num truncate">{names.length === 1 ? names[0] : names.length}</span>
          </>
        ) : (
          <ListFilter className="size-ico" />
        )}
      </button>
      {/* It stays open, so several can be picked. */}
      <Popup id={id} end className="md:w-56">
        <div
          role="menu"
          aria-label="Machines"
          tabIndex={-1}
          data-focus
          onKeyDown={menuKeys}
          className="overflow-y-auto p-1"
        >
          <button type="button" role="menuitemradio" aria-checked={!on} onClick={() => onChange([])} className={item}>
            <Layers className="size-4 shrink-0 text-muted-foreground" />
            <span className="flex-1">All machines</span>
            {check(!on)}
          </button>
          <div role="separator" className="-mx-1 my-1 border-t border-border" />
          {all.map((m) => (
            <button
              key={m.id}
              type="button"
              role="menuitemcheckbox"
              aria-checked={picked.includes(m.id)}
              onClick={() => onChange(toggleMachine(picked, m.id, machines))}
              className={item}
            >
              <Monitor className="size-4 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{m.host}</span>
              {m.id && !connected.includes(m.id) && <span className="text-xs text-muted-foreground">Offline</span>}
              {check(picked.includes(m.id))}
            </button>
          ))}
        </div>
      </Popup>
    </>
  );
}

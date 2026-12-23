// One tooltip for the app. It names a button that is only an icon (`data-tip`, with its keys in `data-keys`), and
// shows the whole of a label that is cut off, also inside scrolling lists and dialogs. It is there at once.
const CLIPPED = '.truncate, .line-clamp-2';
const clipped = (el: HTMLElement) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight;

export function hoverText() {
  const tip = document.createElement('div');
  tip.popover = 'manual';
  tip.role = 'tooltip';
  tip.className =
    'pointer-events-none fixed inset-auto m-0 w-max max-h-[calc(100dvh-1rem)] max-w-[min(24rem,100vw-1rem)] rounded-md border border-border bg-card px-2 py-1 text-xs wrap-anywhere text-foreground shadow-float';
  document.body.append(tip);
  let label: HTMLElement | null = null;
  // Where the last press was. A button that turns up under a pointer that did not move since needs no name yet.
  let pressed = '';

  // Keep clicks going to the label, even when the text is taller than the window.
  function wheel(event: WheelEvent) {
    if (event.ctrlKey) return;
    const before = tip.scrollTop;
    tip.scrollTop += event.deltaY;
    if (tip.scrollTop !== before) event.preventDefault();
  }

  function hide() {
    label?.removeEventListener('wheel', wheel);
    label = null;
    tip.hidePopover();
  }

  function show(label: HTMLElement) {
    const name = label.dataset.tip;
    tip.textContent = name ?? label.innerText;
    if (name && label.dataset.keys) {
      const keys = document.createElement('kbd');
      keys.className = 'ml-2 font-sans text-muted-foreground';
      keys.textContent = label.dataset.keys;
      tip.append(keys);
    }
    // Shown again, so it is above a dialog or popup that opened since.
    tip.showPopover();
    tip.scrollTop = 0;
    if (tip.scrollHeight > tip.clientHeight) label.addEventListener('wheel', wheel);
    const box = label.getBoundingClientRect();
    // A name is centered on its button. A longer version of a label starts where the label does.
    const start = name ? box.left + (box.width - tip.offsetWidth) / 2 : box.left;
    const left = Math.min(start, innerWidth - tip.offsetWidth - 8);
    const above = box.top - tip.offsetHeight - 6;
    const below = Math.min(box.bottom + 6, innerHeight - tip.offsetHeight - 8);
    tip.style.left = Math.max(8, left) + 'px';
    tip.style.top = (above >= 8 ? above : Math.max(8, below)) + 'px';
  }

  function find(target: Element) {
    const text = target.closest<HTMLElement>(CLIPPED);
    return text && clipped(text) ? text : target.closest<HTMLElement>('[data-tip]');
  }

  function turn(next: HTMLElement | null) {
    if (next === label) return;
    hide();
    label = next;
    if (label) show(label);
  }

  function over(event: PointerEvent) {
    if (event.pointerType === 'touch' || !(event.target instanceof Element)) return;
    if (pressed !== `${event.clientX},${event.clientY}`) turn(find(event.target));
  }

  function out(event: PointerEvent) {
    if (label && !(event.relatedTarget instanceof Node && label.contains(event.relatedTarget))) hide();
  }

  function press(event: PointerEvent) {
    pressed = `${event.clientX},${event.clientY}`;
    hide();
  }

  // The keyboard gets names too, once it lands on a button. A frame later, because the browser moves the focus while
  // it opens or closes a popup, and refuses to show another one in the middle of that.
  function focus({ target }: FocusEvent) {
    if (!(target instanceof HTMLElement) || !target.dataset.tip) return;
    requestAnimationFrame(() => target === document.activeElement && target.matches(':focus-visible') && turn(target));
  }

  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true };
  document.addEventListener('pointerover', over, options);
  document.addEventListener('pointerout', out, options);
  document.addEventListener('pointerdown', press, options);
  document.addEventListener('keydown', hide, options);
  document.addEventListener('focusin', focus, options);
  document.addEventListener('focusout', hide, options);
  document.addEventListener(
    'scroll',
    (event) => {
      if (event.target !== tip) hide();
    },
    options,
  );
  window.addEventListener('resize', hide, options);
  window.addEventListener('blur', hide, options);
  return () => {
    controller.abort();
    hide();
    tip.remove();
  };
}

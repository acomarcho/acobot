// One tooltip for the app, including labels inside scrolling lists and modal dialogs.
export function hoverText() {
  const tip = document.createElement('div');
  tip.popover = 'manual';
  tip.role = 'tooltip';
  tip.className =
    'pointer-events-none fixed inset-auto m-0 w-max max-h-[calc(100dvh-1rem)] max-w-[min(24rem,100vw-1rem)] rounded-lg border border-border bg-card px-3 py-2 text-[13px] leading-5 wrap-anywhere text-foreground shadow-lg';
  document.body.append(tip);
  let timer = 0;
  let label: HTMLElement | null = null;

  // Keep clicks going to the label, even when the text is taller than the window.
  function wheel(event: WheelEvent) {
    if (event.ctrlKey) return;
    const before = tip.scrollTop;
    tip.scrollTop += event.deltaY;
    if (tip.scrollTop !== before) event.preventDefault();
  }

  function hide() {
    label?.removeEventListener('wheel', wheel);
    clearTimeout(timer);
    label = null;
    tip.hidePopover();
  }

  function show() {
    if (!label?.isConnected || (label.scrollWidth <= label.clientWidth && label.scrollHeight <= label.clientHeight))
      return;
    tip.textContent = label.innerText;
    tip.showPopover();
    tip.scrollTop = 0;
    if (tip.scrollHeight > tip.clientHeight) label.addEventListener('wheel', wheel);
    const box = label.getBoundingClientRect();
    const left = Math.min(box.left, innerWidth - tip.offsetWidth - 8);
    const above = box.top - tip.offsetHeight - 6;
    const below = Math.min(box.bottom + 6, innerHeight - tip.offsetHeight - 8);
    tip.style.left = Math.max(8, left) + 'px';
    tip.style.top = (above >= 8 ? above : Math.max(8, below)) + 'px';
  }

  function over(event: PointerEvent) {
    if (event.pointerType === 'touch' || !(event.target instanceof Element)) return;
    const next = event.target.closest<HTMLElement>('.truncate, .line-clamp-2');
    if (next === label) return;
    hide();
    label = next;
    if (label) timer = window.setTimeout(show, 350);
  }

  function out(event: PointerEvent) {
    if (label && !(event.relatedTarget instanceof Node && label.contains(event.relatedTarget))) hide();
  }

  const controller = new AbortController();
  const options = { signal: controller.signal, capture: true };
  document.addEventListener('pointerover', over, options);
  document.addEventListener('pointerout', out, options);
  document.addEventListener('pointerdown', hide, options);
  document.addEventListener('keydown', hide, options);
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

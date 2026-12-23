// Whether someone is at this page. A chat left open on a computer nobody sits at still has to reach the phone.
export const IDLE_MS = 60_000;
const SIGNS = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchmove'];

// Calls `change` when the page is left (hidden, or a minute without a touch, key or mouse) and when someone is back.
export function watchAway(change: (away: boolean) => void) {
  let seen = Date.now();
  let away = false;
  const check = () => {
    const next = document.hidden || Date.now() - seen >= IDLE_MS;
    if (next !== away) change((away = next));
  };
  const back = () => {
    seen = Date.now();
    if (away) check();
  };
  const shown = () => (document.hidden ? check() : back());
  const timer = setInterval(check, 5000);
  document.addEventListener('visibilitychange', shown);
  for (const sign of SIGNS) document.addEventListener(sign, back, { passive: true, capture: true });
  check();
  return () => {
    clearInterval(timer);
    document.removeEventListener('visibilitychange', shown);
    for (const sign of SIGNS) document.removeEventListener(sign, back, { capture: true });
  };
}

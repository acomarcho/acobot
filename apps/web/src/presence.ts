// Tells the server when someone is at this page, so a chat they are looking at does not notify their phone.
const EVERY_MS = 5000;
const SIGNS = ['pointermove', 'pointerdown', 'keydown', 'wheel', 'touchmove'];

// Calls `report` with how long ago the page was last touched, a few seconds after a touch at most, and with null when
// it is hidden. `flush` does so right away when there is a touch to report, or `always`.
export function watchTouch(report: (ago: number | null) => void) {
  // Opening the page counts.
  let touched = Date.now();
  let reported = 0;
  const send = () => report(Date.now() - (reported = touched));
  const flush = (always = false) => {
    if (!document.hidden && (always || touched > reported)) send();
  };
  const touch = () => void (touched = Date.now());
  const shown = () => {
    if (!document.hidden) return (touch(), flush());
    // What they did just before they left counts too.
    if (touched > reported) send();
    report(null);
  };
  const timer = setInterval(flush, EVERY_MS);
  document.addEventListener('visibilitychange', shown);
  for (const sign of SIGNS) document.addEventListener(sign, touch, { passive: true, capture: true });
  return {
    flush,
    stop() {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', shown);
      for (const sign of SIGNS) document.removeEventListener(sign, touch, { capture: true });
    },
  };
}

// Keeps a socket to the server open. A phone often loses its way to the server without being told: the socket then
// looks open for minutes while nothing arrives. So this asks for a sign of life when it has been quiet, and at once
// when the phone comes back to the app or changes network.
import { PING, PONG } from '@acobot/shared';

const OPEN_MS = 6000;
const QUIET_MS = 15000;
const ANSWER_MS = 5000;
// Someone just came back and is looking at old news. Being wrong only costs a new connection.
const WAKE_ANSWER_MS = 3000;
const RETRY_MS = 1000;
const RETRY_MAX_MS = 10000;

// Calls `receive` with each message and `lost` each time a connection failed. Gives back a way to stop.
export function keepSocket(url: string, receive: (data: string, ws: WebSocket) => void, lost: () => void) {
  let ws: WebSocket;
  // There is always exactly one thing to wait for.
  let state: 'opening' | 'quiet' | 'asked' | 'retry';
  let timer: ReturnType<typeof setTimeout>;
  let started = 0;
  let delay = RETRY_MS;
  const wait = (next: typeof state, ms: number, then: () => void) => {
    clearTimeout(timer);
    state = next;
    timer = setTimeout(then, ms);
  };
  const drop = () => {
    ws.onopen = ws.onmessage = ws.onclose = null;
    ws.close();
  };
  const heard = () => wait('quiet', QUIET_MS, () => ask(ANSWER_MS));
  const ask = (ms: number) => {
    if (document.hidden) return heard();
    ws.send(PING);
    wait('asked', ms, fail);
  };
  const fail = () => {
    drop();
    // The time the failed try took counts, so a slow failure is followed by a new try right away.
    wait('retry', Math.max(0, started + delay - Date.now()), connect);
    delay = Math.min(delay * 2, RETRY_MAX_MS);
    lost();
  };
  const connect = () => {
    started = Date.now();
    ws = new WebSocket(url);
    wait('opening', OPEN_MS, fail);
    ws.onopen = heard;
    ws.onmessage = ({ data }) => {
      delay = RETRY_MS;
      heard();
      if (data !== PONG) receive(data, ws);
    };
    ws.onclose = fail;
  };
  const wake = () => {
    if (document.hidden) return;
    if (state === 'quiet') ask(WAKE_ANSWER_MS);
    // One phone event rarely comes alone. A try that only just began gets its chance.
    else if (state === 'retry' || (state === 'opening' && Date.now() - started > 1500)) {
      drop();
      delay = RETRY_MS;
      connect();
    }
  };
  const network = (navigator as Navigator & { connection?: EventTarget }).connection;
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  network?.addEventListener('change', wake);
  connect();
  return () => {
    clearTimeout(timer);
    drop();
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('online', wake);
    network?.removeEventListener('change', wake);
  };
}

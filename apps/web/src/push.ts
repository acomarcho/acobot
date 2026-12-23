// Notifications on this device. The server sends them, public/sw.js shows them.
import { useEffect, useState } from 'react';
import { notify } from './kit';
import { request } from './store';

const apple = () =>
  /iP(hone|ad|od)/.test(navigator.userAgent) ||
  // An iPad says it is a Mac.
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

// Why this browser cannot notify right now, or undefined when it can.
export function obstacle() {
  if (!isSecureContext) return 'Needs acobot open over HTTPS';
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window))
    return apple() ? 'Add acobot to your Home Screen and open it there' : 'This browser cannot do this';
  if (Notification.permission === 'denied') return 'Blocked in this device’s settings for acobot';
}

// Asks the server to notify this browser. For one it already knows this only checks that it does.
const register = (subscription: PushSubscription) => request('/api/push', subscription);
const current = async () => (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();

async function enable() {
  // First of all, since iOS only asks as part of a press.
  if ((await Notification.requestPermission()) !== 'granted') return false;
  await navigator.serviceWorker.register('/sw.js');
  const { pushManager } = await navigator.serviceWorker.ready;
  // One the server refused, or made for a key it no longer has.
  await (await pushManager.getSubscription())?.unsubscribe();
  const { key } = await request<{ key: string }>('/api/push');
  await register(await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }));
  return true;
}

async function disable() {
  const subscription = await current();
  if (!subscription) return;
  await request('/api/push/delete', { endpoint: subscription.endpoint });
  await subscription.unsubscribe();
}

// `on` is undefined while it is being found out or changed.
export function usePush() {
  const [on, setOn] = useState<boolean>();
  const [why, setWhy] = useState(obstacle);
  useEffect(() => {
    if (why) return;
    current()
      .then(async (subscription) => !!subscription && !!(await register(subscription)))
      .then(setOn, () => setOn(false));
  }, [why]);
  const toggle = () => {
    setOn(undefined);
    (on ? disable().then(() => false) : enable())
      .then(setOn, (err: Error) => (notify(err), setOn(!!on)))
      .finally(() => setWhy(obstacle));
  };
  return { on, why, toggle };
}

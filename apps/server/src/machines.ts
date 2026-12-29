import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { createAdaptorServer, upgradeWebSocket, type HttpBindings } from '@hono/node-server';
import type { Hono } from 'hono';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import { PING, PONG, type Access, type Machine } from '@acobot/shared';

// SSH is both the pairing authority and the transport. No bearer tokens or extra TCP listeners.
// Each direction uses the account's existing SSH alias and a private pair of Unix sockets.
const alias = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._@-]{0,100}$/, 'Enter an SSH host alias.');
const peer = z.object({ id: z.uuid(), host: alias, dir: z.string().regex(/^\/[\w./-]+$/) });
type Peer = z.infer<typeof peer>;
const ssh = [
  '-T',
  '-S',
  'none',
  '-oForwardAgent=no',
  '-oBatchMode=yes',
  '-oStrictHostKeyChecking=yes',
  '-oConnectTimeout=6',
  '-oServerAliveInterval=5',
  '-oServerAliveCountMax=2',
];
const socket = (dir: string, id: string, side = 'in') => join(dir, `${side}-${id}`);
export type Bindings = HttpBindings & { peer?: string; control?: boolean };
type App = Hono<{ Bindings: Bindings }>;

function listen(path: string, app: App, extra: Pick<Bindings, 'peer' | 'control'>) {
  const wss = new WebSocketServer({ noServer: true });
  const server = createAdaptorServer({
    fetch: (req, env) => app.fetch(req, Object.assign(env, extra)),
    websocket: { server: wss },
  });
  rmSync(path, { force: true });
  server.on('error', (err) => console.error('Acobot machine link unavailable:', err.message));
  server.listen(path);
  return () => {
    for (const ws of wss.clients) ws.terminate();
    server.close();
    if ('closeAllConnections' in server) server.closeAllConnections();
  };
}

// Only the chat surface goes through a link. Never pass cookies, admin routes or another link.
export function allowed(path: string, method: string) {
  if (/%2f|%5c|%2e|\\|\.\./i.test(path)) return false;
  return (
    (method === 'GET' &&
      /^\/(?:ws|api\/(?:models|bots|commands|health|search|history|chats|automations|threads\/[^/]+|shown|(?:files|artifacts)\/[^/]+|chats\/[^/]+\/(?:items|activity|markers|tools\/[^/]+|jobs\/[^/]+\/output)))$/.test(
        path,
      )) ||
    (method === 'POST' &&
      /^\/api\/(?:files|automations|groups\/[^/]+|artifacts\/[^/]+\/(?:send|comments(?:\/[^/]+\/delete)?)|threads(?:\/[^/]+\/(?:messages|stop|rename|delete|wake))?|chats(?:\/[^/]+\/(?:messages|access|model|reasoning|stop|pin|rename|title|delete|asks\/[^/]+|forms\/[^/]+|jobs\/[^/]+\/cancel))?)$/.test(
        path,
      )) ||
    // Not the web app's POST routes, which do not check access.
    ((method === 'PATCH' || method === 'DELETE') && /^\/api\/automations\/[^/]+$/.test(path))
  );
}

function forward(path: string, req: Request) {
  const url = new URL(req.url);
  const headers: Record<string, string> = { host: 'localhost' };
  for (const key of ['content-type', 'content-length', 'x-file-name', 'x-acobot-access']) {
    const value = req.headers.get(key);
    if (value) headers[key] = value;
  }
  return new Promise<Response>((resolve, reject) => {
    const upstream = request(
      {
        socketPath: path,
        path: url.pathname + url.search,
        method: req.method,
        headers,
        signal: req.signal,
        agent: false,
      },
      (res) => {
        const out = new Headers();
        for (const key of [
          'content-type',
          'content-length',
          'content-disposition',
          'content-security-policy',
          'x-content-type-options',
          'cache-control',
        ]) {
          const value = res.headers[key];
          if (typeof value === 'string') out.set(key, value);
        }
        resolve(new Response(Readable.toWeb(res) as ReadableStream, { status: res.statusCode, headers: out }));
      },
    );
    upstream.on('error', () =>
      reject(
        new Error(
          req.method === 'GET' ? 'Machine unavailable.' : 'Delivery unknown. Check the machine before retrying.',
        ),
      ),
    );
    upstream.setTimeout(60000, () => upstream.destroy());
    if (req.body)
      Readable.fromWeb(req.body)
        .on('error', () => upstream.destroy())
        .pipe(upstream);
    else upstream.end();
  });
}

function tunnel(host: string, local: string, remote: string, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout>;
  function connect() {
    rmSync(local, { force: true });
    const child = spawn('ssh', [...ssh, '-N', '-oExitOnForwardFailure=yes', '-L', `${local}:${remote}`, host], {
      signal,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.once('close', () => {
      if (!signal.aborted) timer = setTimeout(connect, 3000);
    });
  }
  signal.addEventListener(
    'abort',
    () => {
      clearTimeout(timer);
      rmSync(local, { force: true });
    },
    { once: true },
  );
  connect();
}

export function openMachines(dir: string, port: number, forwardSocket = tunnel) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const config = join(dir, 'machines.json');
  const saved = existsSync(config)
    ? z.object({ id: z.uuid(), peers: z.array(peer) }).parse(JSON.parse(readFileSync(config, 'utf8')))
    : { id: randomUUID(), peers: [] };
  const id = saved.id;
  const links = new Map<string, { peer: Peer; close: () => void; pending?: NodeJS.Timeout }>();
  const path = (target: string) => {
    if (!links.has(target)) throw new Error('Machine not linked.');
    return socket(dir, target, 'out');
  };
  function save() {
    writeFileSync(
      config + '.new',
      JSON.stringify({ id, peers: [...links.values()].filter((l) => !l.pending).map((l) => l.peer) }),
    );
    renameSync(config + '.new', config);
  }
  const list = (): Machine[] =>
    [...links.values()].filter((l) => !l.pending).map(({ peer: { id, host } }) => ({ id, host }));
  async function ask(target: string, route: string, init: RequestInit) {
    const res = await forward(path(target), new Request('http://localhost' + route, init));
    const data = await res.json();
    if (!res.ok) throw new Error(z.object({ error: z.string() }).parse(data).error);
    return data;
  }
  const call = (target: string, route: string, body?: unknown) =>
    ask(target, '/peer/' + route, body ? { method: 'POST', body: JSON.stringify(body) } : {});
  // The routes the CLI uses. They check `access`, the calling chat's.
  const api = (target: string, access: Access, route: string, body?: unknown, method = body ? 'POST' : 'GET') =>
    ask(target, '/api/' + route, { method, headers: { 'x-acobot-access': access }, body: JSON.stringify(body) });
  function link(app: App, p: Peer, provisional = false) {
    if (p.id === id) throw new Error('Cannot pair a machine with itself.');
    if ([...links.values()].some(({ peer: x }) => x.host === p.host && x.id !== p.id))
      throw new Error('That SSH alias is already paired.');
    const existing = links.get(p.id);
    if (existing && existing.peer.host === p.host && existing.peer.dir === p.dir) return;
    if (existing) throw new Error('Disconnect the existing machine before changing its SSH alias.');
    const local = socket(dir, p.id, 'out');
    const remote = socket(p.dir, id);
    if (Math.max(local.length, remote.length) > 103) throw new Error('Machine socket path too long.');
    const stop = listen(socket(dir, p.id), app, { peer: p.id });
    const controller = new AbortController();
    forwardSocket(p.host, local, remote, controller.signal);
    links.set(p.id, {
      peer: p,
      pending: provisional
        ? setTimeout(() => {
            links.get(p.id)?.close();
            links.delete(p.id);
          }, 25000)
        : undefined,
      close() {
        clearTimeout(this.pending);
        controller.abort();
        stop();
      },
    });
  }
  function install(app: App) {
    function confirm(target: string) {
      const link = links.get(target);
      if (!link) throw new Error('Machine disconnected.');
      clearTimeout(link.pending);
      link.pending = undefined;
      save();
    }
    // A login can succeed even when sshd disallows socket forwarding.
    async function probe(target: string, route = 'identity') {
      const res = await forward(
        path(target),
        new Request('http://localhost/peer/' + route, { signal: AbortSignal.timeout(3500) }),
      );
      return res.ok && ((await res.json()) as { id: string }).id === target;
    }
    app.get('/peer/identity', (c) => c.json({ id }));
    app.get('/peer/confirm', async (c) => {
      const target = c.env.peer!;
      if (!(await probe(target))) return c.json({ error: 'Reverse tunnel failed.' }, 503);
      confirm(target);
      return c.json({ id });
    });
    const remove = (target: string) => {
      links.get(target)?.close();
      links.delete(target);
      save();
    };
    app.get('/api/machines', (c) => c.json(list()));
    app.get('/api/machines/status', async (c) =>
      c.json(
        await Promise.all(
          list().map(async (m) => {
            const online = await probe(m.id).catch(() => false);
            return { ...m, online };
          }),
        ),
      ),
    );
    app.get('/api/machines/identity', (c) => (c.env.control ? c.json({ id }) : c.json({ error: 'Use SSH.' }, 403)));
    app.post('/api/machines/accept', async (c) => {
      if (!c.env.control) return c.json({ error: 'Use SSH.' }, 403);
      const p = peer.parse(await c.req.json());
      // A working forward login does not imply the reverse alias resolves to the right host.
      const check = `curl -fsS --unix-socket '${p.dir}/control' http://localhost/api/machines/identity`;
      const { stdout } = await promisify(execFile)('ssh', [...ssh, p.host, check], { timeout: 9000 });
      if (JSON.parse(stdout).id !== p.id) return c.json({ error: 'Reverse SSH host does not match.' }, 409);
      link(app, p, true);
      return c.json({ id, dir });
    });
    app.post('/api/machines/pair', async (c) => {
      const input = await c.req.json();
      const host = alias.parse(input.host);
      const back = alias.parse(input.back || hostname());
      const other = z
        .number()
        .int()
        .min(1)
        .max(65535)
        .parse(input.port ?? port);
      const payload = peer.parse({ id, dir, host: back });
      const command = `curl -fsS --unix-socket "$HOME/.acobot/links-${other}/control" http://localhost/api/machines/accept -d '${JSON.stringify(payload)}'`;
      const { stdout } = await promisify(execFile)('ssh', [...ssh, host, command], { timeout: 18000 }).catch(() => {
        throw new Error(
          `Cannot pair with ${host}. Check Acobot on port ${other} and non-interactive SSH in both directions (return alias: ${back}).`,
        );
      });
      const p = peer.parse({ ...JSON.parse(stdout), host });
      link(app, p, true);
      const until = Date.now() + 8000;
      while (Date.now() < until && links.has(p.id)) {
        if (await probe(p.id, 'confirm').catch(() => false)) {
          confirm(p.id);
          return c.json(list());
        }
        await delay(250);
      }
      if (links.get(p.id)?.pending) remove(p.id);
      return c.json({ error: 'Could not reach both machines. Check SSH Unix socket forwarding.' }, 503);
    });
    app.post('/api/machines/:id/disconnect', async (c) => {
      const target = c.req.param('id');
      await call(target, 'disconnect', {}).catch(() => {});
      remove(target);
      return c.json(list());
    });
    app.post('/peer/disconnect', (c) => {
      const target = c.env.peer!;
      setImmediate(() => remove(target));
      return c.json({ ok: true });
    });
    app.get(
      '/api/remote/:machine/ws',
      upgradeWebSocket((c) => {
        const target = path(c.req.param('machine')!);
        let remote: WebSocket;
        return {
          onOpen(_, ws) {
            if (c.req.query('ping') === '1') ws.send(PONG);
            const query = new URLSearchParams();
            for (const key of ['groups', 'artifacts']) if (c.req.query(key) === '1') query.set(key, '1');
            remote = new WebSocket(`ws+unix://${target}:/ws?${query}`, {
              headers: { host: 'localhost' },
              handshakeTimeout: 10000,
            });
            remote.on('error', () => ws.close());
            remote.on('message', (data) => ws.send(data.toString(), { compress: true }));
            remote.on('close', () => ws.close());
          },
          onMessage(event, ws) {
            // It asks about its way to this machine. The other one may be too old to answer.
            if (event.data === PING) return ws.send(PONG);
            // The browser subscribes only after the owner's hello.
            if (remote.readyState === WebSocket.OPEN) remote.send(String(event.data));
          },
          onClose() {
            remote.terminate();
          },
        };
      }),
    );
    app.all('/api/remote/:machine/*', async (c) => {
      const url = new URL(c.req.url);
      url.pathname = url.pathname.replace(/^\/api\/remote\/[^/]+/, '');
      if (!allowed(url.pathname, c.req.method)) return c.json({ error: 'Not a chat operation.' }, 403);
      return forward(path(c.req.param('machine')), new Request(url, c.req.raw));
    });
  }
  function start(app: App) {
    const control = listen(join(dir, 'control'), app, { control: true });
    for (const p of saved.peers) link(app, p);
    return () => {
      control();
      for (const l of links.values()) l.close();
    };
  }
  return { id, list, call, api, install, start };
}
export type Machines = ReturnType<typeof openMachines>;

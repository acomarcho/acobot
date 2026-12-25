import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request, type IncomingHttpHeaders } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { expect, onTestFinished, test } from 'vite-plus/test';
import { openDb } from './db.ts';
import { startServer } from './server.ts';

const SCRIPT = Buffer.from('export const greet = (name) => `Hello ${name}, 你好`;\n'.repeat(500));
const PICTURE = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(5000)]);

// A server with a stand-in for the built web app.
async function boot() {
  const work = join(homedir(), 'acobot-work', 'test');
  mkdirSync(work, { recursive: true });
  const dir = mkdtempSync(join(work, 'compress-'));
  const web = join(dir, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><script type="module" src="/assets/index-a1.js"></script>');
  writeFileSync(join(web, 'assets', 'index-a1.js'), SCRIPT);
  writeFileSync(join(web, 'icon.png'), PICTURE);
  const db = openDb(':memory:');
  const server = await startServer(0, {
    db,
    home: dir,
    uploads: join(dir, 'uploads'),
    artifacts: join(dir, 'artifacts'),
    bots: join(dir, 'bots'),
    models: join(dir, 'models'),
    push: join(dir, 'push.json'),
    web,
  });
  onTestFinished(() => {
    server.close();
    db.$client.close();
    rmSync(dir, { recursive: true });
  });
  return server.port;
}

// fetch unzips by itself, so this goes through node:http to see the bytes that were sent.
const ask = (port: number, path: string, headers: Record<string, string> = {}, body?: string) =>
  new Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, method: body ? 'POST' : 'GET', headers }, async (res) => {
      resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(await res.toArray()) });
    })
      .on('error', reject)
      .end(body);
  });

// What Chrome sends.
const BROWSER = { 'accept-encoding': 'gzip, deflate, br, zstd' };

test.each(['/assets/index-a1.js', '/api/bots'])('%s is sent gzipped to a browser', async (path) => {
  const port = await boot();
  const plain = await ask(port, path);
  expect(plain.headers['content-encoding']).toBeUndefined();
  const zipped = await ask(port, path, BROWSER);
  expect(zipped.headers['content-encoding']).toBe('gzip');
  expect(zipped.headers['content-type']).toBe(plain.headers['content-type']);
  expect(gunzipSync(zipped.body)).toEqual(plain.body);
  if (path.endsWith('.js')) {
    expect(plain.body).toEqual(SCRIPT);
    expect(zipped.body.length).toBeLessThan(SCRIPT.length / 10);
  }
});

test('a part of a file and a picture are sent as they are', async () => {
  const port = await boot();
  const part = await ask(port, '/assets/index-a1.js', { ...BROWSER, range: 'bytes=100-2099' });
  expect(part.status).toBe(206);
  expect(part.headers['content-encoding']).toBeUndefined();
  expect(part.body).toEqual(SCRIPT.subarray(100, 2100));
  const picture = await ask(port, '/icon.png', BROWSER);
  expect(picture.headers['content-encoding']).toBeUndefined();
  expect(picture.body).toEqual(PICTURE);
});

test('the MCP event stream is sent as it is', async () => {
  const port = await boot();
  const answer = await ask(
    port,
    '/mcp',
    { ...BROWSER, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  );
  expect(answer.headers['content-type']).toBe('text/event-stream');
  expect(answer.headers['content-encoding']).toBeUndefined();
  expect(answer.body.toString()).toContain('"tools"');
});

// A push service like Google's or Apple's, on this machine over HTTPS, and phones that read what arrives there the way
// a browser does (RFC 8291). The keys and certificate are made on the spot.
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createECDH, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingHttpHeaders } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { vi } from 'vite-plus/test';
import type { Note } from '../push.ts';

export async function pushService(dir: string) {
  const [key, cert] = [join(dir, 'tls.key'), join(dir, 'tls.crt')];
  const subject = ['-subj', '/CN=localhost', '-days', '1'];
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      key,
      '-out',
      cert,
      ...subject,
    ],
    {
      stdio: 'ignore',
    },
  );
  vi.stubEnv('NODE_TLS_REJECT_UNAUTHORIZED', '0');
  const phones = new Map<string, (body: Buffer, headers: IncomingHttpHeaders) => number>();
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    const body = Buffer.concat(await req.toArray());
    res.writeHead(phones.get(req.url!)?.(body, req.headers) ?? 404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `https://localhost:${(server.address() as AddressInfo).port}`;

  function phone() {
    const path = `/send/${randomUUID()}`;
    const ecdh = createECDH('prime256v1');
    const mine = ecdh.generateKeys();
    const auth = randomBytes(16);
    const derive = (secret: Uint8Array, salt: Uint8Array, info: Uint8Array | string, size: number) =>
      Buffer.from(hkdfSync('sha256', secret, salt, info, size));
    const state = {
      subscription: {
        endpoint: origin + path,
        keys: { p256dh: mine.toString('base64url'), auth: auth.toString('base64url') },
      },
      // What the service answers from now on, like 410 once the app is gone from the phone.
      status: 201,
      notes: [] as Note[],
      headers: [] as IncomingHttpHeaders[],
    };
    phones.set(path, (body, headers) => {
      if (state.status !== 201) return state.status;
      const salt = body.subarray(0, 16);
      const theirs = body.subarray(21, 21 + body[20]);
      const sealed = body.subarray(21 + body[20]);
      const info = Buffer.concat([Buffer.from('WebPush: info\0'), mine, theirs]);
      const secret = derive(ecdh.computeSecret(theirs), auth, info, 32);
      const cipher = createDecipheriv(
        'aes-128-gcm',
        derive(secret, salt, 'Content-Encoding: aes128gcm\0', 16),
        derive(secret, salt, 'Content-Encoding: nonce\0', 12),
      );
      cipher.setAuthTag(sealed.subarray(-16));
      const text = Buffer.concat([cipher.update(sealed.subarray(0, -16)), cipher.final()]).toString();
      // The text ends with a 2, which marks the last record.
      state.notes.push(JSON.parse(text.slice(0, text.lastIndexOf('\x02'))));
      state.headers.push(headers);
      return 201;
    });
    return state;
  }
  return { origin, phone, close: () => (vi.unstubAllEnvs(), void server.close()) };
}

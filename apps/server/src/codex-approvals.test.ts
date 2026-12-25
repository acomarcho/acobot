import { expect, test, vi, onTestFinished } from 'vite-plus/test';
import { pushService } from './fixtures/push-service.ts';
import { codexServer } from './fixtures/codex-server.ts';

test('Ask first refuses a resume that falls back to plain read-only without the protected profile', async () => {
  const s = codexServer(),
    id = await s.start('first');
  await s.wait(id);
  s.restart();
  vi.stubEnv('FIXTURE_IGNORE_PROFILE', '1');
  await s.call(`chats/${id}/messages`, { text: 'again' });
  await s.wait(id);
  expect(s.items(id).at(-1)).toMatchObject({ text: expect.stringContaining('requested access') });
  expect(s.items(id).filter((i) => i.kind === 'message' && i.by === 'bot')).toHaveLength(1);
});

test('legacy MCP approval questions cannot authorize a call without showing its arguments', async () => {
  const s = codexServer(),
    id = await s.start('legacy approval');
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('declined');
  expect(s.items(id).some((i) => i.kind === 'form')).toBe(false);
});

test('Ask first overrides auto-approved connector, account, tool and MCP settings on start and resume', async () => {
  const s = codexServer(),
    id = await s.start('connector policy');
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('prompt,user,prompt,prompt,prompt');
  s.restart();
  await s.call(`chats/${id}/messages`, { text: 'connector policy' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('prompt,user,prompt,prompt,prompt');
});

test('approval scope, stale requests, wrong chat, one-time answers and Plan questions', async () => {
  const s = codexServer(),
    id = await s.start('ask');
  await s.wait(id, 'needs');
  const [tool] = s.pending(id);
  if (tool.kind !== 'tool' || !tool.ask) throw Error('Missing approval');
  expect(tool.detail).toContain('network');
  const path = `asks/${tool.ask.requestId}`;
  await s.call(`chats/other/${path}`, { decision: 'once' }, 404);
  await s.call(`chats/${id}/${path}`, { decision: 'always' }, 404);
  await s.call(`chats/${id}/${path}`, { decision: 'reject' });
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('decline');
  await s.call(`chats/${id}/messages`, { text: 'expire' });
  await s.wait(id);
  expect(s.items(id)).toContainEqual(expect.objectContaining({ ask: expect.objectContaining({ state: 'expired' }) }));
  await s.call(`chats/${id}/messages`, { text: '/plan question' });
  await s.wait(id, 'needs');
  const [form] = s.pending(id);
  if (form.kind !== 'form') throw Error('Missing form');
  await s.call(`chats/${id}/forms/${form.formId}`, { answer: { color: 'Blue' } });
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('Blue');
  expect(s.pending(id)).toEqual([]);
});

test('Stop revokes pending approvals and rejects new input before accepting it', async () => {
  const s = codexServer(),
    id = await s.start('ask');
  await s.wait(id, 'needs');
  const [tool] = s.pending(id);
  if (tool.kind !== 'tool' || !tool.ask) throw Error('Missing approval');
  const stopping = s.call(`chats/${id}/stop`, {});
  await vi.waitFor(() => expect(s.pending(id)).toEqual([]), { interval: 5 });
  await s.call(`chats/${id}/asks/${tool.ask.requestId}`, { decision: 'once' }, 404);
  await s.call(`chats/${id}/messages`, { text: 'should not save' }, 502);
  await stopping;
  expect(JSON.stringify(s.items(id))).not.toContain('should not save');
});

test('an oversized permissions request never offers approval for a partial scope', async () => {
  const s = codexServer(),
    id = await s.start('permissions');
  await s.wait(id);
  expect(s.chat(id)?.preview).toBe('denied');
  expect(s.pending(id)).toEqual([]);
});

test('an approval reaches the phone as its command, and stopping or deleting a busy chat sends nothing more', async () => {
  const s = codexServer();
  const service = await pushService(s.home);
  onTestFinished(service.close);
  const phone = service.phone();
  await s.call('push', phone.subscription);
  phone.notes.length = 0;
  const asked = await s.start('ask');
  await s.wait(asked, 'needs');
  await vi.waitFor(() => expect(phone.notes).toHaveLength(1));
  expect(phone.notes[0].body).toBe('Needs approval: echo ok');
  await s.call(`chats/${asked}/stop`, {});
  const other = await s.start('ask');
  await s.wait(other, 'needs');
  await s.call(`chats/${other}/delete`, {});
  await vi.waitFor(() => expect(phone.notes).toHaveLength(2));
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(phone.notes.map((note) => note.path)).toEqual([`/?c=${asked}`, `/?c=${other}`]);
  // Work a restart cuts off is said once.
  const third = await s.start('ask');
  await s.wait(third, 'needs');
  await vi.waitFor(() => expect(phone.notes).toHaveLength(3));
  s.restart();
  await vi.waitFor(() => expect(phone.notes).toHaveLength(4));
  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(phone.notes.slice(3)).toMatchObject([{ body: expect.stringMatching(/^Failed: The server restarted/) }]);
});

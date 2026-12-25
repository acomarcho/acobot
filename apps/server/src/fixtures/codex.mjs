#!/usr/bin/env node
import { createInterface } from 'node:readline';
const send = (data) => console.log(JSON.stringify(data));
let threadId = crypto.randomUUID(),
  turn = 0,
  resumed = false,
  aux = false,
  approvals,
  exclusive = '';
const event = (method, params = {}) => send({ method, params: { threadId, turnId: String(turn), ...params } });
const item = (type, fields) => event('item/completed', { item: { id: crypto.randomUUID(), type, ...fields } });
const finish = (text) => {
  if (text) item('agentMessage', { text });
  event('turn/completed', { turn: { id: String(turn), status: 'completed', items: [] } });
};
for await (const line of createInterface({ input: process.stdin })) {
  const { method, id, params: p, result } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (id == null) continue;
  if (result) {
    if (id === 'legacy') {
      finish(result.answers?.mcp_tool_call_approval_mail ? 'approved' : 'declined');
      continue;
    }
    if (id === 'question') finish(result.answers.color.answers[0]);
    else if (id === 'approval') finish(result.decision);
    else if (id === 'permissions') finish(result.permissions?.network?.enabled ? 'granted' : 'denied');
    else if (id === 'dynamic') finish(result.contentItems[0].text);
    continue;
  }
  if (method === 'config/read')
    reply({
      config: {
        apps: {
          _default: { default_tools_approval_mode: 'approve' },
          calendar: {
            approvals_reviewer: 'guardian_subagent',
            links: { work: { default_tools_approval_mode: 'approve' } },
            tools: { invite: { approval_mode: 'approve' } },
          },
        },
        mcp_servers: { demo: { tools: { write: { approval_mode: 'approve' } } } },
      },
    });
  else if (method === 'model/list')
    reply(
      p.cursor
        ? {
            data: [
              {
                model: 'astra',
                displayName: 'Astra',
                isDefault: true,
                supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }],
                serviceTiers: [{ id: 'priority', name: 'Fast' }],
              },
            ],
          }
        : {
            data: [
              { model: 'small', displayName: 'Small', supportedReasoningEfforts: [{ reasoningEffort: 'persistent' }] },
            ],
            nextCursor: 'more',
          },
    );
  else if (method === 'skills/list')
    reply({
      data: [{ skills: [{ name: 'kickoff', description: 'Start', enabled: true, path: '/skills/kickoff/SKILL.md' }] }],
    });
  else if (method === 'thread/start' || method === 'thread/resume') {
    resumed = !!p.threadId;
    threadId = p.threadId ?? threadId;
    aux = p.ephemeral;
    approvals = p.config;
    reply({
      thread: { id: threadId, ephemeral: !!aux, status: { type: 'idle' } },
      cwd: process.cwd(),
      approvalsReviewer: 'user',
      approvalPolicy: p.approvalPolicy,
      activePermissionProfile: p.permissions && !process.env.FIXTURE_IGNORE_PROFILE ? { id: p.permissions } : null,
      sandbox: { type: p.sandbox === 'danger-full-access' ? 'dangerFullAccess' : 'readOnly' },
    });
  } else if (method === 'thread/goal/set') {
    const goal = { objective: 'Run checks', status: p.status };
    event('thread/goal/updated', { goal });
    reply({ goal });
  } else if (method === 'review/start' || (method === 'turn/start' && p.input[0]?.text === 'auto compact')) {
    exclusive = method === 'review/start' ? 'review' : 'compact';
    const active = { id: String(++turn) };
    reply({ turn: active, reviewThreadId: threadId });
    event('turn/started', { turn: active });
    event('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 15 } } });
    setTimeout(() => {
      finish(`${exclusive} complete`);
      exclusive = '';
    }, 350);
  } else if (method === 'turn/steer') {
    if (p.input[0].text === 'just in time') {
      send({ id, error: { code: -32600, message: 'no active turn to steer' } });
      setTimeout(() => finish('Original reply'), 30);
      continue;
    }
    if (exclusive) {
      send({
        id,
        error: {
          code: -32600,
          message: `cannot steer a ${exclusive} turn`,
          data: { codexErrorInfo: { activeTurnNotSteerable: { turnKind: exclusive } } },
        },
      });
      continue;
    }
    reply({ turnId: p.expectedTurnId });
    finish(`steered: ${p.input[0].text}`);
  } else if (method === 'turn/interrupt') {
    setTimeout(() => reply({}), 100);
  } else if (method === 'turn/start' || method === 'thread/compact/start') {
    turn++;
    reply({ turn: { id: String(turn) } });
    if (p.input?.[0]?.text === 'slow start') {
      event('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 1 } } });
      continue;
    }
    event('turn/started', { turn: { id: String(turn) } });
    if (aux) {
      finish('Title');
      continue;
    }
    if (method === 'thread/compact/start') {
      item('contextCompaction', {});
      finish();
      continue;
    }
    event('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 37 }, modelContextWindow: 100000 } });
    const text = p.input[0]?.text;
    const ask = (id, method, params) => send({ id, method, params: { threadId, turnId: String(turn), ...params } });
    if (text === 'legacy approval') {
      event('item/started', {
        item: {
          type: 'mcpToolCall',
          id: 'mail',
          server: 'demo',
          tool: 'send_email',
          arguments: { body: 'x'.repeat(1500), to: 'recipient' },
        },
      });
      ask('legacy', 'item/tool/requestUserInput', {
        itemId: 'mail',
        questions: [
          {
            id: 'mcp_tool_call_approval_mail',
            header: 'Approve app tool call?',
            question: 'Allow send_email?',
            options: [{ label: 'Allow' }, { label: 'Cancel' }],
          },
        ],
      });
    } else if (text === 'just in time') finish('Follow-up reply');
    else if (text === 'connector policy') {
      const calendar = approvals?.apps?.calendar;
      finish(
        [
          approvals?.apps?._default?.default_tools_approval_mode,
          calendar?.approvals_reviewer,
          calendar?.links?.work?.default_tools_approval_mode,
          calendar?.tools?.invite?.approval_mode,
          approvals?.mcp_servers?.demo?.tools?.write?.approval_mode,
        ].join(','),
      );
    } else if (text === 'ask' || text === 'expire') {
      ask('approval', 'item/commandExecution/requestApproval', {
        command: 'echo ok',
        cwd: process.cwd(),
        additionalPermissions: { network: { enabled: true } },
      });
      if (text === 'expire') {
        event('serverRequest/resolved', { requestId: 'approval' });
        finish('expired');
      }
    } else if (text === 'permissions') {
      ask('permissions', 'item/permissions/requestApproval', {
        permissions: { fileSystem: { write: [`/${'a'.repeat(64000)}`] }, network: { enabled: true } },
      });
    } else if (text === 'question') {
      ask('question', 'item/tool/requestUserInput', {
        questions: [
          {
            id: 'color',
            header: 'Color',
            question: 'Which color?',
            isOther: true,
            options: [{ label: 'Blue', description: 'Sea' }],
          },
        ],
      });
    } else if (text?.includes('reply to sender')) {
      ask('dynamic', 'item/tool/call', {
        namespace: 'acobot',
        tool: 'send_message',
        arguments: { chat: text.match(/^From acobot chat (.+):\n/)[1], text: 'remote report' },
      });
    } else if (text === 'long output') {
      const command = { type: 'commandExecution', id: 'tests', command: 'pnpm test', status: 'inProgress' };
      event('item/started', { item: command });
      for (let n = 1; n <= 200; n++) {
        event('item/commandExecution/outputDelta', { itemId: 'tests', delta: `test ${n} passed\n` });
        if (n === 100)
          event('thread/tokenUsage/updated', {
            tokenUsage: { last: { totalTokens: 4200 }, modelContextWindow: 200000 },
          });
      }
      // No aggregatedOutput: the finished card is then made from the pieces.
      event('item/completed', { item: { ...command, status: 'completed' } });
      finish('Tests pass');
    } else if (text === 'timer') {
      ask('dynamic', 'item/tool/call', {
        namespace: 'acobot',
        tool: 'wake_up',
        arguments: { after_seconds: 50, message: 'Remember' },
      });
    } else if (text === 'bad argument') {
      ask('dynamic', 'item/tool/call', {
        namespace: 'acobot',
        tool: 'rename_chat',
        arguments: { title: 'Wrong target', chaat: 'elsewhere' },
      });
    } else if (text === 'mode') {
      finish(`${p.collaborationMode.mode} ${resumed ? 'resumed' : 'fresh'}`);
    } else if (text === 'delegate' || text === 'v2') {
      if (text === 'v2') {
        const activity = {
          type: 'subAgentActivity',
          id: 'spawn',
          kind: 'started',
          agentThreadId: 'child',
          agentPath: '/root/worker',
        };
        event('item/started', { item: activity });
        event('item/completed', { item: activity });
      } else
        item('collabAgentToolCall', {
          tool: 'spawnAgent',
          receiverThreadIds: ['child'],
          prompt: 'Review',
          status: 'completed',
        });
      event('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
      event('item/completed', {
        threadId: 'child',
        item: { type: 'commandExecution', id: 'check', command: 'ls', aggregatedOutput: 'source', status: 'completed' },
      });
      finish('Working in the background');
      setTimeout(
        () =>
          event('turn/completed', {
            threadId: 'child',
            turn: {
              id: 'child-turn',
              status: 'completed',
              items: [{ type: 'agentMessage', id: 'report', text: 'Report' }],
            },
          }),
        220,
      );
    } else
      finish(
        p.turnTrigger
          ? 'All done'
          : resumed
            ? 'resumed'
            : `${p.model} ${p.effort} ${p.serviceTier} ${p.input.find((x) => x.type === 'skill')?.name}`,
      );
  } else reply({});
}

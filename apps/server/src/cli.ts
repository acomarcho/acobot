#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { commands, type Command } from './commands.ts';
import { lifecycle, servicePort } from './service.ts';

const argv = process.argv.slice(2);
const errorText = (err: unknown) =>
  err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);
const inputSchema = (command: Command) => z.toJSONSchema(command.schema, { target: 'draft-7' });

async function mcp(tools: Command[]) {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = new Server({ name: 'acobot', version: '0.1.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({ name: t.name, description: t.description, inputSchema: inputSchema(t) })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    try {
      const tool = tools.find((t) => t.name === params.name);
      if (!tool) throw new Error('Tool unavailable with this access.');
      const result = await tool.execute(params.arguments ?? {}, extra.signal);
      return { content: [{ type: 'text', text: JSON.stringify(result) }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: errorText(err) }] };
    }
  });
  await server.connect(new StdioServerTransport());
}

const flag = (name: string) => name.replaceAll('_', '-').replace(/[A-Z]/g, (l) => '-' + l.toLowerCase());
function help(tools: Command[]) {
  console.log(
    'acobot <command> [--json] [--access ask|full]\n  install | update | restart | status | logs | uninstall | mcp',
  );
  for (const tool of tools) {
    const fields = inputSchema(tool).properties ?? {};
    const positional = tool.usage.split(' ').slice(2);
    const flags = Object.keys(fields)
      .filter((k) => !positional.includes(k))
      .map((k) => '--' + flag(k));
    console.log('  ' + [tool.usage, ...flags].join(' ') + '\n    ' + tool.description);
  }
  console.log('Use comma-separated lists and true/false for flags with boolean values. Default access is ask.');
}

function readable(value: unknown): string {
  if (Array.isArray(value)) return value.map(readable).join('\n\n') || '(empty)';
  if (!value || typeof value !== 'object') return String(value);
  const data = value as Record<string, unknown>;
  if (data.chat && data.status) {
    const label = [data.chat, data.status, data.title].join('  ');
    return data.items ? label + '\n' + readable(data.items) : label;
  }
  if (data.kind === 'message') return data.by + '> ' + data.text;
  return Object.entries(data)
    .filter(([k, v]) => v !== null && v !== '' && !(k === 'id' && data.chat))
    .map(([k, v]) => k + (typeof v === 'object' ? '\n' : '  ') + readable(v))
    .join('\n');
}

async function main() {
  const options = Object.fromEntries(
    commands('', 'ask', true).flatMap((tool) =>
      Object.keys(tool.schema.shape).map((key) => [flag(key), { type: 'string' as const }]),
    ),
  );
  const {
    positionals: [section, verb, ...pos],
    values,
  } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...options,
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      access: { type: 'string' },
    },
  });
  const { json, help: showHelp, access = 'ask', ...flags } = values;
  if (access !== 'ask' && access !== 'full') throw new Error('Use --access ask or full.');
  const base =
    'http://127.0.0.1:' + servicePort(Object.hasOwn(lifecycle, section) ? undefined : process.env.ACOBOT_PORT);
  const tools = commands(base, access, section !== 'mcp' || access === 'full');
  if (!section || showHelp || section === 'help') {
    const subset = tools.filter((t) => t.usage.startsWith(section + ' ' + (verb ?? '')));
    return help(subset.length ? subset : tools);
  }
  if (section === 'mcp' || Object.hasOwn(lifecycle, section)) {
    if (verb || Object.keys(flags).length) throw new Error('Unexpected arguments.');
    if (section === 'mcp') return mcp(tools);
    const result = await lifecycle[section]();
    console.log(json ? JSON.stringify(result) : readable(result));
    return;
  }
  const tool = tools.find((t) => t.usage.split(' ').slice(0, 2).join(' ') === section + ' ' + verb);
  if (!tool) throw new Error('Unknown command. Run acobot --help.');
  const fields = inputSchema(tool).properties ?? {};
  const args: Record<string, unknown> = {};
  const keys = tool.usage.split(' ').slice(2);
  if (pos.length > keys.length) throw new Error('Usage: acobot ' + tool.usage);
  function set(key: string, value: unknown) {
    const field = fields[key];
    if (!field || typeof field !== 'object' || typeof value !== 'string' || key in args)
      throw new Error('Invalid argument: ' + key);
    args[key] =
      field.type === 'array'
        ? value.split(',').map((v) => (key === 'days' && v.trim() ? Number(v) : v))
        : field.type === 'integer'
          ? Number(value)
          : field.type === 'boolean' && ['true', 'false'].includes(value)
            ? value === 'true'
            : value;
  }
  pos.forEach((v, i) => set(keys[i], v));
  for (const [key, value] of Object.entries(flags)) {
    const name = Object.keys(fields).find((k) => flag(k) === key);
    if (!name) throw new Error('Unknown flag --' + key);
    set(name, value);
  }
  const result = await tool.execute(args);
  console.log(json ? JSON.stringify(result) : readable(result));
}
main().catch((err) => {
  const error = errorText(err);
  console.error(argv.includes('--json') ? JSON.stringify({ error }) : 'acobot: ' + error);
  process.exitCode = 1;
});

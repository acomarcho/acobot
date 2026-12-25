import { z } from 'zod';
import root from '../../../package.json' with { type: 'json' };
import type { Command } from './commands.ts';

export const errorText = (err: unknown) =>
  err instanceof z.ZodError ? z.prettifyError(err) : err instanceof Error ? err.message : String(err);
export const inputSchema = (command: Command) => z.toJSONSchema(command.schema, { target: 'draft-7' });

// The MCP server behind both `acobot mcp` (stdio) and POST /mcp. The SDK loads on use, so other commands start fast.
export async function mcpServer(tools: Command[]) {
  const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = new Server({ name: 'acobot', version: root.version }, { capabilities: { tools: {} } });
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
  return server;
}

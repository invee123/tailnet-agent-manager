import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BackendClient } from './backend-client.js';
import {
  createTailnetConsoleMcpServer,
  parseMcpToolFilterFromEnv,
  resolveEnabledMcpTools,
} from './tools.js';

async function main(): Promise<void> {
  const client = new BackendClient(process.env.TAILNET_CONSOLE_URL);
  const filterOptions = parseMcpToolFilterFromEnv(process.env);
  const enabled = resolveEnabledMcpTools(filterOptions);
  const server = createTailnetConsoleMcpServer(client, filterOptions);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(
    `[tailnet-console-mcp] stdio server ready (tools: ${Array.from(enabled).join(', ') || 'none'})`,
  );
}

main().catch((err) => {
  console.error('[tailnet-console-mcp] fatal error:', err);
  process.exit(1);
});

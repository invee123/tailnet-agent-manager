import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { BackendClient } from './backend-client.js';
import { createTailnetConsoleMcpServer } from './tools.js';

async function main(): Promise<void> {
  const client = new BackendClient(process.env.TAILNET_CONSOLE_URL);
  const server = createTailnetConsoleMcpServer(client);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('[tailnet-console-mcp] stdio server ready');
}

main().catch((err) => {
  console.error('[tailnet-console-mcp] fatal error:', err);
  process.exit(1);
});

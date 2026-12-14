import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const LEARN_MCP_URL = "https://learn.microsoft.com/api/mcp";

export type McpTool = {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, { description?: string; type?: unknown }>;
    required?: string[];
  };
};

export type McpToolResult = {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
};

export type McpSession = {
  serverName: string;
  serverVersion: string;
  protocolVersion: string;
  tools: McpTool[];
};

let client: Client | null = null;

function learnFetch(url: string | URL, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  // The server's CORS policy allows POST only. A browser preflight for the
  // optional GET event stream and for DELETE therefore fails, even though the
  // server itself answers GET with 405. The SDK treats 405 as "not offered".
  if (method === "GET" || method === "DELETE") {
    return Promise.resolve(new Response(null, { status: 405, statusText: "Method Not Allowed" }));
  }
  return fetch(url, init);
}

export async function connectLearn(): Promise<McpSession> {
  await disconnectLearn();
  const nextTransport = new StreamableHTTPClientTransport(new URL(LEARN_MCP_URL), {
    fetch: learnFetch,
    // The endpoint answers 200 without a redirect. Following redirects avoids
    // the SDK's default manual-redirect mode, which browsers treat as opaque.
    redirectPolicy: "follow",
  });
  const nextClient = new Client(
    { name: "leseplatz", version: "0.1.0" },
    { capabilities: {} },
  );
  nextClient.onerror = (error) => {
    // The optional GET event-stream is not part of a tool call. A failed
    // preflight there must not look like a broken tools/list.
    console.warn("MCP-Transport", error);
  };
  await nextClient.connect(nextTransport);
  const listed = await nextClient.listTools();
  client = nextClient;
  const info = nextClient.getServerVersion();
  return {
    serverName: info?.name ?? "MCP-Server",
    serverVersion: info?.version ?? "",
    protocolVersion: nextTransport.protocolVersion ?? "",
    tools: listed.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema as McpTool["inputSchema"],
    })),
  };
}

export async function callLearnTool(
  name: string,
  args: Record<string, unknown>,
): Promise<McpToolResult> {
  if (!client) {
    throw new Error("Keine Verbindung zum MCP-Server.");
  }
  try {
    return (await client.callTool({ name, arguments: args })) as McpToolResult;
  } catch (error) {
    await connectLearn();
    if (!client) {
      throw error;
    }
    return (await client.callTool({ name, arguments: args })) as McpToolResult;
  }
}

export async function disconnectLearn(): Promise<void> {
  const current = client;
  client = null;
  if (!current) return;
  try {
    await current.close();
  } catch {
    // Closing a half-open session should not block a new connection.
  }
}

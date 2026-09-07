import "dotenv/config";
import { randomUUID } from "node:crypto";
import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import { config } from "../src/config/index.js";
import { internalMcpHeaders, internalRuntimeHeaders } from "../src/http/internal-network.js";

async function connect(headers: Record<string, string>) {
  return new MultiServerMCPClient({
    tools: {
      transport: "http",
      url: config().MCP_URL,
      headers,
      automaticSSEFallback: false,
    },
  });
}

const userId = randomUUID();
const runId = randomUUID();
const agentVersionId = randomUUID();
const catalogResponse = await fetch(`${config().WEB_BASE_URL}/api/internal/tools/catalog`, {
  headers: internalRuntimeHeaders(),
});
if (!catalogResponse.ok) throw new Error(`Catalog failed: ${catalogResponse.status} ${await catalogResponse.text()}`);
const catalog = await catalogResponse.json() as { tools: Array<{ key: string; schemaHash: string }> };
const currentTime = catalog.tools.find((tool) => tool.key === "get_current_time");
if (!currentTime) throw new Error("get_current_time missing from catalog");

const validContext = internalMcpHeaders({ userId, runId, agentVersionId, tools: [currentTime] });
const missingOriginHeaders = new Headers(validContext);
missingOriginHeaders.delete("origin");
const missingOrigin = await fetch(config().MCP_URL, { headers: missingOriginHeaders });
if (missingOrigin.status !== 403) throw new Error(`Missing Origin returned ${missingOrigin.status}`);
const missingContext = await fetch(config().MCP_URL, { headers: internalRuntimeHeaders() });
if (missingContext.status !== 403) throw new Error(`Missing internal context returned ${missingContext.status}`);

const allowed = await connect(validContext);
try {
  const tools = await allowed.getTools();
  if (tools.length !== 1 || tools[0].name !== "get_current_time") throw new Error(`Unexpected tools: ${tools.map((tool) => tool.name)}`);
  const output = await tools[0].invoke({ timezone: "Asia/Shanghai" });
  const serialized = JSON.stringify(output);
  if (!serialized.includes("Asia/Shanghai")) throw new Error(`Unexpected tool output: ${serialized}`);
} finally { await allowed.close(); }

const denied = await connect(internalMcpHeaders({ userId, runId: randomUUID(), agentVersionId, tools: [] }));
try {
  const tools = await denied.getTools();
  if (tools.length !== 0) throw new Error("An empty capability discovered tools");
} finally { await denied.close(); }

let mismatchRejected = false;
const mismatch = await connect(internalMcpHeaders({
  userId, runId: randomUUID(), agentVersionId,
  tools: [{ key: currentTime.key, schemaHash: "0".repeat(64) }],
}));
try { await mismatch.getTools(); } catch { mismatchRejected = true; } finally { await mismatch.close(); }
if (!mismatchRejected) throw new Error("Schema mismatch was not rejected");

console.log("MCP smoke passed: private-network boundary, trusted context, scoped tools/list, get_current_time, empty scope, and schema mismatch");

import "dotenv/config";
import { randomUUID } from "node:crypto";
import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import { config } from "../src/config/index.js";
import { internalMcpHeaders } from "../src/http/internal-network.js";
import { isToolBindingError } from "../src/modules/execution/deep-agent-runner.js";

/** 使用真实 MCP 适配器验证 key 范围及跨协议错误传播。 */
function connect(toolKeys: string[]) {
  return new MultiServerMCPClient({ tools: { transport: "http", url: config().MCP_URL,
    headers: internalMcpHeaders({ userId: randomUUID(), runId: randomUUID(), agentId: randomUUID(), toolKeys }),
    automaticSSEFallback: false } });
}
const allowed = connect(["get_current_time"]);
try {
  const tools = await allowed.getTools();
  if (tools.length !== 1 || tools[0].name !== "get_current_time") throw new Error("Unexpected scope");
  if (!JSON.stringify(await tools[0].invoke({ timezone: "Asia/Shanghai" })).includes("Asia/Shanghai")) throw new Error("Tool execution failed");
} finally { await allowed.close(); }
const empty = connect([]);
try { if ((await empty.getTools()).length) throw new Error("Empty scope leaked tools"); } finally { await empty.close(); }
const missing = connect(["get_current_time", "missing-tool"]);
let rejected = false;
try { await missing.getTools(); } catch (error) { rejected = isToolBindingError(error); } finally { await missing.close(); }
if (!rejected) throw new Error("Binding error did not survive the MCP SDK");
const denied = await fetch(config().MCP_URL);
if (denied.status !== 403) throw new Error("Untrusted MCP request accepted");
console.log("MCP smoke passed: scoped execution, empty scope, full binding rejection, stable error, private boundary");

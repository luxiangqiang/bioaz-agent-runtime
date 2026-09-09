import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getTools: vi.fn(), close: vi.fn(), invoke: vi.fn(), headers: vi.fn() }));
vi.mock("@langchain/mcp-adapters", () => ({ MultiServerMCPClient: class { getTools = mocks.getTools; close = mocks.close; } }));
vi.mock("@langchain/openai", () => ({ ChatOpenAI: class {} }));
vi.mock("deepagents", () => ({ createDeepAgent: () => ({ invoke: mocks.invoke }) }));
vi.mock("../../config/index.js", () => ({ config: () => ({ MAX_AGENT_STEPS: 8 }) }));
vi.mock("../../http/internal-network.js", () => ({ internalMcpHeaders: mocks.headers }));
import { executeDeepAgent } from "./deep-agent-runner.js";

/** 创建最小运行上下文，观察绑定错误不会被 SDK 恢复路径吞掉。 */
function input() {
  return { agent: { agentId: "agent", name: "test", systemPrompt: "prompt", modelId: "test-model", skills: [], toolKeys: ["time"] },
    userId: "user", runId: "run", messages: [], signal: new AbortController().signal,
    observer: { onText: vi.fn(), onToolStart: vi.fn(), onToolEnd: vi.fn(), onToolError: vi.fn() } };
}
beforeEach(() => { vi.clearAllMocks(); mocks.getTools.mockResolvedValue([]); mocks.close.mockResolvedValue(undefined); });
describe("运行级绑定失败", () => {
  it("将 SDK 包装的建连错误恢复为稳定错误码，关闭连接且不调用模型", async () => {
    mocks.getTools.mockRejectedValue(new Error('HTTP 409 {"error":"AGENT_TOOL_BINDING_INVALID"}'));
    await expect(executeDeepAgent(input())).rejects.toThrow(/^AGENT_TOOL_BINDING_INVALID$/);
    expect(mocks.invoke).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalled();
    expect(mocks.headers).toHaveBeenCalledWith({ userId: "user", runId: "run", agentId: "agent", toolKeys: ["time"] });
  });
  it("工具调用中绑定失效，即使 Agent 返回回答也必须失败并中止后续步骤", async () => {
    mocks.invoke.mockImplementation(async (_messages, options) => {
      await options.callbacks[0].handleToolError(new Error("MCP tool failed: AGENT_TOOL_BINDING_INVALID"), "call");
      expect(options.signal.aborted).toBe(true);
      return { messages: [{ type: "ai", content: "recovered" }] };
    });
    await expect(executeDeepAgent(input())).rejects.toThrow(/^AGENT_TOOL_BINDING_INVALID$/);
  });
  it("网络异常不伪装成绑定失效", async () => {
    mocks.getTools.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(executeDeepAgent(input())).rejects.toThrow("ECONNREFUSED");
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getTools: vi.fn(),
  close: vi.fn(),
  stream: vi.fn(),
  headers: vi.fn(),
  agentConfig: undefined as Record<string, unknown> | undefined,
}));

vi.mock("@langchain/mcp-adapters", () => ({
  MultiServerMCPClient: class {
    getTools = mocks.getTools;
    close = mocks.close;
  },
}));
vi.mock("@langchain/openai", () => ({ ChatOpenAI: class {} }));
vi.mock("langchain", async (original) => ({
  ...(await original<typeof import("langchain")>()),
  createMiddleware: (middleware: unknown) => middleware,
}));
vi.mock("deepagents", () => ({
  createDeepAgent: (agentConfig: Record<string, unknown>) => {
    mocks.agentConfig = agentConfig;
    return { withConfig: () => ({ stream: mocks.stream }) };
  },
}));
vi.mock("../../config/index.js", () => ({
  config: () => ({ MAX_AGENT_STEPS: 8 }),
}));
vi.mock("../../http/internal-network.js", () => ({
  internalMcpHeaders: mocks.headers,
}));

import { executeDeepAgent } from "./deep-agent-runner.js";

/** 创建最小运行上下文，事件通过异步生成器直接返回，不再注入 callback observer。 */
function input() {
  return {
    agent: {
      agentId: "agent",
      name: "test",
      systemPrompt: "prompt",
      modelId: "test-model",
      skills: [],
      toolKeys: ["time"],
    },
    userId: "user",
    runId: "run",
    messages: [],
    signal: new AbortController().signal,
  };
}

/** 创建可重复消费的 LangGraph 多模式事件流替身。 */
function events(items: Array<[string, unknown]>) {
  return (async function* () {
    yield* items;
  })();
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.agentConfig = undefined;
  mocks.getTools.mockResolvedValue([]);
  mocks.close.mockResolvedValue(undefined);
  mocks.stream.mockResolvedValue(
    events([["values", { messages: [{ type: "ai", content: "ok" }] }]]),
  );
});

describe("DeepAgent 单一流式执行链", () => {
  it("从同一 stream 投影模型选择、工具生命周期、文本和最终结果", async () => {
    const toolOutput = {
      artifact: [
        {
          type: "mcp_meta",
          data: {
            bioaz: {
              displayName: "Current time",
              result: { summary: "已获取当前时间" },
            },
          },
        },
      ],
    };
    mocks.stream.mockResolvedValue(
      events([
        [
          "updates",
          {
            model: {
              messages: [
                {
                  type: "ai",
                  tool_calls: [
                    {
                      id: "call-1",
                      name: "get_current_time",
                      args: { timezone: "UTC" },
                    },
                  ],
                },
              ],
            },
          },
        ],
        [
          "tools",
          {
            event: "on_tool_start",
            toolCallId: "call-1",
            name: "get_current_time",
            input: { timezone: "UTC" },
          },
        ],
        [
          "tools",
          {
            event: "on_tool_end",
            toolCallId: "call-1",
            name: "get_current_time",
            output: toolOutput,
          },
        ],
        ["messages", [{ type: "ai", content: "现在" }, {}]],
        ["messages", [{ type: "ai", content: "是中午" }, {}]],
        ["values", { messages: [{ type: "ai", content: "现在是中午" }] }],
      ]),
    );

    const received = [];
    for await (const event of executeDeepAgent(input())) received.push(event);

    expect(received.map((event) => event.type)).toEqual([
      "tool.requested",
      "tool.started",
      "tool.completed",
      "message.delta",
      "message.delta",
      "execution.completed",
    ]);
    expect(received[2]).toMatchObject({
      callId: "call-1",
      displayName: "Current time",
      result: { summary: "已获取当前时间" },
    });
    expect(mocks.stream).toHaveBeenCalledWith(
      { messages: [] },
      expect.objectContaining({
        streamMode: ["updates", "messages", "tools", "values"],
        recursionLimit: 17,
      }),
    );
  });

  it("将 SDK 包装的建连错误恢复为稳定错误码，关闭连接且不调用模型", async () => {
    mocks.getTools.mockRejectedValue(
      new Error('HTTP 409 {"error":"AGENT_TOOL_BINDING_INVALID"}'),
    );
    await expect(async () => {
      for await (const _event of executeDeepAgent(input())) void _event;
    }).rejects.toThrow(/^AGENT_TOOL_BINDING_INVALID$/);
    expect(mocks.stream).not.toHaveBeenCalled();
    expect(mocks.close).toHaveBeenCalled();
    expect(mocks.headers).toHaveBeenCalledWith({
      userId: "user",
      runId: "run",
      agentId: "agent",
      toolKeys: ["time"],
    });
  });

  it("工具执行中绑定失效，即使图捕获异常并产生回答也必须失败", async () => {
    mocks.stream.mockImplementation(async (_state, options) => {
      const middleware = (
        mocks.agentConfig?.middleware as Array<{
          wrapToolCall: (
            request: unknown,
            handler: (request: unknown) => Promise<unknown>,
          ) => Promise<unknown>;
        }>
      )[0];
      return (async function* () {
        await middleware
          .wrapToolCall({}, async () => {
            throw new Error("MCP tool failed: AGENT_TOOL_BINDING_INVALID");
          })
          .catch(() => undefined);
        expect(options.signal.aborted).toBe(true);
        yield [
          "values",
          { messages: [{ type: "ai", content: "recovered" }] },
        ] as [string, unknown];
      })();
    });

    await expect(async () => {
      for await (const _event of executeDeepAgent(input())) void _event;
    }).rejects.toThrow(/^AGENT_TOOL_BINDING_INVALID$/);
  });

  it("网络异常不伪装成绑定失效", async () => {
    mocks.getTools.mockRejectedValue(new Error("ECONNREFUSED"));
    await expect(async () => {
      for await (const _event of executeDeepAgent(input())) void _event;
    }).rejects.toThrow("ECONNREFUSED");
  });
  it("未被选用的子 Agent 工具绑定失效也在主模型运行前拒绝", async () => {
    const parent = input();
    mocks.getTools
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(new Error("AGENT_TOOL_BINDING_INVALID"));
    await expect(async () => {
      for await (const event of executeDeepAgent({
        ...parent,
        agent: {
          ...parent.agent,
          subagents: [{ ...parent.agent, agentId: "child" }],
        },
        onSubtaskEvent: async () => {},
      }))
        void event;
    }).rejects.toThrow("AGENT_TOOL_BINDING_INVALID");
    expect(mocks.stream).not.toHaveBeenCalled();
  });
});

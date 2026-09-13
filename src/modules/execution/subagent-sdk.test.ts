import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AIMessage, type BaseMessage } from "@langchain/core/messages";
import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { z } from "zod";
import { tool } from "langchain";
import type { AgentRuntimeConfig } from "../agents/service.js";

const state = vi.hoisted(() => ({
  active: 0,
  peak: 0,
  scopes: [] as Array<Record<string, string>>,
  toolsSeen: [] as Array<{ model: string; tools: string[] }>,
  messages: [] as Array<{ model: string; text: string }>,
  fail: false,
  fatal: false,
  sequential: false,
}));

/** 使用真实 SDK 图和可控模型验证委派，不调用外部模型服务。 */
class ScenarioModel extends BaseChatModel {
  constructor(readonly modelName: string) {
    super({});
  }
  _llmType() {
    return "test-model";
  }
  bindTools(tools: Array<{ name?: string }>) {
    state.toolsSeen.push({
      model: this.modelName,
      tools: tools.map((item) => item.name ?? ""),
    });
    return this;
  }
  async _generate(messages: BaseMessage[]) {
    state.messages.push({
      model: this.modelName,
      text: JSON.stringify(messages.map((m) => m.content)),
    });
    if (
      state.fail &&
      this.modelName === "child" &&
      JSON.stringify(messages).includes("task-1")
    )
      throw new Error("MODEL_UNAVAILABLE");
    const afterTool = messages.some((message) => message.getType() === "tool");
    let calls = afterTool
      ? []
      : this.modelName === "parent"
        ? Array.from({ length: 4 }, (_, i) => ({
            id: `delegate-${i}`,
            name: "task",
            args: { subagent_type: "agent_child", description: `task-${i}` },
            type: "tool_call" as const,
          }))
        : [
            {
              id: "same-call",
              name: "allowed",
              args: {},
              type: "tool_call" as const,
            },
          ];
    if (state.sequential && this.modelName === "parent") {
      const results = messages.filter(
        (message) => message.getType() === "tool",
      );
      calls =
        results.length < 2
          ? [
              {
                id: `sequence-${results.length}`,
                name: "task",
                type: "tool_call",
                args: {
                  subagent_type: "agent_child",
                  description: results.length
                    ? `基于前一步结果继续：${results[0].content}`
                    : "stage-one",
                },
              },
            ]
          : [];
    }
    const content = calls.length
      ? ""
      : this.modelName === "parent"
        ? "PARENT_RESULT"
        : "CHILD_RESULT";
    return {
      generations: [
        {
          text: content,
          message: new AIMessage({ content, tool_calls: calls }),
        },
      ],
    };
  }
}
vi.mock("@langchain/openai", () => ({
  ChatOpenAI: class {
    constructor(input: { model: string }) {
      return new ScenarioModel(input.model);
    }
  },
}));
vi.mock("@langchain/mcp-adapters", () => ({
  MultiServerMCPClient: class {
    private readonly headers: Record<string, string>;
    constructor(options: { web_tools: { headers: Record<string, string> } }) {
      this.headers = options.web_tools.headers;
      state.scopes.push(this.headers);
    }
    async getTools() {
      const keys = JSON.parse(
        Buffer.from(this.headers["x-bioaz-tool-scope"], "base64url").toString(),
      ) as string[];
      if (!keys.includes("allowed")) return [];
      return [
        tool(
          async () => {
            state.active++;
            state.peak = Math.max(state.peak, state.active);
            try {
              await new Promise((resolve) => setTimeout(resolve, 20));
              if (state.fatal) throw new Error("AGENT_TOOL_BINDING_INVALID");
              return "TOOL_RESULT";
            } finally {
              state.active--;
            }
          },
          { name: "allowed", description: "test tool", schema: z.object({}) },
        ),
      ];
    }
    async close() {}
  },
}));
vi.mock("../../config/index.js", () => ({
  config: () => ({
    MAX_AGENT_STEPS: 8,
    SUBAGENT_MAX_CONCURRENCY: 3,
    MCP_URL: "http://example.invalid",
    OPENAI_BASE_URL: "http://example.invalid",
    HOST: "127.0.0.1",
    PORT: 4000,
  }),
}));
import {
  executeDeepAgent,
  type DeepAgentExecutionEvent,
} from "./deep-agent-runner.js";

/** 同一个配置重复调用时，只传入任务说明且禁止再次向下委派。 */
function fixture() {
  const child: AgentRuntimeConfig = {
    agentId: "child",
    name: "same-name",
    modelId: "child",
    systemPrompt: "CHILD_PROMPT",
    skills: [],
    toolKeys: ["allowed"],
  };
  child.subagents = [{ ...child, agentId: "grandchild" }];
  return {
    agent: {
      agentId: "parent",
      name: "same-name",
      modelId: "parent",
      systemPrompt: "PARENT_SECRET",
      skills: [],
      toolKeys: [],
      subagents: [child],
    },
    userId: "user",
    runId: "run",
    signal: new AbortController().signal,
    messages: [
      { role: "user" as const, content: { text: "PARENT_HISTORY_SECRET" } },
    ],
  };
}

beforeEach(() => {
  state.active = 0;
  state.peak = 0;
  state.toolsSeen = [];
  state.scopes = [];
  state.messages = [];
  state.fail = false;
  state.fatal = false;
  state.sequential = false;
});
afterEach(() => vi.clearAllMocks());

describe("真实 Deep Agents 委派图", () => {
  it("四次重复委派最多并发三次，隔离上下文和输出并准确归属工具", async () => {
    const events: DeepAgentExecutionEvent[] = [];
    for await (const event of executeDeepAgent({
      ...fixture(),
      onSubtaskEvent: async (event) => {
        events.push(event);
      },
    }))
      events.push(event);
    expect(state.peak).toBe(3);
    expect(
      state.scopes
        .filter((scope) => scope["x-bioaz-agent-id"] === "child")
        .every(
          (scope) =>
            scope["x-bioaz-user-id"] === "user" &&
            scope["x-bioaz-run-id"] === "run",
        ),
    ).toBe(true);
    expect(
      state.toolsSeen
        .filter((item) => item.model === "parent")
        .every((item) => !item.tools.includes("allowed")),
    ).toBe(true);
    expect(events.filter((e) => e.type === "subtask.completed")).toHaveLength(
      4,
    );
    expect(events.filter((e) => e.type === "tool.completed")).toHaveLength(4);
    const toolEvents = events.filter((e) => e.type === "tool.completed");
    expect(new Set(toolEvents.map((e) => e.subtaskId)).size).toBe(4);
    expect(toolEvents.every((e) => Boolean(e.subtaskId))).toBe(true);
    expect(
      events
        .filter((e) => e.type === "message.delta")
        .map((e) => e.delta)
        .join(""),
    ).toBe("PARENT_RESULT");
    expect(
      state.toolsSeen
        .filter((m) => m.model === "child")
        .every((m) => !m.tools.includes("task")),
    ).toBe(true);
    expect(
      state.messages
        .filter((m) => m.model === "child")
        .every(
          (m) =>
            !m.text.includes("PARENT_SECRET") &&
            !m.text.includes("PARENT_HISTORY_SECRET"),
        ),
    ).toBe(true);
  });
  it("串行任务把前一个结果显式传入下一次委派", async () => {
    state.sequential = true;
    const events: DeepAgentExecutionEvent[] = [];
    for await (const event of executeDeepAgent({
      ...fixture(),
      onSubtaskEvent: async (event) => {
        events.push(event);
      },
    }))
      events.push(event);
    const tasks = events.filter((event) => event.type === "subtask.queued");
    expect(tasks).toHaveLength(2);
    expect(tasks[1]).toMatchObject({
      subtask: { task: expect.stringContaining("CHILD_RESULT") },
    });
    expect(state.peak).toBe(1);
  });
  it("取消执行中的子任务后不启动第四个，迟到工具结果不提交成功", async () => {
    const controller = new AbortController();
    const events: DeepAgentExecutionEvent[] = [];
    await expect(async () => {
      for await (const event of executeDeepAgent({
        ...fixture(),
        signal: controller.signal,
        onSubtaskEvent: async (event) => {
          events.push(event);
          if (
            events.filter((item) => item.type === "tool.started").length === 3
          )
            controller.abort(new Error("USER_CANCELLED"));
        },
      }))
        events.push(event);
    }).rejects.toThrow();
    expect(
      events.filter((item) => item.type === "subtask.started"),
    ).toHaveLength(3);
    expect(
      events.filter((item) => item.type === "subtask.completed"),
    ).toHaveLength(0);
  });
  it("局部模型失败作为结果返回主 Agent，其他子任务继续完成", async () => {
    state.fail = true;
    const events: DeepAgentExecutionEvent[] = [];
    for await (const event of executeDeepAgent({
      ...fixture(),
      onSubtaskEvent: async (event) => {
        events.push(event);
      },
    }))
      events.push(event);
    expect(events.filter((e) => e.type === "subtask.failed")).toHaveLength(1);
    expect(events.filter((e) => e.type === "subtask.completed")).toHaveLength(
      3,
    );
    expect(events.at(-1)).toMatchObject({
      type: "execution.completed",
      text: "PARENT_RESULT",
    });
  });
  it("子工具绑定失效即使被图捕获也使整个 Run 失败", async () => {
    state.fatal = true;
    await expect(async () => {
      for await (const event of executeDeepAgent({
        ...fixture(),
        onSubtaskEvent: async () => {},
      }))
        void event;
    }).rejects.toThrow("AGENT_TOOL_BINDING_INVALID");
  });
  it("子任务记录持久化失败不会被模型恢复成成功", async () => {
    await expect(async () => {
      for await (const event of executeDeepAgent({
        ...fixture(),
        onSubtaskEvent: async () => {
          throw new Error("database unavailable");
        },
      }))
        void event;
    }).rejects.toThrow("SUBTASK_PERSISTENCE_FAILED");
  });
});

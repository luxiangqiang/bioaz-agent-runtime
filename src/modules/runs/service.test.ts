import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DeepAgentExecutionEvent } from "../execution/deep-agent-runner.js";
import { runThread, type RunEvent } from "./service.js";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  execute: vi.fn(),
  configuration: vi.fn(),
}));
vi.mock("../../config/index.js", () => ({
  config: () => ({ RUN_TIMEOUT_MS: 10_000, SUBAGENT_RUN_TIMEOUT_MS: 60_000 }),
}));
vi.mock("../../database/index.js", () => ({
  withUser: async (
    _id: string,
    operation: (client: { query: typeof mocks.query }) => unknown,
  ) => operation({ query: mocks.query }),
}));
vi.mock("../agents/service.js", () => ({
  loadAgentConfiguration: mocks.configuration,
}));
vi.mock("../threads/service.js", () => ({
  loadThreadForRun: vi
    .fn()
    .mockResolvedValue({ agent_id: "agent", messages: [] }),
}));
vi.mock("../execution/deep-agent-runner.js", () => ({
  executeDeepAgent: mocks.execute,
}));

/** 将平台执行事件包装成 Runner 的异步生成器替身。 */
function execution(items: DeepAgentExecutionEvent[]) {
  return (async function* () {
    yield* items;
  })();
}

describe("工具 SSE 生命周期", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.query.mockResolvedValue({ rows: [] });
    mocks.configuration.mockResolvedValue({});
  });

  it("发送选择、开始和安全结果，并让失败工具不暴露内部错误", async () => {
    const events: RunEvent[] = [];
    mocks.execute.mockReturnValue(
      execution([
        {
          type: "tool.requested",
          callId: "first",
          name: "get_current_time",
          input: {},
        },
        {
          type: "tool.started",
          callId: "first",
          name: "get_current_time",
          input: {},
        },
        {
          type: "tool.failed",
          callId: "first",
          name: "get_current_time",
          error: new Error("private upstream detail"),
        },
        {
          type: "tool.requested",
          callId: "second",
          name: "get_current_time",
          input: {},
        },
        {
          type: "tool.started",
          callId: "second",
          name: "get_current_time",
          input: {},
        },
        {
          type: "tool.completed",
          callId: "second",
          name: "get_current_time",
          output: { raw: "private raw result" },
          displayName: "Current time",
          result: { summary: "已获取当前时间" },
        },
        { type: "message.delta", delta: "已重试成功" },
        { type: "execution.completed", text: "已重试成功" },
      ]),
    );

    await runThread(
      "user",
      "thread",
      {
        message: "查询时间",
        client_message_id: "86d27f36-af77-4a52-9857-0142404c87ee",
      },
      (event) => {
        events.push(event);
      },
    );

    expect(events.map((event) => event.type)).toEqual([
      "run.started",
      "tool.requested",
      "tool.started",
      "tool.failed",
      "tool.requested",
      "tool.started",
      "tool.completed",
      "message.delta",
      "run.completed",
    ]);
    const first = events[1] as Extract<RunEvent, { type: "tool.requested" }>;
    const second = events[4] as Extract<RunEvent, { type: "tool.requested" }>;
    expect(events[3]).toEqual({
      type: "tool.failed",
      toolCallId: first.toolCallId,
      tool: "get_current_time",
    });
    expect(events[6]).toEqual({
      type: "tool.completed",
      toolCallId: second.toolCallId,
      tool: "get_current_time",
      displayName: "Current time",
      result: { summary: "已获取当前时间" },
    });
    expect(first.toolCallId).not.toBe(second.toolCallId);
    expect(JSON.stringify(events)).not.toContain("private upstream detail");
    expect(JSON.stringify(events)).not.toContain("private raw result");
    expect(
      mocks.query.mock.calls.some(([sql]) => sql.includes("status = 'failed'")),
    ).toBe(true);
  });
  it("有子 Agent 的 Run 使用独立总时限，超时取消且不误用普通 Run 的时限", async () => {
    vi.useFakeTimers();
    try {
      mocks.configuration.mockResolvedValue({ subagents: [{}] });
      mocks.execute.mockImplementation(({ signal }: { signal: AbortSignal }) =>
        (async function* () {
          yield* [];
          await new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true }),
          );
          throw signal.reason;
        })(),
      );
      const events: RunEvent[] = [];
      const pending = runThread(
        "user",
        "thread",
        {
          message: "long task",
          client_message_id: "86d27f36-af77-4a52-9857-0142404c87ee",
        },
        (event) => {
          events.push(event);
        },
      );
      await vi.advanceTimersByTimeAsync(10_001);
      expect(events.at(-1)?.type).toBe("run.started");
      await vi.advanceTimersByTimeAsync(50_000);
      await pending;
      expect(events.at(-1)?.type).toBe("run.cancelled");
    } finally {
      vi.useRealTimers();
    }
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunObserver } from "../execution/deep-agent-runner.js";
import { runThread, type RunEvent } from "./service.js";

const mocks = vi.hoisted(() => ({ query: vi.fn(), execute: vi.fn(), configuration: vi.fn() }));
vi.mock("../../config/index.js", () => ({ config: () => ({ RUN_TIMEOUT_MS: 10_000 }) }));
vi.mock("../../database/index.js", () => ({
  withUser: async (_id: string, operation: (client: { query: typeof mocks.query }) => unknown) => operation({ query: mocks.query }),
}));
vi.mock("../agents/service.js", () => ({ loadAgentConfiguration: mocks.configuration }));
vi.mock("../threads/service.js", () => ({ loadThreadForRun: vi.fn().mockResolvedValue({ agent_id: "agent", messages: [] }) }));
vi.mock("../execution/deep-agent-runner.js", () => ({ executeDeepAgent: mocks.execute }));

describe("工具 SSE 生命周期", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.query.mockResolvedValue({ rows: [] }); mocks.configuration.mockResolvedValue({}); });

  it("工具失败后立即发送独立事件，即使 Agent 恢复并成功回复", async () => {
    const events: RunEvent[] = [];
    mocks.execute.mockImplementation(async ({ observer }: { observer: RunObserver }) => {
      await observer.onToolStart("first", "get_current_time", {});
      await observer.onToolError("first", new Error("private upstream detail"));
      expect(events.map((event) => event.type)).toEqual(["run.started", "tool.started", "tool.failed"]);
      await observer.onToolStart("second", "get_current_time", {});
      await observer.onToolEnd("second", { text: "ok" });
      await observer.onText("已重试成功");
      return "已重试成功";
    });
    await runThread("user", "thread", { message: "查询时间", client_message_id: "86d27f36-af77-4a52-9857-0142404c87ee" }, (event) => { events.push(event); });
    expect(events.map((event) => event.type)).toEqual(["run.started", "tool.started", "tool.failed", "tool.started", "tool.completed", "message.delta", "run.completed"]);
    const first = events[1] as Extract<RunEvent, { type: "tool.started" }>;
    const second = events[3] as Extract<RunEvent, { type: "tool.started" }>;
    expect(events[2]).toEqual({ type: "tool.failed", toolCallId: first.toolCallId, tool: "get_current_time" });
    expect(events[4]).toEqual({ type: "tool.completed", toolCallId: second.toolCallId, tool: "get_current_time" });
    expect(first.toolCallId).not.toBe(second.toolCallId);
    expect(JSON.stringify(events)).not.toContain("private upstream detail");
    expect(mocks.query.mock.calls.some(([sql]) => sql.includes("status = 'failed'"))).toBe(true);
  });
});

import { beforeEach, describe, expect, it, vi } from "vitest";
import { getThread } from "./service.js";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("../../database/index.js", () => ({
  withUser: async (
    _userId: string,
    operation: (client: { query: typeof mocks.query }) => unknown,
  ) => operation({ query: mocks.query }),
}));

describe("会话历史工具调用", () => {
  beforeEach(() => vi.clearAllMocks());

  it("把同一 Run 的工具审计挂到对应助手消息，并保留数据库顺序", async () => {
    const toolCalls = [
      { id: "audit-1", name: "get_current_time", status: "completed" },
      { id: "audit-2", name: "get_weather", status: "failed" },
    ];
    mocks.query
      .mockResolvedValueOnce({
        rowCount: 1,
        rows: [{ id: "thread", title: "测试会话" }],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: "assistant-message",
            runId: "run-1",
            role: "assistant",
            content: { text: "完成" },
            toolCalls,
          },
        ],
      });

    const thread = await getThread("user", "thread");

    expect(thread.messages[0].toolCalls).toEqual(toolCalls);
    const historySql = mocks.query.mock.calls[1][0] as string;
    expect(historySql).toContain("audit.run_id = m.run_id");
    expect(historySql).toContain("ORDER BY audit.started_at, audit.id");
    expect(historySql).toContain("WHEN audit.status = 'running' THEN 'interrupted'");
  });
});

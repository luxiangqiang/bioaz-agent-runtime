import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DeepAgentExecutionEvent } from "../src/modules/execution/deep-agent-runner.js";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../src/config/index.js", () => ({
  config: () => ({
    DATABASE_URL:
      process.env.RUNTIME_DATABASE_TEST_URL ??
      "postgres://unused:unused@localhost/unused",
    RUN_MAX_CONCURRENCY: 10,
    USER_RUN_MAX_CONCURRENCY: 2,
    RUN_MAX_QUEUED: 20,
    USER_RUN_MAX_QUEUED: 2,
    RUN_QUEUE_TIMEOUT_MS: 1800000,
    allowedModels: ["test-model"],
    RUN_TIMEOUT_MS: 10_000,
    SUBAGENT_RUN_TIMEOUT_MS: 10_000,
  }),
}));
vi.mock("../src/modules/execution/deep-agent-runner.js", () => ({
  executeDeepAgent: mocks.execute,
}));
import { runtimePool, transaction, withUser } from "../src/database/index.js";
import {
  createAgent,
  updateAgent,
  deleteAgent,
  loadAgentConfiguration,
  listAvailableAgents,
} from "../src/modules/agents/service.js";
import { createThread, getThread } from "../src/modules/threads/service.js";
import { runThread, type RunEvent } from "./run-helper.js";
import {
  startBackgroundRuntime,
  stopBackgroundRuntime,
} from "../src/modules/runs/service.js";

const suite = process.env.RUNTIME_DATABASE_TEST_URL ? describe : describe.skip;
suite("子 Agent 配置、执行历史与 RLS", () => {
  const ids: string[] = [];
  const user = randomUUID();
  /** 只创建本测试拥有的配置，结束后按 ID 清理。 */
  async function agent(extra: Record<string, unknown> = {}) {
    const value = await createAgent({
      name: `subagent-test-${randomUUID()}`,
      systemPrompt: "old",
      modelId: "test-model",
      ...extra,
    });
    ids.push(value.id);
    return value;
  }
  beforeAll(async () => {
    await startBackgroundRuntime(() => undefined);
  });
  afterAll(async () => {
    await stopBackgroundRuntime();
    await transaction(async (client) => {
      await client.query("SELECT set_config('app.maintenance','on',true)");
      await client.query("DELETE FROM threads WHERE agent_id=ANY($1::uuid[])", [
        ids,
      ]);
      await client.query(
        "DELETE FROM agent_definitions WHERE id=ANY($1::uuid[])",
        [ids],
      );
    });
    await runtimePool.end();
  });
  it("复用一个仅委派 Agent，固定当前配置且不递归校验下级", async () => {
    const grandchild = await agent({ enabled: false });
    const child = await agent({
      allowDirectChat: false,
      subagentIds: [grandchild.id],
      toolKeys: ["child-tool"],
    });
    const parent = await agent({
      subagentIds: [child.id],
      toolKeys: ["parent-tool"],
    });
    const second = await agent({ subagentIds: [child.id] });
    const snapshot = await loadAgentConfiguration(parent.id);
    expect(snapshot.toolKeys).toEqual(["parent-tool"]);
    expect(snapshot.subagents?.[0]).toMatchObject({
      agentId: child.id,
      toolKeys: ["child-tool"],
      systemPrompt: "old",
    });
    expect(snapshot.subagents?.[0].subagents).toBeUndefined();
    expect(
      (await loadAgentConfiguration(second.id)).subagents?.[0].agentId,
    ).toBe(child.id);
    await updateAgent(child.id, { ...child, systemPrompt: "new" });
    expect(snapshot.subagents?.[0].systemPrompt).toBe("old");
    expect(
      (await loadAgentConfiguration(parent.id)).subagents?.[0].systemPrompt,
    ).toBe("new");
    await deleteAgent(child.id);
    await expect(loadAgentConfiguration(parent.id)).rejects.toMatchObject({
      code: "AGENT_SUBAGENT_BINDING_INVALID",
    });
  });
  it("关闭直接对话后首页隐藏，历史可读但新会话和旧会话新 Run 均拒绝", async () => {
    const definition = await agent();
    const thread = await createThread(user, { agentId: definition.id });
    await updateAgent(definition.id, { ...definition, allowDirectChat: false });
    expect(
      (await listAvailableAgents()).some((item) => item.id === definition.id),
    ).toBe(false);
    await expect(
      createThread(user, { agentId: definition.id }),
    ).rejects.toMatchObject({ code: "AGENT_NOT_AVAILABLE" });
    const events: RunEvent[] = [];
    await runThread(
      user,
      thread.id,
      { message: "hello", client_message_id: randomUUID() },
      (event) => {
        events.push(event);
      },
    );
    expect(events.at(-1)).toMatchObject({
      type: "run.failed",
      error: "AGENT_DIRECT_CHAT_DISABLED",
    });
    expect((await getThread(user, thread.id)).messages).toHaveLength(1);
  });
  it("拒绝重复和自关联，并回滚完整配置更新", async () => {
    const definition = await agent();
    const child = await agent();
    await expect(
      updateAgent(definition.id, {
        ...definition,
        name: "rollback",
        subagentIds: [definition.id],
      }),
    ).rejects.toMatchObject({ code: "AGENT_SELF_DELEGATION" });
    await expect(
      updateAgent(definition.id, {
        ...definition,
        subagentIds: [child.id, child.id],
      }),
    ).rejects.toThrow();
    expect((await loadAgentConfiguration(definition.id)).name).toBe(
      definition.name,
    );
  });
  it("Run 失败后保留已完成子任务及工具摘要，其他用户无法读取", async () => {
    const child = await agent({ allowDirectChat: false });
    const parent = await agent({ subagentIds: [child.id] });
    const thread = await createThread(user, { agentId: parent.id });
    const subtask = {
      id: randomUUID(),
      agentId: child.id,
      agentName: child.name,
      task: "查询",
      status: "queued" as const,
    };
    mocks.execute.mockImplementation(
      ({
        onSubtaskEvent,
      }: {
        onSubtaskEvent: (event: DeepAgentExecutionEvent) => Promise<void>;
      }) =>
        (async function* () {
          yield* [];
          await onSubtaskEvent({ type: "subtask.queued", subtask });
          await onSubtaskEvent({
            type: "subtask.started",
            subtask: { ...subtask, status: "running" },
          });
          await onSubtaskEvent({
            type: "tool.started",
            subtaskId: subtask.id,
            callId: "scoped-call",
            name: "time",
            input: { private: "private-input" },
          });
          await onSubtaskEvent({
            type: "tool.completed",
            subtaskId: subtask.id,
            callId: "scoped-call",
            name: "time",
            output: "private-output",
            result: { summary: "safe-summary" },
          });
          await onSubtaskEvent({
            type: "subtask.completed",
            subtask: {
              ...subtask,
              status: "completed",
              result: "child-result",
            },
          });
          throw new Error("parent-failure");
        })(),
    );
    await runThread(
      user,
      thread.id,
      { message: "hello", client_message_id: randomUUID() },
      () => {},
    );
    const history = await getThread(user, thread.id);
    expect(history.messages).toHaveLength(1);
    expect(history.runs[0]).toMatchObject({
      status: "failed",
      subtasks: [
        {
          status: "completed",
          result: "child-result",
          toolCalls: [{ result: { summary: "safe-summary" } }],
        },
      ],
    });
    expect(JSON.stringify(history)).not.toContain("private-input");
    expect(JSON.stringify(history)).not.toContain("private-output");
    const other = randomUUID();
    expect(
      (
        await withUser(other, (client) =>
          client.query("SELECT id FROM subtasks WHERE id=$1", [subtask.id]),
        )
      ).rows,
    ).toEqual([]);
    await expect(getThread(other, thread.id)).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    const otherThread = await createThread(user, { agentId: parent.id });
    await expect(
      withUser(user, (client) =>
        client.query(
          `INSERT INTO tool_call_audits(user_id,thread_id,run_id,subtask_id,tool_key,status)
      VALUES ($1,$2,$3,$4,'x','running')`,
          [user, otherThread.id, history.runs[0].id, subtask.id],
        ),
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });
  it("用户取消取消已排队子任务，保存终态并发送子任务取消事件", async () => {
    const child = await agent();
    const parent = await agent({ subagentIds: [child.id] });
    const thread = await createThread(user, { agentId: parent.id });
    const controller = new AbortController();
    mocks.execute.mockImplementation(
      ({
        onSubtaskEvent,
      }: {
        onSubtaskEvent: (event: DeepAgentExecutionEvent) => Promise<void>;
      }) =>
        (async function* () {
          yield* [];
          await onSubtaskEvent({
            type: "subtask.queued",
            subtask: {
              id: randomUUID(),
              agentId: child.id,
              agentName: child.name,
              task: "queued",
              status: "queued",
            },
          });
          controller.abort(new Error("RUN_CANCELLED"));
          throw controller.signal.reason;
        })(),
    );
    const events: RunEvent[] = [];
    await runThread(
      user,
      thread.id,
      { message: "hello", client_message_id: randomUUID() },
      (event) => {
        events.push(event);
      },
      controller.signal,
    );
    expect(events.some((event) => event.type === "subtask.cancelled")).toBe(
      true,
    );
    expect((await getThread(user, thread.id)).runs[0]).toMatchObject({
      status: "cancelled",
      subtasks: [{ status: "cancelled" }],
    });
  });
});

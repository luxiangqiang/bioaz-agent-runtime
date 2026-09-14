import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Client } from "pg";
import type { AgentRuntimeConfig } from "../src/modules/agents/service.js";

const mocks = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("../src/config/index.js", () => ({
  config: () => ({
    DATABASE_URL:
      process.env.RUNTIME_DATABASE_TEST_URL ??
      "postgres://unused:unused@localhost/unused",
    WEB_BASE_URL: "http://localhost:3001",
    allowedModels: ["test-model"],
    RUN_TIMEOUT_MS: 10000,
    SUBAGENT_RUN_TIMEOUT_MS: 10000,
    RUN_MAX_CONCURRENCY: 2,
    USER_RUN_MAX_CONCURRENCY: 1,
    RUN_MAX_QUEUED: 2,
    USER_RUN_MAX_QUEUED: 1,
    RUN_QUEUE_TIMEOUT_MS: 10000,
  }),
}));
vi.mock("../src/modules/execution/deep-agent-runner.js", () => ({
  executeDeepAgent: mocks.execute,
}));
import { runtimePool, transaction, withUser } from "../src/database/index.js";
import { createAgent, updateAgent } from "../src/modules/agents/service.js";
import {
  createThread,
  deleteThread,
  getThread,
} from "../src/modules/threads/service.js";
import {
  submitRun,
  cancelRun,
  startBackgroundRuntime,
  stopBackgroundRuntime,
  backgroundReady,
} from "../src/modules/runs/service.js";
import { getRunSnapshot, readRunEvents } from "../src/modules/runs/events.js";
import { createApp } from "../src/app.js";

const suite = process.env.RUNTIME_DATABASE_TEST_URL ? describe : describe.skip;
suite("后台任务数据库、HTTP 与恢复边界", () => {
  const definitions: string[] = [];
  const submitted: Array<{ id: string; user: string }> = [];
  const gates = new Map<string, () => void>();
  const seen = new Map<string, AgentRuntimeConfig>();
  const failures: unknown[] = [];

  /** 仅创建本测试拥有的配置和会话。 */
  async function fixture(
    user = randomUUID(),
    extra: Record<string, unknown> = {},
  ) {
    const agent = await createAgent({
      name: `bg-${randomUUID()}`,
      systemPrompt: "original",
      modelId: "test-model",
      ...extra,
    });
    definitions.push(agent.id);
    const thread = await createThread(user, { agentId: agent.id });
    return { user, agent, thread };
  }
  /** 注册接收结果，清理时显式停止所有仍在执行的测试任务。 */
  async function submit(
    f: Awaited<ReturnType<typeof fixture>>,
    message = "hello",
    key = randomUUID(),
  ) {
    const run = await submitRun(f.user, f.thread.id, {
      message,
      client_message_id: key,
    });
    submitted.push({ id: run.id, user: f.user });
    return run;
  }
  /** 等待数据库终态，避免将模型替身结束误当作事务已提交。 */
  async function ended(user: string, id: string) {
    await vi.waitFor(async () =>
      expect(["completed", "failed", "cancelled"]).toContain(
        (await getRunSnapshot(user, id)).status,
      ),
    );
    return getRunSnapshot(user, id);
  }

  beforeAll(async () => {
    await startBackgroundRuntime((error) => failures.push(error));
    mocks.execute.mockImplementation(
      ({
        runId,
        agent,
        signal,
      }: {
        runId: string;
        agent: AgentRuntimeConfig;
        signal: AbortSignal;
      }) =>
        (async function* () {
          seen.set(runId, agent);
          yield {
            type: "tool.requested",
            callId: "tool",
            name: "test_tool",
            input: { secret: "PRIVATE_ARGUMENT" },
          } as const;
          yield {
            type: "tool.completed",
            callId: "tool",
            name: "test_tool",
            output: { secret: "PRIVATE_RESULT" },
            result: { summary: "safe result" },
          } as const;
          yield { type: "message.delta", delta: "partial" } as const;
          await new Promise<void>((resolve) => {
            const finish = () => {
              signal.removeEventListener("abort", finish);
              resolve();
            };
            gates.set(runId, finish);
            signal.addEventListener("abort", finish, { once: true });
            if (signal.aborted) finish();
          });
          signal.throwIfAborted();
          yield {
            type: "execution.completed",
            text: "canonical final",
          } as const;
        })(),
    );
  });
  afterEach(async () => {
    for (const run of submitted.splice(0)) {
      await cancelRun(run.user, run.id).catch(() => undefined);
      await ended(run.user, run.id);
    }
    expect(failures).toEqual([]);
  });
  afterAll(async () => {
    await stopBackgroundRuntime();
    await transaction(async (client) => {
      await client.query("SELECT set_config('app.maintenance','on',true)");
      await client.query("DELETE FROM threads WHERE agent_id=ANY($1::uuid[])", [
        definitions,
      ]);
      await client.query(
        "DELETE FROM agent_definitions WHERE id=ANY($1::uuid[])",
        [definitions],
      );
    });
    await runtimePool.end();
  });

  it("同键并发接收只产生一个 Run，相同键不同输入拒绝且同会话不能并发", async () => {
    const f = await fixture();
    const key = randomUUID();
    const [a, b] = await Promise.all([
      submit(f, "hello", key),
      submit(f, "hello", key),
    ]);
    expect(a.id).toBe(b.id);
    await expect(
      submitRun(f.user, f.thread.id, {
        message: "different",
        client_message_id: key,
      }),
    ).rejects.toMatchObject({ code: "RUN_IDEMPOTENCY_CONFLICT" });
    await expect(submit(f)).rejects.toMatchObject({
      code: "RUN_ALREADY_EXISTS",
    });
    const counts = await withUser(f.user, (client) =>
      client.query(
        "SELECT count(*)::int AS count FROM messages WHERE thread_id=$1 AND role='user'",
        [f.thread.id],
      ),
    );
    expect(counts.rows[0].count).toBe(1);
  });

  it("运行 2 个、排队 2 个后拒绝新请求，不留下消息或任务；取消排队归还名额", async () => {
    const a = await fixture();
    const b = await fixture();
    await submit(a);
    await submit(b);
    const a2 = await fixture(a.user);
    const b2 = await fixture(b.user);
    const qa = await submit(a2);
    await submit(b2);
    const c = await fixture();
    await expect(submit(c)).rejects.toMatchObject({ code: "RUN_QUEUE_FULL" });
    const empty = await getThread(c.user, c.thread.id);
    expect(empty.messages).toHaveLength(0);
    expect(empty.runs).toHaveLength(0);
    await cancelRun(a.user, qa.id);
    expect((await ended(a.user, qa.id)).status).toBe("cancelled");
    expect((await submit(c)).status).toBe("queued");
  });

  it("出队使用提交快照，排队期间修改提示词不会改变已经接收的 Run", async () => {
    const blocker = await fixture();
    const a = await submit(blocker);
    const queued = await fixture(blocker.user);
    const b = await submit(queued);
    await updateAgent(queued.agent.id, {
      ...queued.agent,
      systemPrompt: "modified after acceptance",
    });
    await vi.waitFor(() => expect(gates.has(a.id)).toBe(true));
    gates.get(a.id)!();
    await ended(blocker.user, a.id);
    await vi.waitFor(() => expect(seen.has(b.id)).toBe(true));
    expect(seen.get(b.id)?.systemPrompt).toBe("original");
  });

  it.each(["parent", "child"])(
    "排队期间停用 %s 会阻止任务开始",
    async (kind) => {
      const blocker = await fixture();
      const a = await submit(blocker);
      const child = await fixture();
      const queued = await fixture(blocker.user, {
        subagentIds: [child.agent.id],
      });
      const b = await submit(queued);
      const target = kind === "parent" ? queued.agent : child.agent;
      await updateAgent(target.id, { ...target, enabled: false });
      await vi.waitFor(() => expect(gates.has(a.id)).toBe(true));
      gates.get(a.id)!();
      const result = await ended(queued.user, b.id);
      expect(result).toMatchObject({
        status: "failed",
        error: "AGENT_DISABLED",
      });
      expect(seen.has(b.id)).toBe(false);
    },
  );

  it("快照游标和重放连续，完成文本替换草稿；事件、查询、取消都不能跨用户", async () => {
    const f = await fixture();
    const run = await submit(f);
    await vi.waitFor(async () =>
      expect((await getRunSnapshot(f.user, run.id)).text).toBe("partial"),
    );
    const snapshot = await getRunSnapshot(f.user, run.id);
    expect(snapshot.toolCalls).toMatchObject([
      { status: "completed", result: { summary: "safe result" } },
    ]);
    const another = randomUUID();
    await expect(getRunSnapshot(another, run.id)).rejects.toMatchObject({
      status: 404,
    });
    await expect(readRunEvents(another, run.id, 0)).rejects.toMatchObject({
      status: 404,
    });
    await expect(cancelRun(another, run.id)).rejects.toMatchObject({
      status: 404,
    });
    await expect(deleteThread(f.user, f.thread.id)).rejects.toMatchObject({
      code: "THREAD_HAS_ACTIVE_RUN",
    });
    gates.get(run.id)!();
    expect((await ended(f.user, run.id)).text).toBe("canonical final");
    const tail = await readRunEvents(f.user, run.id, snapshot.cursor);
    expect(tail.events[0].seq).toBe(snapshot.cursor + 1);
    expect(tail.events.at(-1)).toMatchObject({
      type: "run.completed",
      text: "canonical final",
    });
    const all = await readRunEvents(f.user, run.id, 0);
    expect(all.events.map((event) => event.seq)).toEqual(
      all.events.map((_, i) => i + 1),
    );
    expect(JSON.stringify(all)).not.toContain("PRIVATE_");
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE_");
    await expect(
      readRunEvents(f.user, run.id, all.cursor + 1),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("关闭 HTTP SSE 后任务仍运行，重连可以补齐离线期间完成的事件", async () => {
    const server = createApp().listen(0, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("missing address");
      const f = await fixture();
      const headers = {
        origin: "http://localhost:3001",
        "x-bioaz-user-id": f.user,
        "x-bioaz-role": "user",
        "x-bioaz-session-version": "1",
        "content-type": "application/json",
      };
      const base = `http://127.0.0.1:${address.port}`;
      const accepted = await fetch(`${base}/v1/threads/${f.thread.id}/runs`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          message: "hello",
          client_message_id: randomUUID(),
        }),
      });
      expect(accepted.status).toBe(202);
      const run = (await accepted.json()) as { id: string };
      submitted.push({ id: run.id, user: f.user });
      const disconnected = new AbortController();
      const stream = await fetch(`${base}/v1/runs/${run.id}/events?after=0`, {
        headers,
        signal: disconnected.signal,
      });
      const reader = stream.body!.getReader();
      await reader.read();
      disconnected.abort();
      await reader.cancel().catch(() => undefined);
      await vi.waitFor(() => expect(gates.has(run.id)).toBe(true));
      await delay(40);
      expect((await getRunSnapshot(f.user, run.id)).status).toBe("running");
      gates.get(run.id)!();
      await ended(f.user, run.id);
      const replay = await fetch(`${base}/v1/runs/${run.id}/events?after=0`, {
        headers,
      });
      expect(await replay.text()).toContain("canonical final");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("单实例数据库锁拒绝第二持有者；重启将遗留排队和运行任务全部标记中断", async () => {
    const second = new Client({
      connectionString: process.env.RUNTIME_DATABASE_TEST_URL,
    });
    await second.connect();
    try {
      expect(
        (
          await second.query(
            "SELECT pg_try_advisory_lock(1112097114,1) AS locked",
          )
        ).rows[0].locked,
      ).toBe(false);
    } finally {
      await second.end();
    }
    await stopBackgroundRuntime();
    const records: Array<{ id: string; user: string }> = [];
    for (const status of ["queued", "running"]) {
      const f = await fixture();
      const id = randomUUID();
      await withUser(f.user, (client) =>
        client.query(
          "INSERT INTO runs(id,user_id,thread_id,client_message_id,status,draft_text) VALUES($1,$2,$3,$4,$5,'saved draft')",
          [id, f.user, f.thread.id, randomUUID(), status],
        ),
      );
      records.push({ id, user: f.user });
    }
    await startBackgroundRuntime((error) => failures.push(error));
    expect(backgroundReady()).toBe(true);
    for (const record of records)
      expect(await getRunSnapshot(record.user, record.id)).toMatchObject({
        status: "failed",
        error: "RUNTIME_INTERRUPTED",
        text: "saved draft",
      });
  });
});

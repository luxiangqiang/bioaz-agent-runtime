import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AgentRuntimeConfig } from "../src/modules/agents/service.js";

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
  }),
}));
vi.mock("../src/modules/execution/deep-agent-runner.js", () => ({
  executeDeepAgent: mocks.execute,
}));
import {
  query,
  runtimePool,
  transaction,
  withUser,
} from "../src/database/index.js";
import {
  createAgent,
  deleteAgent,
  listAvailableAgents,
  updateAgent,
  loadAgentConfiguration,
} from "../src/modules/agents/service.js";
import {
  createSkill,
  deleteSkill,
  updateSkill,
} from "../src/modules/skills/service.js";
import { createThread, getThread } from "../src/modules/threads/service.js";
import { runThread, type RunEvent } from "./run-helper.js";
import {
  startBackgroundRuntime,
  stopBackgroundRuntime,
} from "../src/modules/runs/service.js";

const suite = process.env.RUNTIME_DATABASE_TEST_URL ? describe : describe.skip;
suite("实时配置与删除的真实数据库边界", () => {
  const agents: string[] = [];
  const skills: string[] = [];
  const userId = randomUUID();
  const input = {
    name: "live test",
    systemPrompt: "old prompt",
    modelId: "test-model",
  };

  /** 创建独立配置，清理仅操作本测试记录。 */
  async function fixture() {
    const skill = await createSkill({
      name: randomUUID(),
      content: "old skill",
    });
    skills.push(skill.id);
    const agent = await createAgent({ ...input, skillIds: [skill.id] });
    agents.push(agent.id);
    const thread = await createThread(userId, { agentId: agent.id });
    return { skill, agent, thread };
  }

  /** 收集真实 Run 服务的事件，模型执行使用替身观察配置。 */
  async function run(threadId: string, messageId = randomUUID()) {
    const events: RunEvent[] = [];
    await runThread(
      userId,
      threadId,
      { message: "test", client_message_id: messageId },
      (event) => {
        events.push(event);
      },
    );
    return events;
  }

  /** 为真实 Run 服务提供最小的异步执行结果。 */
  function answer(text: string) {
    return (async function* () {
      yield { type: "message.delta", delta: text } as const;
      yield { type: "execution.completed", text } as const;
    })();
  }

  beforeAll(async () => {
    await startBackgroundRuntime(() => undefined);
  });
  afterAll(async () => {
    await stopBackgroundRuntime();
    await transaction(async (client) => {
      await client.query("SELECT set_config('app.maintenance', 'on', true)");
      await client.query(
        "DELETE FROM threads WHERE agent_id = ANY($1::uuid[])",
        [agents],
      );
      await client.query(
        "DELETE FROM agent_definitions WHERE id = ANY($1::uuid[])",
        [agents],
      );
      await client.query(
        "DELETE FROM skill_definitions WHERE id = ANY($1::uuid[])",
        [skills],
      );
    });
    await runtimePool.end();
  });

  it("保存即可创建会话，同一 Thread 下一次 Run 获取最新字段、Skill 内容和全部关系", async () => {
    const { agent, skill, thread } = await fixture();
    expect(
      (await listAvailableAgents()).some((item) => item.id === agent.id),
    ).toBe(true);
    const seen: AgentRuntimeConfig[] = [];
    mocks.execute.mockImplementation(
      ({ agent: config }: { agent: AgentRuntimeConfig }) => {
        seen.push(config);
        return answer("ok");
      },
    );
    expect((await run(thread.id)).at(-1)?.type).toBe("run.completed");
    await updateSkill(skill.id, { ...skill, content: "new skill" });
    await updateAgent(agent.id, {
      ...agent,
      systemPrompt: "new prompt",
      toolKeys: ["arbitrary-tool"],
    });
    await run(thread.id);
    expect(seen[0].systemPrompt).toBe("old prompt");
    expect(seen[0].skills[0].content).toBe("old skill");
    expect(seen[1]).toMatchObject({
      systemPrompt: "new prompt",
      toolKeys: ["arbitrary-tool"],
    });
    expect(seen[1].skills[0].content).toBe("new skill");
    await updateAgent(agent.id, { ...agent, skillIds: [], toolKeys: [] });
    await run(thread.id);
    expect(seen[2]).toMatchObject({ skills: [], toolKeys: [] });
  });

  it("工具过程写入审计表，并通过 Run 归入最终助手回复", async () => {
    const { thread } = await fixture();
    mocks.execute.mockReturnValue(
      (async function* () {
        yield {
          type: "tool.requested",
          callId: "sdk-call",
          name: "get_current_time",
          input: { timezone: "Asia/Shanghai" },
        } as const;
        yield {
          type: "tool.started",
          callId: "sdk-call",
          name: "get_current_time",
          input: { timezone: "Asia/Shanghai" },
        } as const;
        yield {
          type: "tool.completed",
          callId: "sdk-call",
          name: "get_current_time",
          output: { text: "2026-09-09 12:00" },
        } as const;
        yield { type: "message.delta", delta: "现在是 12 点" } as const;
        yield { type: "execution.completed", text: "现在是 12 点" } as const;
      })(),
    );

    await run(thread.id);

    const history = await getThread(userId, thread.id);
    const assistant = history.messages.find(
      (message: { role: string }) => message.role === "assistant",
    );
    if (!assistant) throw new Error("测试 Run 未生成助手消息");
    expect(assistant).toMatchObject({
      content: { text: "现在是 12 点" },
      toolCalls: [
        expect.objectContaining({
          name: "get_current_time",
          status: "completed",
        }),
      ],
    });
    const audits = await withUser(userId, (client) =>
      client.query(
        `SELECT status, arguments, result
           FROM tool_call_audits
          WHERE run_id = $1`,
        [assistant.runId],
      ),
    );
    expect(audits.rows).toEqual([
      {
        status: "completed",
        arguments: { timezone: "Asia/Shanghai" },
        result: { text: "2026-09-09 12:00" },
      },
    ]);
  });

  it.each(["disable", "delete"])(
    "Skill %s 后保留关系，下一次 Run 持久化失败并允许管理员继续保存绑定",
    async (action) => {
      const { agent, skill, thread } = await fixture();
      if (action === "delete") await deleteSkill(skill.id);
      else await updateSkill(skill.id, { ...skill, enabled: false });
      await expect(
        updateAgent(agent.id, { ...agent, name: "renamed" }),
      ).resolves.toMatchObject({ skillIds: [skill.id] });
      const events = await run(thread.id);
      expect(events.at(-1)).toMatchObject({
        type: "run.failed",
        error: "AGENT_SKILL_BINDING_INVALID",
      });
      const rows = await withUser(userId, (client) =>
        client.query(
          "SELECT status, error_code FROM runs WHERE thread_id = $1",
          [thread.id],
        ),
      );
      expect(rows.rows).toEqual([
        { status: "failed", error_code: "AGENT_SKILL_BINDING_INVALID" },
      ]);
      expect((await getThread(userId, thread.id)).messages).toHaveLength(1);
      await updateAgent(agent.id, { ...agent, skillIds: [] });
      mocks.execute.mockImplementation(() => answer("fixed"));
      expect((await run(thread.id)).at(-1)?.type).toBe("run.completed");
    },
  );

  it("伪造 Skill UUID 被本地外键拒绝，字段与关系整体回滚", async () => {
    const { agent } = await fixture();
    await expect(
      updateAgent(agent.id, {
        ...agent,
        name: "must rollback",
        skillIds: [randomUUID()],
      }),
    ).rejects.toMatchObject({ code: "23503" });
    expect(await loadAgentConfiguration(agent.id)).toMatchObject({
      name: input.name,
    });
  });

  it("删除 Agent 后会话和消息可读，禁止新 Run 和改绑", async () => {
    const { agent, thread } = await fixture();
    await deleteAgent(agent.id);
    expect((await getThread(userId, thread.id)).id).toBe(thread.id);
    expect((await run(thread.id)).at(-1)).toMatchObject({
      error: "AGENT_DISABLED",
    });
    await expect(
      createThread(userId, { agentId: agent.id }),
    ).rejects.toMatchObject({ code: "AGENT_NOT_AVAILABLE" });
  });

  it("失败 Run 保持消息幂等，未知 Tool 保存成功后可记录运行失败", async () => {
    const { agent, thread } = await fixture();
    await updateAgent(agent.id, { ...agent, toolKeys: ["not-registered"] });
    mocks.execute.mockImplementation(() =>
      (async function* () {
        yield* [];
        throw new Error("AGENT_TOOL_BINDING_INVALID");
      })(),
    );
    const messageId = randomUUID();
    expect((await run(thread.id, messageId)).at(-1)).toMatchObject({
      error: "AGENT_TOOL_BINDING_INVALID",
    });
    expect((await run(thread.id, messageId)).at(-1)).toMatchObject({
      error: "AGENT_TOOL_BINDING_INVALID",
    });
  });

  it("未提交的字段和关系不泄露给配置快照，提交后整体可见", async () => {
    const { agent } = await fixture();
    const writer = await runtimePool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(
        "UPDATE agent_definitions SET system_prompt = 'committed' WHERE id = $1",
        [agent.id],
      );
      await writer.query("DELETE FROM agent_skills WHERE agent_id = $1", [
        agent.id,
      ]);
      expect(await loadAgentConfiguration(agent.id)).toMatchObject({
        systemPrompt: "old prompt",
        skills: [{ content: "old skill" }],
      });
      await writer.query("COMMIT");
      expect(await loadAgentConfiguration(agent.id)).toMatchObject({
        systemPrompt: "committed",
        skills: [],
      });
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
    }
  });

  it("保存不执行模型业务校验，Run 启动时明确拒绝不可用模型", async () => {
    const { agent } = await fixture();
    await updateAgent(agent.id, { ...agent, modelId: "not-allowed" });
    await expect(loadAgentConfiguration(agent.id)).rejects.toMatchObject({
      code: "MODEL_NOT_ALLOWED",
    });
    expect(
      (
        await query("SELECT model_id FROM agent_definitions WHERE id = $1", [
          agent.id,
        ])
      ).rows[0].model_id,
    ).toBe("not-allowed");
  });
});

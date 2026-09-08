import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";

// 显式测试连接才访问数据库；所有写入都带独立 ID，清理仅针对本测试创建的记录。
vi.mock("../src/config/index.js", () => ({ config: () => ({
  DATABASE_URL: process.env.RUNTIME_DATABASE_TEST_URL ?? "postgres://unused:unused@localhost/unused",
  allowedModels: ["test-model"],
}) }));
vi.mock("../src/modules/tools/catalog-service.js", () => ({ refreshToolCatalog: vi.fn() }));
import { query, runtimePool, transaction } from "../src/database/index.js";
import { createAgent, deleteAgent, listAdminAgents, listPublishedAgents, publishAgent, updateAgent, assertAgentRunnable, loadAgentVersion } from "../src/modules/agents/service.js";
import { createSkill, deleteSkill, listSkills, publishSkill, updateSkill } from "../src/modules/skills/service.js";
import { createThread, getThread } from "../src/modules/threads/service.js";

const suite = process.env.RUNTIME_DATABASE_TEST_URL ? describe : describe.skip;
suite("管理配置删除的真实数据库边界", () => {
  let agentId: string | undefined;
  let skillId: string | undefined;
  const userId = randomUUID();
  const agentInput = { name: `delete-test-${randomUUID()}`, systemPrompt: "test", modelId: "test-model" };
  const skillInput = { name: `delete-test-${randomUUID()}`, content: "preserved skill content" };

  afterAll(async () => {
    await transaction(async (client) => {
      await client.query("SELECT set_config('app.maintenance', 'on', true)");
      if (agentId) {
        await client.query("DELETE FROM threads WHERE agent_id = $1", [agentId]);
        await client.query("UPDATE agent_definitions SET latest_published_version_id = NULL WHERE id = $1", [agentId]);
        await client.query("DELETE FROM agent_versions WHERE agent_id = $1", [agentId]);
        await client.query("DELETE FROM agent_definitions WHERE id = $1", [agentId]);
      }
      if (skillId) {
        await client.query("UPDATE skill_definitions SET latest_published_version_id = NULL WHERE id = $1", [skillId]);
        await client.query("DELETE FROM skill_versions WHERE skill_id = $1", [skillId]);
        await client.query("DELETE FROM skill_definitions WHERE id = $1", [skillId]);
      }
    });
    await runtimePool.end();
  });

  it("删除已发布 Agent/Skill 后保留版本与会话，阻止重新发布、重新绑定及新运行", async () => {
    const skill = await createSkill(skillInput); skillId = skill.id;
    await publishSkill(skill.id);
    const agent = await createAgent({ ...agentInput, skillIds: [skill.id] }); agentId = agent.id;
    const version = await publishAgent(agent.id);
    const thread = await createThread(userId, { agentId: agent.id });
    await expect(deleteSkill(skill.id)).rejects.toMatchObject({ status: 409, code: "SKILL_IN_USE" });
    expect((await listSkills()).some((item) => item.id === skill.id)).toBe(true);

    expect(await deleteAgent(agent.id)).toEqual({ id: agent.id });
    expect((await listAdminAgents()).some((item) => item.id === agent.id)).toBe(false);
    expect((await listPublishedAgents()).some((item) => item.id === agent.id)).toBe(false);
    await expect(assertAgentRunnable(agent.id, version.id)).rejects.toMatchObject({ code: "AGENT_DISABLED" });
    await expect(createThread(userId, { agentId: agent.id })).rejects.toMatchObject({ code: "AGENT_NOT_AVAILABLE" });
    await expect(updateAgent(agent.id, agentInput)).rejects.toMatchObject({ status: 404 });
    await expect(publishAgent(agent.id)).rejects.toMatchObject({ status: 404 });
    expect((await getThread(userId, thread.id)).id).toBe(thread.id);

    expect(await deleteSkill(skill.id)).toEqual({ id: skill.id });
    expect((await listSkills()).some((item) => item.id === skill.id)).toBe(false);
    await expect(updateSkill(skill.id, skillInput)).rejects.toMatchObject({ status: 404 });
    await expect(publishSkill(skill.id)).rejects.toMatchObject({ status: 404 });
    await expect(createAgent({ ...agentInput, skillIds: [skill.id] })).rejects.toMatchObject({ code: "SKILL_NOT_AVAILABLE" });
    expect((await loadAgentVersion(version.id)).skills[0].content).toBe(skillInput.content);
    expect((await query("SELECT id FROM skill_versions WHERE skill_id = $1", [skill.id])).rowCount).toBe(1);
    await expect(deleteAgent(agent.id)).rejects.toMatchObject({ status: 404 });
    await expect(deleteSkill(skill.id)).rejects.toMatchObject({ status: 404 });
  });
});

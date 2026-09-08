import express from "express";
import helmet from "helmet";
import { config } from "./config/index.js";
import { adminOnly, internalIdentityMiddleware } from "./http/internal-network.js";
import { deleteAgent, createAgent, listAdminAgents, listPublishedAgents, publishAgent, updateAgent } from "./modules/agents/service.js";
import { cancelRun, runThread, type RunEvent } from "./modules/runs/service.js";
import { deleteSkill, createSkill, listSkills, publishSkill, updateSkill } from "./modules/skills/service.js";
import { createThread, deleteThread, getThread, listThreads } from "./modules/threads/service.js";
import { listToolCatalog, refreshToolCatalog } from "./modules/tools/catalog-service.js";
import { runRequestSchema } from "./shared/contracts.js";
import { errorMiddleware } from "./shared/errors.js";

function sendEvent(response: express.Response, event: RunEvent) {
  if (response.destroyed || response.writableEnded) return;
  response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

// 装配 Runtime 的通用中间件、健康检查、用户接口和管理员接口。
export function createApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(express.json({ limit: "1mb" }));

  // 存活探针：只说明 Runtime 进程能够响应请求，不检查数据库或外部依赖。
  app.get("/healthz", (_req, res) => res.json({ status: "ok" }));

  // 就绪探针：通过 SELECT 1 检查 Runtime 数据库是否可连接。
  app.get("/readyz", async (_req, res, next) => {
    try {
      const { runtimePool } = await import("./database/index.js");
      await runtimePool.query("SELECT 1");
      res.json({ status: "ready" });
    } catch (error) { next(error); }
  });

  // 所有 /v1 接口都只接受 Web 私网转发的用户身份头，并把身份写入 req.identity。
  app.use("/v1", internalIdentityMiddleware);

  // 返回当前已发布且启用的 Agent，供普通用户创建会话时选择。
  app.get("/v1/agents", async (_req, res, next) => {
    try { res.json({ items: await listPublishedAgents() }); } catch (error) { next(error); }
  });

  // 为当前用户创建会话，并固定该 Agent 此刻最新的已发布版本。
  app.post("/v1/threads", async (req, res, next) => {
    try { res.status(201).json(await createThread(req.identity!.userId, req.body)); } catch (error) { next(error); }
  });

  // 返回当前用户的会话列表，按最近更新时间倒序排列。
  app.get("/v1/threads", async (req, res, next) => {
    try { res.json({ items: await listThreads(req.identity!.userId) }); } catch (error) { next(error); }
  });

  // 返回当前用户的单个会话详情及其已持久化消息。
  app.get("/v1/threads/:id", async (req, res, next) => {
    try { res.json(await getThread(req.identity!.userId, req.params.id)); } catch (error) { next(error); }
  });

  // 在指定会话中执行一次 Agent Run，并通过 SSE 实时返回文本、工具调用和终态事件。
  app.post("/v1/threads/:id/runs", async (req, res, next) => {
    try { runRequestSchema.parse(req.body); } catch (error) { return next(error); }
    res.status(200);
    res.setHeader("content-type", "text/event-stream; charset=utf-8");
    res.setHeader("cache-control", "no-cache, no-transform");
    res.setHeader("connection", "keep-alive");
    res.flushHeaders();
    const connection = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) connection.abort(new Error("CLIENT_DISCONNECTED"));
    });
    try {
      await runThread(req.identity!.userId, req.params.id, req.body, (event) => sendEvent(res, event), connection.signal);
      if (!res.writableEnded) res.end();
    } catch (error) {
      if (!res.headersSent) return next(error);
      sendEvent(res, { type: "run.failed", runId: "", error: error instanceof Error ? error.message : "RUN_FAILED" });
      res.end();
    }
  });

  // 取消当前用户的 Run；只能直接中止本 Runtime 进程中仍活跃的执行。
  app.post("/v1/runs/:id/cancel", async (req, res, next) => {
    try { res.json(await cancelRun(req.identity!.userId, req.params.id)); } catch (error) { next(error); }
  });

  // 永久删除当前用户的会话，并由数据库外键级联删除其消息、Run 和工具审计。
  app.delete("/v1/threads/:id", async (req, res, next) => {
    try { res.json(await deleteThread(req.identity!.userId, req.params.id)); } catch (error) { next(error); }
  });

  // 返回 Runtime 配置允许使用的模型白名单，供管理端创建或编辑 Agent。
  app.get("/v1/capabilities/models", (_req, res) => res.json({ items: config().allowedModels }));

  // 以下 /v1/admin 接口在私网身份校验之外，还要求当前用户角色为 admin。
  app.use("/v1/admin", adminOnly);

  // 返回全部 Agent 定义及其草稿配置、绑定关系和最新发布版本信息。
  app.get("/v1/admin/agents", async (_req, res, next) => {
    try { res.json({ items: await listAdminAgents() }); } catch (error) { next(error); }
  });

  // 创建一个可继续编辑的 Agent 草稿，并保存初始 Skill、Tool 绑定。
  app.post("/v1/admin/agents", async (req, res, next) => {
    try { res.status(201).json(await createAgent(req.body)); } catch (error) { next(error); }
  });

  // 完整更新 Agent 草稿及其 Skill、Tool 绑定，不修改已经发布的历史版本。
  app.put("/v1/admin/agents/:id", async (req, res, next) => {
    try { res.json(await updateAgent(req.params.id, req.body)); } catch (error) { next(error); }
  });

  // 删除 Agent 入口，保留历史版本与会话；权限由 adminOnly 统一检查。
  app.delete("/v1/admin/agents/:id", async (req, res, next) => {
    try { res.json(await deleteAgent(req.params.id)); } catch (error) { next(error); }
  });

  // 将 Agent 当前草稿及其已发布 Skill、可用 Tool 快照成新的不可变版本。
  app.post("/v1/admin/agents/:id/publish", async (req, res, next) => {
    try { res.status(201).json(await publishAgent(req.params.id)); } catch (error) { next(error); }
  });

  // 返回全部 Skill 定义、草稿内容和最新发布版本信息。
  app.get("/v1/admin/skills", async (_req, res, next) => {
    try { res.json({ items: await listSkills() }); } catch (error) { next(error); }
  });

  // 创建一个可继续编辑的文本 Skill 草稿。
  app.post("/v1/admin/skills", async (req, res, next) => {
    try { res.status(201).json(await createSkill(req.body)); } catch (error) { next(error); }
  });

  // 完整更新 Skill 草稿，不修改已经发布的历史版本。
  app.put("/v1/admin/skills/:id", async (req, res, next) => {
    try { res.json(await updateSkill(req.params.id, req.body)); } catch (error) { next(error); }
  });

  // 删除未被草稿绑定的 Skill；被引用时返回 409，提醒管理员先解除绑定。
  app.delete("/v1/admin/skills/:id", async (req, res, next) => {
    try { res.json(await deleteSkill(req.params.id)); } catch (error) { next(error); }
  });

  // 将 Skill 当前草稿发布成新的不可变 SkillVersion，供 Agent 发布时引用。
  app.post("/v1/admin/skills/:id/publish", async (req, res, next) => {
    try { res.status(201).json(await publishSkill(req.params.id)); } catch (error) { next(error); }
  });

  // 读取 Runtime 数据库中的 Tool Catalog 本地投影，不访问远端 Web。
  app.get("/v1/admin/tool-catalog", async (_req, res, next) => {
    try { res.json({ items: await listToolCatalog() }); } catch (error) { next(error); }
  });

  // 立即从 Web 拉取最新 Tool Catalog，校验后覆盖更新 Runtime 本地投影。
  app.post("/v1/admin/tool-catalog/refresh", async (_req, res, next) => {
    try { res.json(await refreshToolCatalog()); } catch (error) { next(error); }
  });

  // 统一把路由和 Service 抛出的异常转换成稳定的 JSON 错误响应。
  app.use(errorMiddleware);
  return app;
}

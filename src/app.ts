import express from "express";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import helmet from "helmet";
import { config } from "./config/index.js";
import {
  adminOnly,
  internalIdentityMiddleware,
} from "./http/internal-network.js";
import {
  deleteAgent,
  createAgent,
  listAdminAgents,
  listAvailableAgents,
  updateAgent,
} from "./modules/agents/service.js";
import {
  cancelRun,
  submitRun,
  backgroundReady,
} from "./modules/runs/service.js";
import { getRunSnapshot, readRunEvents } from "./modules/runs/events.js";
import { isActiveRun } from "./shared/run-status.js";
import {
  deleteSkill,
  createSkill,
  listSkills,
  updateSkill,
} from "./modules/skills/service.js";
import {
  createThread,
  deleteThread,
  getThread,
  listThreads,
} from "./modules/threads/service.js";
import { errorMiddleware } from "./shared/errors.js";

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
      if (!backgroundReady()) {
        res.status(503).json({ status: "unavailable" });
        return;
      }
      res.json({ status: "ready" });
    } catch (error) {
      next(error);
    }
  });

  // 所有 /v1 接口都只接受 Web 私网转发的用户身份头，并把身份写入 req.identity。
  app.use("/v1", internalIdentityMiddleware);

  // 返回当前启用且未删除的 Agent，供普通用户创建会话时选择。
  app.get("/v1/agents", async (_req, res, next) => {
    try {
      res.json({ items: await listAvailableAgents() });
    } catch (error) {
      next(error);
    }
  });

  // 为当前用户创建会话，并固定该 Agent 身份，每次 Run 读取当前配置。
  app.post("/v1/threads", async (req, res, next) => {
    try {
      res.status(201).json(await createThread(req.identity!.userId, req.body));
    } catch (error) {
      next(error);
    }
  });

  // 返回当前用户的会话列表，按最近更新时间倒序排列。
  app.get("/v1/threads", async (req, res, next) => {
    try {
      res.json({ items: await listThreads(req.identity!.userId) });
    } catch (error) {
      next(error);
    }
  });

  // 返回当前用户的单个会话详情及其已持久化消息。
  app.get("/v1/threads/:id", async (req, res, next) => {
    try {
      res.json(await getThread(req.identity!.userId, req.params.id));
    } catch (error) {
      next(error);
    }
  });

  // 接收和执行分离；浏览器连接关闭不会向后台 Run 传播取消。
  app.post("/v1/threads/:id/runs", async (req, res, next) => {
    try {
      res
        .status(202)
        .json(await submitRun(req.identity!.userId, req.params.id, req.body));
    } catch (error) {
      next(error);
    }
  });

  // 返回带一致游标的安全快照，禁止通过 Run ID 读取其他用户的数据。
  app.get("/v1/runs/:id", async (req, res, next) => {
    try {
      res.json(
        await getRunSnapshot(
          req.identity!.userId,
          z.string().uuid().parse(req.params.id),
        ),
      );
    } catch (error) {
      next(error);
    }
  });

  // 数据库事件日志是重放权威；慢消费者只断开自己的订阅，不阻塞执行器。
  app.get("/v1/runs/:id/events", async (req, res, next) => {
    const connection = new AbortController();
    const close = () => connection.abort();
    res.on("close", close);
    try {
      const id = z.string().uuid().parse(req.params.id);
      let cursor = z.coerce
        .number()
        .int()
        .min(0)
        .max(2147483647)
        .parse(req.query.after ?? 0);
      let batch = await readRunEvents(req.identity!.userId, id, cursor);
      res.status(200).set({
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "x-accel-buffering": "no",
      });
      res.flushHeaders();
      let heartbeatAt = Date.now();
      while (!connection.signal.aborted) {
        for (const event of batch.events) {
          if (
            !res.write(
              `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
            )
          ) {
            res.destroy();
            return;
          }
          cursor = event.seq;
        }
        if (!isActiveRun(batch.status) && cursor >= batch.cursor) {
          res.end();
          return;
        }
        if (Date.now() - heartbeatAt >= 15000) {
          if (!res.write(": heartbeat\n\n")) {
            res.destroy();
            return;
          }
          heartbeatAt = Date.now();
        }
        if (cursor >= batch.cursor)
          await delay(250, undefined, { signal: connection.signal });
        batch = await readRunEvents(req.identity!.userId, id, cursor);
      }
    } catch (error) {
      if (!connection.signal.aborted) {
        if (res.headersSent) res.destroy();
        else next(error);
      }
    } finally {
      res.removeListener("close", close);
    }
  });

  // 取消当前用户的 Run；同时支持排队任务和正在执行的任务。
  app.post("/v1/runs/:id/cancel", async (req, res, next) => {
    try {
      res.json(await cancelRun(req.identity!.userId, req.params.id));
    } catch (error) {
      next(error);
    }
  });

  // 永久删除当前用户的会话，并由数据库外键级联删除其消息、Run 和工具审计。
  app.delete("/v1/threads/:id", async (req, res, next) => {
    try {
      res.json(await deleteThread(req.identity!.userId, req.params.id));
    } catch (error) {
      next(error);
    }
  });

  // 返回 Runtime 配置允许使用的模型白名单，供管理端创建或编辑 Agent。
  app.get("/v1/capabilities/models", (_req, res) =>
    res.json({ items: config().allowedModels }),
  );

  // 以下 /v1/admin 接口在私网身份校验之外，还要求当前用户角色为 admin。
  app.use("/v1/admin", adminOnly);

  // 返回全部 Agent 定义及其当前配置和绑定关系。
  app.get("/v1/admin/agents", async (_req, res, next) => {
    try {
      res.json({ items: await listAdminAgents() });
    } catch (error) {
      next(error);
    }
  });

  // 创建一个保存后实时生效的 Agent，并保存初始 Skill、Tool 绑定。
  app.post("/v1/admin/agents", async (req, res, next) => {
    try {
      res.status(201).json(await createAgent(req.body));
    } catch (error) {
      next(error);
    }
  });

  // 同一事务更新 Agent 当前配置和绑定，下一次 Run 生效。
  app.put("/v1/admin/agents/:id", async (req, res, next) => {
    try {
      res.json(await updateAgent(req.params.id, req.body));
    } catch (error) {
      next(error);
    }
  });

  // 删除 Agent 入口，保留会话和关系；权限由 adminOnly 统一检查。
  app.delete("/v1/admin/agents/:id", async (req, res, next) => {
    try {
      res.json(await deleteAgent(req.params.id));
    } catch (error) {
      next(error);
    }
  });

  // 返回全部 Skill 定义及当前内容。
  app.get("/v1/admin/skills", async (_req, res, next) => {
    try {
      res.json({ items: await listSkills() });
    } catch (error) {
      next(error);
    }
  });

  // 创建一个可继续编辑的文本 Skill。
  app.post("/v1/admin/skills", async (req, res, next) => {
    try {
      res.status(201).json(await createSkill(req.body));
    } catch (error) {
      next(error);
    }
  });

  // 更新 Skill 当前内容，下一次 Run 生效。
  app.put("/v1/admin/skills/:id", async (req, res, next) => {
    try {
      res.json(await updateSkill(req.params.id, req.body));
    } catch (error) {
      next(error);
    }
  });

  // 软删除 Skill 并保留绑定，下次运行明确失败。
  app.delete("/v1/admin/skills/:id", async (req, res, next) => {
    try {
      res.json(await deleteSkill(req.params.id));
    } catch (error) {
      next(error);
    }
  });

  // 统一把路由和 Service 抛出的异常转换成稳定的 JSON 错误响应。
  app.use(errorMiddleware);
  return app;
}

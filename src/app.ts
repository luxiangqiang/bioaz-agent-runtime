import express from "express";
import helmet from "helmet";
import { config } from "./config/index.js";
import { adminOnly, internalIdentityMiddleware } from "./http/internal-network.js";
import { createAgent, listAdminAgents, listPublishedAgents, publishAgent, updateAgent } from "./modules/agents/service.js";
import { cancelRun, runThread, type RunEvent } from "./modules/runs/service.js";
import { createSkill, listSkills, publishSkill, updateSkill } from "./modules/skills/service.js";
import { createThread, deleteThread, getThread, listThreads } from "./modules/threads/service.js";
import { listToolCatalog, refreshToolCatalog } from "./modules/tools/catalog-service.js";
import { runRequestSchema } from "./shared/contracts.js";
import { errorMiddleware } from "./shared/errors.js";

function sendEvent(response: express.Response, event: RunEvent) {
  if (response.destroyed || response.writableEnded) return;
  response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

export function createApp(): express.Express {
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(express.json({ limit: "1mb" }));
  app.get("/healthz", (_req, res) => res.json({ status: "ok" }));
  app.get("/readyz", async (_req, res, next) => {
    try {
      const { runtimePool } = await import("./database/index.js");
      await runtimePool.query("SELECT 1");
      res.json({ status: "ready" });
    } catch (error) { next(error); }
  });

  app.use("/v1", internalIdentityMiddleware);
  app.get("/v1/agents", async (_req, res, next) => {
    try { res.json({ items: await listPublishedAgents() }); } catch (error) { next(error); }
  });
  app.post("/v1/threads", async (req, res, next) => {
    try { res.status(201).json(await createThread(req.identity!.userId, req.body)); } catch (error) { next(error); }
  });
  app.get("/v1/threads", async (req, res, next) => {
    try { res.json({ items: await listThreads(req.identity!.userId) }); } catch (error) { next(error); }
  });
  app.get("/v1/threads/:id", async (req, res, next) => {
    try { res.json(await getThread(req.identity!.userId, req.params.id)); } catch (error) { next(error); }
  });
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
  app.post("/v1/runs/:id/cancel", async (req, res, next) => {
    try { res.json(await cancelRun(req.identity!.userId, req.params.id)); } catch (error) { next(error); }
  });
  app.delete("/v1/threads/:id", async (req, res, next) => {
    try { res.json(await deleteThread(req.identity!.userId, req.params.id)); } catch (error) { next(error); }
  });
  app.get("/v1/capabilities/models", (_req, res) => res.json({ items: config().allowedModels }));

  app.use("/v1/admin", adminOnly);
  app.get("/v1/admin/agents", async (_req, res, next) => {
    try { res.json({ items: await listAdminAgents() }); } catch (error) { next(error); }
  });
  app.post("/v1/admin/agents", async (req, res, next) => {
    try { res.status(201).json(await createAgent(req.body)); } catch (error) { next(error); }
  });
  app.put("/v1/admin/agents/:id", async (req, res, next) => {
    try { res.json(await updateAgent(req.params.id, req.body)); } catch (error) { next(error); }
  });
  app.post("/v1/admin/agents/:id/publish", async (req, res, next) => {
    try { res.status(201).json(await publishAgent(req.params.id)); } catch (error) { next(error); }
  });
  app.get("/v1/admin/skills", async (_req, res, next) => {
    try { res.json({ items: await listSkills() }); } catch (error) { next(error); }
  });
  app.post("/v1/admin/skills", async (req, res, next) => {
    try { res.status(201).json(await createSkill(req.body)); } catch (error) { next(error); }
  });
  app.put("/v1/admin/skills/:id", async (req, res, next) => {
    try { res.json(await updateSkill(req.params.id, req.body)); } catch (error) { next(error); }
  });
  app.post("/v1/admin/skills/:id/publish", async (req, res, next) => {
    try { res.status(201).json(await publishSkill(req.params.id)); } catch (error) { next(error); }
  });
  app.get("/v1/admin/tool-catalog", async (_req, res, next) => {
    try { res.json({ items: await listToolCatalog() }); } catch (error) { next(error); }
  });
  app.post("/v1/admin/tool-catalog/refresh", async (_req, res, next) => {
    try { res.json(await refreshToolCatalog()); } catch (error) { next(error); }
  });

  app.use(errorMiddleware);
  return app;
}

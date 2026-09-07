# BioAZ Agent Runtime

团队开发文档：[技术架构与协作开发指南](./CODEBASE.md)（中文，含版本发布、执行流程、RLS、MCP 与协作扩展说明）。

Express 5 + TypeScript execution service for the BioAZ Deep Agents MVP. Runtime is the authority for Agent/Skill drafts, immutable versions, Tool Catalog projection, Threads, Messages, Runs and Tool call audits.

Shared terminology and cross-service ADRs are maintained by the Web repository: [`../bioaz-agent-web/CONTEXT.md`](../bioaz-agent-web/CONTEXT.md) and [`../bioaz-agent-web/docs/adr`](../bioaz-agent-web/docs/adr). Runtime-specific decisions live in [docs/adr](./docs/adr).

Runtime is organized as a modular monolith: business capabilities live under `src/modules/<domain>/`, while configuration, database access, internal HTTP trust and shared contracts live under `src/config`, `src/database`, `src/http` and `src/shared`. Only the application composition and process entrypoints remain directly under `src`.

## Local start

Start PostgreSQL and migrate Web first, then:

```bash
corepack pnpm install
corepack pnpm db:migrate
corepack pnpm dev
```

Runtime listens on `http://127.0.0.1:4000`. Copy `.env.example` to a local `.env` and configure an OpenAI-compatible endpoint, API key and exact model allowlist. `.env` is ignored by Git; the example uses a real-provider placeholder. For deterministic integration development, use the [fake-model setup](./CODEBASE.md#10-配置本地启动与构建).

Application queries and schema migrations both use the single `bioaz_runtime_owner` connection in `DATABASE_URL`. Forced RLS still scopes normal user-owned queries by transaction-local `app.user_id`.

## Actual Run path

1. Express accepts User identity headers only from the configured Web Origin on the trusted private network.
2. A transaction sets local PostgreSQL `app.user_id`; forced RLS applies to every User-owned table.
3. `Thread.agent_version_id` selects immutable Runtime configuration. The Run body schema accepts only `message` and `client_message_id`.
4. Runtime sends the exact Tool keys and schema hashes frozen in that AgentVersion as trusted internal MCP context.
5. `@langchain/mcp-adapters` discovers Web MCP Tools, and `createDeepAgent` runs with the selected model, prompt and published Skill content.
6. Text and Tool lifecycle events stream as SSE; Message, Run and Tool audit terminal state are persisted.

The Deep Agent receives no host filesystem backend, shell, uploads, script Skills, persistent checkpointer or long-term store. Default in-state Deep Agents working state dies with the Run.

## API

All `/v1` endpoints require the configured Web Origin and valid internal User identity headers. `/v1/admin/*` additionally requires `role=admin`; admin status does not bypass RLS and there is no administrative conversation-search endpoint.

User routes: Agents, Threads, Runs/cancel and permanent Thread deletion. Admin routes: Agent/Skill drafts and publication plus Tool Catalog read/refresh. `GET /v1/capabilities/models` returns the configured allowlist.

## Verification

```bash
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm test
RUNTIME_DATABASE_TEST_URL=postgresql://bioaz_runtime_owner:runtime_owner_dev@127.0.0.1:55432/runtime_db \
corepack pnpm test
corepack pnpm build
```

With Web and the deterministic fake model running, `corepack pnpm smoke:mcp` validates the private-network boundary, required Run context, scope-filtered `tools/list`, a real `get_current_time` call and schema mismatch rejection.

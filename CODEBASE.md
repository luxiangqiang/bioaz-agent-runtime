# BioAZ Agent Runtime 技术架构与协作开发指南

> 面向 Runtime、工具集成和平台联调开发者。依据 2026-09-07 当前工作区源码、SQL 迁移、已安装 SDK 和测试编写；不是线上部署验收报告。
> 本文中的代码路径均相对本仓库根目录。配套阅读：[Web 技术架构](../bioaz-agent-web/CODEBASE.md)、[统一术语](../bioaz-agent-web/CONTEXT.md)。

维护约定见 [AGENTS.md](./AGENTS.md)：每次功能开发、修复或重构都检查本文；影响跨服务行为时同时检查两份架构文档，在同一任务中完成必要更新，并报告验证情况。

## 阅读导航

- [1. Runtime 负责什么](#1-runtime-负责什么)
- [2. 技术栈、模块与启动顺序](#2-技术栈模块与启动顺序)
- [3. 核心对象和版本规则](#3-核心对象和版本规则)
- [4. Agent 与 Skill 如何发布](#4-agent-与-skill-如何发布)
- [5. 一次 Run 的完整执行链](#5-一次-run-的完整执行链)
- [6. Deep Agents、模型和 MCP 的装配](#6-deep-agents模型和-mcp-的装配)
- [7. 数据模型、RLS 与事务](#7-数据模型rls-与事务)
- [8. HTTP、身份与 SSE 契约](#8-http身份与-sse-契约)
- [9. 失败、取消与恢复边界](#9-失败取消与恢复边界)
- [10. 配置、本地启动与构建](#10-配置本地启动与构建)
- [11. 协作开发与扩展入口](#11-协作开发与扩展入口)
- [12. 验证与运行维护](#12-验证与运行维护)

## 1. Runtime 负责什么

**Runtime 是 Agent 配置和执行状态的权威服务。** 它既管理 Agent/Skill 草稿和发布版本，也负责会话、模型调用、工具编排、Run 状态及工具审计。

Web 发来“当前用户在某个会话里说了一句话”，Runtime 自己决定该会话对应哪个 AgentVersion、使用什么模型、Prompt、Skill 和工具。Web 不需要也不能在每次 Run 里提交完整 Agent 配置。

```mermaid
flowchart LR
  W[Web：身份和界面] --> A[app.ts：HTTP、权限、SSE]
  A --> C[modules/agents + skills：配置和发布]
  A --> T[modules/threads：用户会话]
  A --> R[modules/runs：执行生命周期]
  C --> D[(runtime_db)]
  T --> D
  R --> D
  R --> E[modules/execution：SDK 装配]
  E --> M[OpenAI 兼容模型]
  E -->|MCP| WT[Web：工具实现]
  C --> CAT[modules/tools：工具目录投影]
  CAT -->|HTTP| WT
```

Web 侧实现入口现位于 `src/lib/services/`：[Catalog](../bioaz-agent-web/src/lib/services/tools/catalog.ts)、[MCP](../bioaz-agent-web/src/lib/services/tools/mcp.ts)、[BFF 代理](../bioaz-agent-web/src/lib/services/runtime/proxy.ts)。Web 的 Server Action 仍位于 `src/actions/`；此次目录迁移不改变 Runtime 的 HTTP、身份头或 MCP 合同。

Runtime 不负责浏览器登录、密码、User 管理和工具实现代码，不直接访问 `web_db`。它接受 Web 的可信身份头，使用自身数据库保存业务配置和用户内容；调用工具时，再把 Run 的 scope 发送给 Web MCP。

当前是一个 Express 进程内的模块化服务，尚未拆成队列、Worker、调度器或工作流服务。`modules/runs/service.ts` 控制生命周期，Deep Agents 负责模型和工具循环；是否允许使用某个 Agent、用户能读哪些会话、结果何时落库由平台代码与 SQL 决定。

## 2. 技术栈、模块与启动顺序

### 2.1 技术栈

版本依据 [package.json](./package.json) 和 [pnpm-lock.yaml](./pnpm-lock.yaml)。

| 技术 | 仓库声明 | 用途 |
| --- | --- | --- |
| Node.js / pnpm | Node ≥24 / pnpm 10.15.1 | 服务运行与依赖安装 |
| TypeScript / Express | 5.9.3 / 5.2.1 | HTTP 服务和类型检查 |
| Deep Agents / LangChain | 1.13.3 / 1.5.10 | Agent 执行和回调 |
| `@langchain/openai` | 1.3.0 | ChatOpenAI 模型适配 |
| `@langchain/mcp-adapters` | 1.1.4 | Web MCP 工具发现和调用 |
| PostgreSQL / pg | 本地由 Web Compose 提供 PostgreSQL 16.4 / pg 8.23.0 | 配置、版本、会话、审计，直接 SQL，无 ORM |
| Zod / Helmet | 4.5.4 / 8.1.0 | 参数验证、安全响应头 |
| Vitest | 4.0.18 | 合同与数据库隔离测试 |
| LangSmith | 0.9.0，含 pnpm override | 已安装 SDK 依赖；应用未单独实现追踪管理模块 |

### 2.2 模块责任

| 文件 | 关键符号 | 责任 |
| --- | --- | --- |
| [src/server.ts](./src/server.ts) | 进程入口、`shutdown` | dotenv、监听、首次 Catalog 同步、关闭连接池 |
| [src/app.ts](./src/app.ts) | `createApp`, `sendEvent` | 路由装配、请求解析、权限链、SSE 输出 |
| [src/config/index.ts](./src/config/index.ts) | `config` | 环境变量校验和进程内配置缓存 |
| [src/database/index.ts](./src/database/index.ts) | `query`, `transaction`, `withUser` | 连接池、事务和 RLS 上下文 |
| [src/http/internal-network.ts](./src/http/internal-network.ts) | `internalIdentityMiddleware`, `adminOnly`, `internalMcpHeaders` | 接收 Web 身份，生成 Catalog/MCP 请求头 |
| [src/modules/agents/service.ts](./src/modules/agents/service.ts) | `publishAgent`, `loadAgentVersion`, `assertAgentRunnable` | 草稿、快照、配置缓存、Agent 启停判断 |
| [src/modules/skills/service.ts](./src/modules/skills/service.ts) | `publishSkill` | 文本 Skill 草稿和不可变版本 |
| [src/modules/tools/catalog-service.ts](./src/modules/tools/catalog-service.ts) | `refreshToolCatalog` | Web 工具目录校验和本地投影 |
| [src/modules/threads/service.ts](./src/modules/threads/service.ts) | `createThread`, `getThread`, `loadThreadForRun`, `deleteThread` | 按用户读取与写入会话 |
| [src/modules/runs/service.ts](./src/modules/runs/service.ts) | `runThread`, `cancelRun`, `RunEvent` | 并发控制、持久化、审计、取消、事件 |
| [src/modules/execution/deep-agent-runner.ts](./src/modules/execution/deep-agent-runner.ts) | `executeDeepAgent`, `RunObserver` | 装配模型与 MCP，将 SDK 回调映射到平台 |
| [src/shared/contracts.ts](./src/shared/contracts.ts) | `runRequestSchema` | Run body 的严格合同 |
| [src/shared/errors.ts](./src/shared/errors.ts) | `AppError`, `errorMiddleware` | JSON 错误映射 |

目录约定如下：`app.ts` 和 `server.ts` 只做组合与启动；业务能力进入 `modules/<业务>/`；配置、数据库和 HTTP 信任边界分别进入 `config/`、`database/`、`http/`；无业务归属的合同和错误进入 `shared/`。新增业务时优先建立独立模块目录，不把新 service 平铺回 `src/`。

模块之间没有独立 RPC。路由直接调用模块 service，service 使用参数化 SQL；数据库实体没有 ORM model 层。修改一个行为时，优先沿入口函数追踪到对应模块的 SQL 和 observer，而不是增加无依据的抽象层。

### 2.3 启动顺序

1. `server.ts` 加载 `dotenv/config`。
2. `config()` 用 Zod 校验配置，创建最大 15 个连接的 PostgreSQL Pool。
3. `createApp()` 装配 Helmet、1 MB JSON body 限制、健康路由、身份中间件和业务路由。
4. 监听 `HOST:PORT`，默认 `127.0.0.1:4000`。
5. 异步调用 `refreshToolCatalog()`；失败只记录 warning，不阻止服务启动。
6. SIGINT/SIGTERM 调用 `server.close()` 和 `runtimePool.end()`。

`/healthz` 返回进程存活，`/readyz` 只执行 `SELECT 1`。它们不检查迁移版本、工具目录、模型连通性，也不证明整个对话链路可用。启动不自动迁移或 seed。

## 3. 核心对象和版本规则

### 3.1 先区分六个对象

| 对象 | 大白话 | 是否可改 |
| --- | --- | --- |
| AgentDefinition | 后台正在编辑的 Agent 档案和草稿 | 可以 |
| AgentVersion | 某次发布后盖章的配置快照 | 普通应用路径不能修改或删除 |
| SkillDefinition / SkillVersion | 可编辑的指令模板 / 已发布的文本副本 | 草稿可改，版本不可变 |
| Thread | 一个用户的连续对话，创建时选定 AgentVersion | 内容可增长，但版本不能换绑 |
| Message | 用户或助手的一条持久化发言 | 当前流程写入文本 JSON |
| Run | 处理一次用户输入的执行尝试 | 从 running 收尾到终态 |

ToolCatalogProjection 是 Runtime 保存的 Web 目录投影，不是工具定义的最终权威；真正执行代码位于 Web。

### 3.2 版本如何影响用户

假设用户 A 创建会话时使用 Agent v1，管理员随后把 Prompt 改成 v2 并发布：

- 用户 A 的原会话继续使用 v1。
- 此后新建的会话使用 v2。
- 修改 Skill 草稿不会改变已发布 SkillVersion，也不会改变旧 AgentVersion。
- 发布新 Skill 后，还需要重新发布绑定它的 Agent，新的 AgentVersion 才会复制新 Skill 内容。
- 停用 Agent 会阻止旧会话和新会话的后续 Run；它不改变历史快照。

Agent 快照保存 name、description、system_prompt、model_id，以及 Skill 内容和 Tool 的 Schema/hash。工具实现代码和模型服务本身没有被制成不可变产物，因此“配置可追溯”不能理解为任何时候都能完全复现同一模型输出。

[0002](./db/migrations/0002_immutable_published_versions.sql) 和 [0004](./db/migrations/0004_single_owner_connection.sql) 共同形成当前版本不可变规则；[0003](./db/migrations/0003_pin_thread_agent_version.sql) 与 0004 约束 Thread 不换绑版本。应看完整迁移链，不能只读早期 migration 推断当前权限。

### 3.3 缓存与实时开关

`loadAgentVersion()` 用进程内 Map 按 AgentVersion ID 缓存装配后的配置。它缓存的是 Prompt、modelId、Skill 文本、Tool key/hash 等普通数据，不是共享的 DeepAgent 或 MCP 连接。

每次 Run 仍调用 `assertAgentRunnable()` 查询当前 Agent enabled；每次工具执行仍由 Web 检查当前 Tool enabled/hash。这解释了为什么旧版本配置不变，启停开关仍可作用于它。

缓存没有 TTL、容量上限或跨进程同步。正常版本不可变，因此无需因草稿编辑而刷新；若维护操作绕过保护修改版本，现有进程缓存不会自动同步。

## 4. Agent 与 Skill 如何发布

### 4.1 Skill 发布

[src/modules/skills/service.ts](./src/modules/skills/service.ts) 的 `publishSkill(id)` 在事务中执行：

1. 用 `pg_advisory_xact_lock(hashtext('skill:' + id))` 串行化同一 Skill 的发布。
2. `FOR UPDATE` 锁定草稿，检查存在且 enabled。
3. 计算当前最大 version + 1。
4. 对 content 做 SHA-256，插入 `skill_versions`。
5. 更新 `skill_definitions.latest_published_version_id`。

name、description、content 都写入版本，但 content_hash 只针对 content。Skill 当前是 Markdown 指令文本，不是可上传执行的脚本包。

### 4.2 Agent 发布

```mermaid
sequenceDiagram
  participant W as Web 管理页
  participant A as Runtime publishAgent
  participant C as Web Catalog
  participant D as runtime_db
  W->>A: 发布 Agent 草稿
  A->>C: 强制刷新工具目录
  C-->>A: 已校验的工具及 Schema hash
  A->>D: 更新 ToolCatalogProjection
  A->>D: 开始发布事务，锁定 Agent
  A->>D: 校验模型、绑定的 Skill/Tool
  A->>D: 插入 AgentVersion 与 Skill/Tool 副本
  A->>D: 更新 latest_published_version_id，提交
  A-->>W: 201，版本 ID 和版本号
```

[src/modules/agents/service.ts](./src/modules/agents/service.ts) 中的 `publishAgent()` 先刷新 Catalog，再开启发布事务。即使 Agent 没有绑定工具，当前实现也会请求 Web Catalog。投影刷新与 Agent 发布是两个事务，发布失败不会回滚之前的目录同步。

发布事务使用 `agent:<id>` 的 advisory lock 和草稿行锁，检查 Agent enabled、模型在 allowlist、Skill 和 Tool 可用，并复制按 position 排序的绑定。

保存草稿时，数据库外键约束要求 Skill ID 和 tool key 已存在；目录中尚不存在的新工具需要先同步。草稿字段限制见 `agentInputSchema`：名称 100、描述 500、Prompt 100,000 字符，最多 20 个 Skill、50 个 Tool。

工具缺失或停用会因绑定数量不一致返回 `TOOL_UNKNOWN_OR_DISABLED`。Skill 停用会触发 `SKILL_NOT_PUBLISHED_OR_DISABLED`；当前 Skill 查询使用 LEFT JOIN，仅比较行数，**启用但从未发布的 Skill 可能进入后续非空约束错误，而非返回该业务错误码**。团队联调应先发布 Skill；本文记录现状，不把期望行为写成已实现保证。

配置删除由 `deleteAgent()` / `deleteSkill()` 执行，写入定义表的 `deleted_at` 并设置 `enabled=false`。管理列表、编辑、发布及新会话入口过滤已删除定义；不存在、重复删除、已删除后的编辑/发布返回 404，DELETE 的 ID 使用 UUID 校验。数据库 CHECK 保证已删除定义不能启用。历史版本与会话不级联删除，`loadAgentVersion()` 仍可加载原配置；新 Run 的 `assertAgentRunnable()` 会拒绝已删除 Agent，已在执行的 Run 不自动取消。

Agent 删除事务清除草稿的 Skill/Tool 绑定；Skill 删除先用 `FOR UPDATE` 锁定定义，发现草稿绑定就返回 `409 SKILL_IN_USE`，要求先解除绑定。`replaceBindings()` 对待绑定 Skill 按 ID 顺序加 `FOR SHARE` 锁并检查未删除，防止并发新增绑定绕过删除检查；绑定已删除 Skill 返回 `409 SKILL_NOT_AVAILABLE`。新会话读取 Agent 时同样持有共享行锁，串行化与删除之间的先后关系。旧 AgentVersion 的 Skill 内容副本不受删除影响。

### 4.3 Tool Catalog 投影

[src/modules/tools/catalog-service.ts](./src/modules/tools/catalog-service.ts) 请求 Web 的 `/api/internal/tools/catalog`，请求超时为固定 10 秒。响应逐项通过 Zod 验证：key、displayName、description、inputSchema、64 位 schemaHash、enabled、catalogRevision。

成功后在事务中 upsert；本地存在但已不在远端列表的工具设为 disabled，不直接删除，以保留已有绑定关系。目录拉取失败转换为 `503 TOOL_CATALOG_UNAVAILABLE`；格式错误由 Zod 路径处理。当前没有后台定时同步或自动重试循环。

## 5. 一次 Run 的完整执行链

### 5.1 执行前：确定配置与占用会话

入口是 `POST /v1/threads/:id/runs` → [runThread()](./src/modules/runs/service.ts)。

1. 严格校验 `{ message, client_message_id }`；不接受用户、模型、Prompt 或工具覆盖值。
2. `loadThreadForRun(userId, threadId)` 在用户 RLS 上下文中读取 Thread 和消息。
3. `assertAgentRunnable()` 检查 Agent 当前仍启用，版本确实属于该 Agent。
4. `loadAgentVersion()` 读取或复用不可变配置缓存。
5. 生成新的 Run UUID。
6. 在一个 `withUser` 事务中插入 running Run、用户 Message，更新 Thread 标题与更新时间。
7. 将 AbortController 放入本进程 `activeRuns`，关联连接中断和 Run 超时，发送 `run.started`。

用户 Message、Run 和标题更新在同一事务内，要么全部成功，要么回滚。并发约束失败不会留下该事务中的用户消息。

### 5.2 并发和幂等靠什么保证

SQL 中有两层唯一性：

| 约束 | 保证 | 对调用者的实际表现 |
| --- | --- | --- |
| `UNIQUE(user_id, thread_id, client_message_id)` | 同一用户、会话、输入键只能保存一个 Run | 重复提交被拒绝 |
| `one_active_run_per_thread`，仅覆盖 queued/running | 同一会话最多一个活动 Run | 第二个并发请求被拒绝 |

`runThread()` 把插入事务中的 `23505` 映射为 `RUN_ALREADY_EXISTS`，因此当前错误码不区分“重复幂等键”和“另一个 Run 正在运行”。它不返回已有 Run 结果，也不自动重放已有 SSE。

数据库列支持 queued，但目前代码直接创建 running；没有真正的排队消费逻辑。

### 5.3 执行中：历史、工具和事件

用户消息保存后再次读取最近消息，确保本次输入包含在模型上下文中。`loadThreadForRun()` 取最近 50 条 Message，按时间和 ID 倒序取出后再反转为正序。会话页面 `getThread()` 读取的是完整历史，两者用途不同。

`executeDeepAgent()` 得到配置、User/Run ID、消息、AbortSignal 和 RunObserver。工具回调与 SQL 配合：

- `onToolStart`：为 SDK 调用 ID 分配新的审计 UUID，保存 arguments、running 状态，再发 `tool.started`。
- `onToolEnd`：保存 result 和 finished_at，改为 completed，再发 `tool.completed`。
- `onToolError`：保存 failed 和 error_code，再发送 `tool.failed`；事件仅包含调用 ID 和工具名，不暴露内部错误。Agent 可能处理工具错误后继续回复，因此工具终态独立于 Run 终态。
- 文本 callback：立即发送 `message.delta`，不会每个 token 写数据库。

SSE 中 `toolCallId` 是平台审计 ID，不是 SDK callback ID，也不保证等于模型提供的 tool call ID。排查时应沿 `tool_call_audits.run_id` 关联 Run。

### 5.4 收尾：数据库先完成，再通知前端

执行成功后，在同一用户事务内插入最终 assistant Message、将 Run 改为 completed、更新 Thread 时间，然后发出 `run.completed`。

失败或被中止时，更新 Run 的终态和错误码；仍处于 running 的工具审计改为 cancelled。用户已提交的 Message 保留，部分 assistant token 不持久化。随后发出 `run.failed` 或 `run.cancelled`，finally 清理定时器、断线监听和 activeRuns。

模型调用期间没有一直占用一个数据库事务；开始、每个工具审计和最终收尾分别使用短事务。这样不会为了等待模型而长期持有同一事务，但也意味着执行及其多个审计写入不是全局原子操作。

## 6. Deep Agents、模型和 MCP 的装配

### 6.1 每个 Run 重新装配

[src/modules/execution/deep-agent-runner.ts](./src/modules/execution/deep-agent-runner.ts) 的执行顺序：

1. 创建本 Run 专用 `MultiServerMCPClient`，HTTP transport 指向 MCP_URL，禁用 automatic SSE fallback。
2. 请求头携带 User ID、Run ID、AgentVersion ID 及快照中的工具 key/hash。
3. `getTools()` 发现工具，与期望 key 集合做严格集合比较；不同则抛 `MCP_TOOL_SET_MISMATCH`。
4. 创建 ChatOpenAI：使用 Runtime 的 API Key/baseURL、AgentVersion 的 modelId、temperature=0、streaming=true。
5. 创建 DeepAgent，传入 name、model、发现的 tools、拼接后的 systemPrompt，`checkpointer: false`。
6. 传入最近的 user/assistant 消息，过滤 role=tool；invoke 配置 AbortSignal、callback、`recursionLimit = MAX_AGENT_STEPS * 2 + 1`。
7. 取结果中最后一条带文本的 AI 消息作为最终回答。若没有 token callback 输出，则补发完整 finalText；无最终文本时报 `EMPTY_AGENT_RESPONSE`。
8. finally 关闭 MCP client，关闭错误被忽略。

`MAX_AGENT_STEPS` 是平台配置名，实际映射到 LangGraph 递归限制，并不精确等价于工具调用次数或模型请求次数。

### 6.2 平台 Skill 如何进入模型

`skillPrompt()` 将快照里的 Skill 名称、描述和内容追加到 systemPrompt 后的 `# Published skills` 区段。当前没有把平台 Skill 配置传给 SDK 的 `skills` 文件目录参数，也没有扫描 SKILL.md、挂载脚本或执行管理员上传文件。

Prompt 拼接不是权限实现。Tool scope、版本判断、用户隔离和发布控制都在外层代码或数据库里执行。

### 6.3 SDK 默认能力与平台能力要分开看

应用没有配置宿主文件系统 backend、shell、长期 store 或持久化 checkpointer。安装的 `deepagents@1.13.3` 默认使用 StateBackend，并装配文件操作、子代理、摘要等中间件；部分默认能力还受模型 harness profile 影响。

所以不能把 `tools: mcpTools` 理解成“模型绝对只能看到这几个 MCP 工具”，也不能把“平台没有自定义 subagents”理解成“SDK 默认子代理已关闭”。平台的集合比较约束的是 Web MCP 工具；SDK 自带能力需要按安装版本和有效配置另行判断。

本次查验了安装包 `node_modules/deepagents/dist/langsmith-BYWZnEVh.js` 中的 `createDeepAgent`、StateBackend 和中间件装配。该产物文件名随 SDK 构建变化，只用于核对默认行为，不是团队应修改的业务代码。更改 SDK 版本时应重新检查这些默认值。

SDK 的临时文件/工作状态存在本次调用内，不等于读写服务器真实目录。平台没有对这些状态提供跨 Run 的持久化恢复接口。

### 6.4 模型上下文与审计范围

持久化权威是 Runtime 的 Messages。下一轮重新装配时只回放最近 user/assistant 文本，不回放完整工具交互图，也没有恢复上次 LangGraph checkpoint。

LLM callback 会汇总调用期间的 token，最终保存的却是最后一条有效 AI 文本。多次模型输出或 SDK 内部流程可能使浏览器看到的流片段与最终入库文本不完全相同，不能把所有 delta 拼接当成权威历史。

工具 callback 按名称记录，并未过滤成“仅 Web 注册工具”；加入或启用 SDK 内置工具后，审计中可能出现对应名称。审计 status 表示 callback 路径的成功或失败，不自动等价于业务操作成功。当前没有计费、token 用量或自定义 LangSmith trace URL 入库逻辑。

## 7. 数据模型、RLS 与事务

### 7.1 数据归属和关系

```mermaid
erDiagram
  agent_definitions ||--o{ agent_versions : publishes
  skill_definitions ||--o{ skill_versions : publishes
  agent_versions ||--o{ agent_version_skills : freezes
  skill_versions ||--o{ agent_version_skills : copied_into
  agent_versions ||--o{ agent_version_tools : freezes
  agent_versions ||--o{ threads : selected_at_creation
  threads ||--o{ runs : contains
  threads ||--o{ messages : contains
  runs ||--o{ tool_call_audits : records
```

图只表达主要归属关系；准确字段和外键以迁移为准。

| 表或表组 | 关键内容 | 访问方式 |
| --- | --- | --- |
| `agent_definitions`, `skill_definitions` | 草稿、enabled、deleted_at、latest_published_version_id | 全局配置；写路由要求管理员 |
| `agent_draft_skills`, `agent_draft_tools` | 草稿绑定、position | Agent 编辑时整组替换 |
| `skill_versions`, `agent_versions` | 版本号、发布快照、发布时间 | 普通应用路径不可更新/删除 |
| `agent_version_skills` | SkillVersion ID 及内容副本 | 运行时使用此副本 |
| `agent_version_tools` | Tool key、输入 Schema、hash 等副本 | 运行时发送 key/hash；真正函数在 Web |
| `tool_catalog_projection` | Web 同步数据和 synced_at | 发布校验和工具列表 |
| `threads` | user_id、agent_id、agent_version_id、title | 用户 RLS |
| `messages` | user_id、thread_id、run_id、role、content JSONB | 用户 RLS；目前写入 `{ "text": "..." }` |
| `runs` | client_message_id、agent_version_id、status、时间、error_code | 用户 RLS |
| `tool_call_audits` | run_id、tool_key、arguments/result、状态、错误 | 用户 RLS |
| `schema_migrations` | 文件名、checksum、执行时间 | 迁移账本 |

Runtime 没有 users 表，也没有跨库用户外键。`user_id` 来自 Web 的身份上下文；角色不持久化成 Runtime 用户档案。

### 7.2 用户隔离的实际链路

```text
Web 登录会话
  → 身份头被 Web 重建
  → internalIdentityMiddleware 校验格式和 Origin
  → withUser(userId, callback)
  → BEGIN + set_config('app.user_id', userId, true)
  → PostgreSQL FORCE RLS
  → 只读写当前用户行
  → COMMIT / ROLLBACK，事务局部上下文结束
```

[withUser()](./src/database/index.ts) 的 `set_config` 第三个参数为 true，作用域限定在当前事务，避免连接池复用时把身份带到下一个请求。回调必须使用传入的 client，不要在内部改用全局 `query()`，否则不能保证使用带上下文的连接。

四张用户数据表都启用并 FORCE RLS；普通路径比较 `user_id::text` 与 `app.user_id`。涉及用户内容的关系使用 `(user_id, id)` 组合外键，限制跨用户关联。它没有把所有“同 Run 必须同 Thread”的组合关系都编码为复合约束，具体关联一致性仍依赖调用路径正确构造。

管理员同样使用自己的 userId，不会因 role=admin 绕过 RLS。猜到别人的 Thread ID，查询结果仍为空，API 返回 NOT_FOUND。配置表没有逐用户 RLS；全局配置管理依赖 admin 路由判断。

### 7.3 owner 连接与 maintenance

应用和迁移当前共用 `bioaz_runtime_owner` 的 DATABASE_URL。初始化角色是 NOSUPERUSER、NOBYPASSRLS；配合 FORCE RLS，普通应用查询仍受隔离。

迁移 0004 将早期“owner 自动绕过”的规则改成事务局部 `app.maintenance='on'` 才能进入维护路径。维护标志也允许版本表修改和 Thread 换绑，普通请求不会设置它。

这是受信代码必须遵守的访问约定，不能抵抗拿到 owner 凭证后主动修改表或策略的主体。集成测试、维护迁移可以使用该标志；新业务路由不要借它绕过用户隔离。

### 7.4 迁移历史与永久删除

| 迁移 | 当前意义 |
| --- | --- |
| [0001_initial.sql](./db/migrations/0001_initial.sql) | 初始配置、会话、审计结构及基础约束 |
| [0002_immutable_published_versions.sql](./db/migrations/0002_immutable_published_versions.sql) | 发布版本 UPDATE/DELETE 保护 |
| [0003_pin_thread_agent_version.sql](./db/migrations/0003_pin_thread_agent_version.sql) | Thread 的 Agent 与版本不能改绑 |
| [0004_single_owner_connection.sql](./db/migrations/0004_single_owner_connection.sql) | 单 owner 连接，维护标志，撤销旧 app 角色权限 |
| [0005_remove_thread_trash.sql](./db/migrations/0005_remove_thread_trash.sql) | 移除 Thread 的 deleted_at、purge_after 和清理函数 |
| [0006_delete_admin_definitions.sql](./db/migrations/0006_delete_admin_definitions.sql) | Agent/Skill 定义增加删除标记及“已删除必须停用”约束，保留版本和会话关系 |

部署配置删除接口前先执行标准 `db:migrate`，追加 0006，不修改已应用迁移。该标记仅用于 Agent/Skill 定义，不恢复 Thread 回收站。

当前 `DELETE /v1/threads/:id` 是物理删除，由外键级联删除 Messages、Runs 和工具审计，没有回收站、恢复或定时清理功能。0005 在发现旧回收站中仍有数据时会主动失败，需要先确认并处理遗留数据，不能跳过账本或直接修改 checksum。

删除接口未在服务端检查 activeRuns；Web 只在当前聊天运行中禁用删除按钮。因此“不能删除运行中的会话”不是后端不变量，其他客户端的并发删除可能影响 Run 后续持久化。

迁移脚本按文件名排序、逐文件事务、SHA-256 校验历史；没有自动 down migration，也没有全局迁移并发锁。新结构追加 migration，禁止用修改旧 SQL 的方式绕过 drift。

## 8. HTTP、身份与 SSE 契约

### 8.1 身份和工具上下文

所有 `/v1/*` 先经过 `internalIdentityMiddleware`，要求 Origin 等于 WEB_BASE_URL 的 origin，以及：

| Header | 要求 |
| --- | --- |
| `x-bioaz-user-id` | UUID |
| `x-bioaz-role` | user / admin |
| `x-bioaz-session-version` | 正整数；Runtime 只校验格式，不查询 Web 当前版本 |

`/v1/admin/*` 还经过 `adminOnly`。Runtime 不解析浏览器 cookie，也不单独验证 Auth.js JWT。

向 Web 发请求时：Catalog 带 Runtime Origin；MCP 另外带 `x-bioaz-user-id`、`x-bioaz-run-id`、`x-bioaz-agent-version-id`、`x-bioaz-tool-scope`。scope 是 `{ key, schemaHash }[]` 的 JSON 经 base64url 编码，没有签名。

Runtime Origin 由 `http://${HOST}:${PORT}` 拼接。HOST=0.0.0.0 时生成的 Origin 也会是该形式，不自动变成外部域名；部署时必须使 Web 的 ALLOWED_MCP_ORIGINS 与实际发出的头匹配。

这些头的信任依赖私网隔离，Origin 不是来源身份认证。当前决策见 [Web ADR 0005](../bioaz-agent-web/docs/adr/0005-private-network-service-trust.md)。

### 8.2 用户和健康接口

| 方法 / 路径 | 请求或响应 | 说明 |
| --- | --- | --- |
| `GET /healthz` | `{ status: "ok" }` | 不经过 /v1 身份链 |
| `GET /readyz` | `{ status: "ready" }` | 只探测数据库连接 |
| `GET /v1/agents` | `{ items: [...] }` | 全局已发布且启用 Agent |
| `POST /v1/threads` | `{ agentId }` → 201 Thread | 固定当时最新发布版本 |
| `GET /v1/threads` | `{ items: [...] }` | 当前用户会话，按 updated_at 倒序 |
| `GET /v1/threads/:id` | Thread + messages | 当前用户完整持久化消息 |
| `DELETE /v1/threads/:id` | `{ id }` | 当前用户永久删除 |
| `POST /v1/threads/:id/runs` | 严格 Run body → SSE | 处理一次输入 |
| `POST /v1/runs/:id/cancel` | `{ id, status }` | 发取消信号或返回已有终态 |
| `GET /v1/capabilities/models` | `{ items: string[] }` | 配置中的精确模型 allowlist |

当前没有分页参数、Run 查询/列表 API、审计查询 API、Thread 改名/换版本 API。列表数据量增长时，应先扩展合同再修改 UI，不能假设服务器已有分页行为。

### 8.3 管理接口

| 路径 | 方法 | body / 用途 |
| --- | --- | --- |
| `/v1/admin/agents` | GET / POST | 列表或创建草稿 |
| `/v1/admin/agents/:id` | PUT / DELETE | 完整更新草稿与绑定；或删除入口并停用，成功返回 `{ id }` |
| `/v1/admin/agents/:id/publish` | POST | 201 `{ id, agentId, version, publishedAt }` |
| `/v1/admin/skills` | GET / POST | 列表或创建文本 Skill 草稿 |
| `/v1/admin/skills/:id` | PUT / DELETE | 完整更新草稿；或删除无草稿绑定的 Skill，成功返回 `{ id }` |
| `/v1/admin/skills/:id/publish` | POST | 创建 SkillVersion |
| `/v1/admin/tool-catalog` | GET | 读取本地投影 |
| `/v1/admin/tool-catalog/refresh` | POST | 刷新并返回目录数组 |

Agent body：`name, description?, systemPrompt, modelId, enabled?, skillIds?, toolKeys?`。Skill body：`name, description?, content, enabled?`。可选字段有默认值，PUT 遗漏绑定数组会变成空数组，不能用它模拟只改一个字段的 PATCH。

### 8.4 SSE 事件与错误

```text
event: run.started
data: {"type":"run.started","runId":"..."}

```

每条事件由 `event:`、JSON `data:` 和空行组成。定义位于 [RunEvent](./src/modules/runs/service.ts)，编码位于 [sendEvent](./src/app.ts)。

| type | 字段 | 意义 |
| --- | --- | --- |
| `run.started` | runId | 已创建运行记录 |
| `message.delta` | delta | 文本片段 |
| `tool.started` / `tool.completed` / `tool.failed` | toolCallId, tool | 单次工具审计开始、完成、失败；不传递参数、结果或内部异常 |
| `run.completed` | runId | 成功终态已持久化 |
| `run.failed` | runId, error | 执行失败；创建前错误可能没有 runId |
| `run.cancelled` | runId | 取消终态 |

body 校验发生在开启 SSE 之前，失败可得到 HTTP 400 JSON；后续执行检查在 `flushHeaders()` 后，错误通过 HTTP 200 中的 run.failed 表达。JSON 错误中间件将 AppError 映射到指定状态、ZodError 映射 400、唯一冲突映射 409，其余异常记录日志后返回 500。

Web 按 `toolCallId` 将工具状态显示在对应助手消息里，同名并发调用分别更新。Run 取消或失败会将页面仍在运行的调用标为已取消；断线或缺失工具结束事件时显示状态未知。已收到的完成和失败状态不会被 Run 终态覆盖。

没有事件序号、Last-Event-ID、重放日志或 SSE heartbeat；浏览器和代理不能把这个协议当作支持自动续传的事件订阅服务。工具展示仅使用当前页面收到的事件，`GET /v1/threads/:id` 仍只返回 Thread 和持久化消息，不恢复审计记录。

## 9. 失败、取消与恢复边界

### 9.1 状态转换

```mermaid
stateDiagram-v2
  [*] --> running: 事务创建 Run
  running --> completed: 最终回答与终态保存成功
  running --> failed: 非中止异常
  running --> cancelled: 用户取消或断线或超时
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
```

`cancelling` 是 cancel API 的临时响应文字，不是 runs.status 的合法数据库值。

| 触发 | 实现与结果 |
| --- | --- |
| 用户点击停止 | `cancelRun` 找到本进程同用户 controller，abort reason=RUN_CANCELLED |
| SSE 连接关闭 | `res.close` → connectionSignal → controller，reason=CLIENT_DISCONNECTED |
| 总运行超时 | RUN_TIMEOUT_MS 定时器 abort，最终状态是 cancelled，error_code=RUN_TIMEOUT |
| 工具请求超时 | MCP defaultToolTimeout；SDK 错误路径决定工具及最终 Run 结果 |
| 模型/工具执行异常 | 无 abort 时 Run failed；错误 message 截断为 200 字符 |
| 当前进程找不到活动 Run | 若 DB 已终态直接返回，否则 `RUN_NOT_ACTIVE_IN_THIS_PROCESS` |

Agent 停用只在新 Run 启动前检查，不会主动中断已运行的模型。Tool 停用在 MCP 发现与调用时复查；已执行出去的副作用没有自动撤销保证。Skill 停用不会让已经冻结的 Skill 文本从旧 AgentVersion 中消失。修改模型白名单只在创建、编辑、发布 Agent 时检查，旧版本 Run 没有额外重新检查 allowlist。

### 9.2 当前恢复能力

`activeRuns` 是本进程 Map，不在数据库中保存 AbortController，不支持跨实例广播取消。数据库唯一索引能防止多实例同时占用一个会话，但不能把取消请求路由到正确进程。

当前没有重启时扫描并修复遗留 running Run、任务重试、Worker 接管或 checkpoint 恢复。进程异常退出可能留下 running 记录，进而因唯一索引阻止会话继续运行。关闭钩子也没有显式遍历 activeRuns 完成中止和数据库收尾。

因此 [重建 Run 的 ADR](./docs/adr/0001-rebuild-runs-from-messages.md) 中“失败后取消而非恢复”应理解为设计方向；不能据此声称进程崩溃后数据库状态会自动收敛到 cancelled。

常规错误处理也依赖数据库可写；若终态事务本身失败，数据库状态不保证完成收尾。生产恢复流程目前没有仓库脚本，应先确认故障进程、记录和影响范围，再单独设计维护操作。

## 10. 配置、本地启动与构建

### 10.1 配置来源和作用

[src/config/index.ts](./src/config/index.ts) 首次读取时解析 process.env 并缓存。服务入口和迁移/假模型联调相关脚本按各自代码加载配置；`server.ts`、migrate、smoke:mcp 使用 dotenv/config 读取工作目录的 `.env`，已有进程环境优先。修改配置后需重启服务。

| 变量 | 默认 / 要求 | 作用 |
| --- | --- | --- |
| `HOST`, `PORT` | 127.0.0.1 / 4000 | HTTP 监听，也参与发给 Web 的 Origin |
| `DATABASE_URL` | 必填 | runtime_db 的 owner 连接 |
| `WEB_BASE_URL` | http://127.0.0.1:3001 | Catalog 地址和可信 Web Origin |
| `MCP_URL` | http://127.0.0.1:3001/api/mcp | 单一 Web MCP 服务地址 |
| `OPENAI_BASE_URL` | 必填 URL | OpenAI 兼容模型端点 |
| `OPENAI_API_KEY` | 必填非空 | 模型凭证，只在 Runtime 服务端使用 |
| `ALLOWED_MODELS` | 必填，逗号分隔 | 管理表单可选及发布允许的精确 model ID |
| `RUN_TIMEOUT_MS` | 120000 | 总 Run 中止定时器 |
| `TOOL_TIMEOUT_MS` | 15000 | MCP 调用超时 |
| `MAX_AGENT_STEPS` | 8，范围 1–64 | 转换为 recursionLimit |
| `RUNTIME_DATABASE_TEST_URL` | 可选，仅测试文件读取 | 启用真实 PostgreSQL RLS 集成测试 |
| `FAKE_OPENAI_PORT` | 4010，仅假模型脚本读取 | 本地假模型端口 |

配置要求 ALLOWED_MODELS 原字符串非空，但拆分后不会额外检查数组非空；不要配置成只有逗号或空格。项目并未验证模型供应商确实支持 allowlist 中每个 ID，需通过实际请求确认。

### 10.2 从干净环境启动两个项目

先按 [Web 指南](../bioaz-agent-web/CODEBASE.md#9-本地环境与配置) 初始化 PostgreSQL、Web 迁移和 seed，并启动 Web。然后在 Runtime 根目录：

```bash
corepack pnpm install --frozen-lockfile
# .env 已存在则保留；编辑数据库和模型占位值
cp -n .env.example .env
corepack pnpm db:migrate
corepack pnpm dev
```

迁移脚本只需要 DATABASE_URL，服务启动需要完整配置。本仓库 `.env.example` 指向真实 OpenAI 兼容服务的示例地址，并不是默认假模型配置。

若要用确定性假模型完成本地工具链路：

```bash
# 终端 A，在 Runtime 根目录
corepack pnpm dev:fake-model
```

```bash
# 终端 B，在 Runtime 根目录；确保本地 DATABASE_URL 和 Web 地址已配置
OPENAI_BASE_URL=http://127.0.0.1:4010/v1 \
OPENAI_API_KEY=local-fake-key \
ALLOWED_MODELS=test-model \
corepack pnpm dev
```

[scripts/fake-openai-server.ts](./scripts/fake-openai-server.ts) 固定先调用 get_current_time，再返回固定文本，不是通用模型模拟器。测试 Agent 应绑定时间工具；`CANCEL_ME` 会延迟响应用于取消测试。这条路径验证集成逻辑，不验证真实模型质量或供应商兼容性。

### 10.3 构建与进程形式

```bash
corepack pnpm typecheck
corepack pnpm lint
corepack pnpm test
corepack pnpm build
corepack pnpm start
```

`dev` 是 tsx watch；`build` 执行 `tsc -p tsconfig.build.json` 输出到 dist；`start` 是 `node dist/server.js`。构建配置排除 tests、scripts 目录，但 src 下的 `.test.ts` 没有专门排除，不能认为 dist 必然只含业务文件。

目前没有 Runtime Dockerfile、独立 Compose、生产启动管理器或 CI/CD 配置。Web 和 Runtime 的默认监听都面向本机，真正容器部署还需要设计监听地址、私网、内部路径隔离和 SSE 代理配置；这些不由现有脚本自动完成。

## 11. 协作开发与扩展入口

### 11.1 按需求找到正确模块

| 需求 | Runtime 改动 | Web / 合同配合 |
| --- | --- | --- |
| Agent 新增配置项 | agents schema、草稿 SQL、新 migration、发布快照、加载类型、runner | 管理表单与 DTO；旧版本默认行为 |
| 新增 Skill 元数据 | skills 输入、版本快照、Agent 复制逻辑 | 编辑/发布表单；不误把草稿直接用于 Run |
| 接入新业务工具 | 通常不写工具实现；同步 Catalog，绑定并发布 | Web registry、登记和 MCP 实调 |
| 新增模型参数 | config 或 AgentVersion、runner | 模型能力选择、发布校验；不增加 Run 级任意覆盖 |
| 改 Run 事件或工具状态 | RunEvent、observer、app SSE 编码 | ChatClient 解析和状态展示、smoke 断言 |
| 增加用户内容表/API | migration 的 user_id、RLS、相关外键、withUser | 用户入口与 DTO；跨用户猜 ID 测试 |
| 增加持久记忆或文件能力 | 状态所有权、后端存储、授权、删除与恢复合同 | 上传/下载/恢复界面和权限；当前代码尚无完整实现 |
| 多实例或后台任务 | 取消协调、状态收尾、重启恢复、事件交付 | 客户端断线语义与重连合同必须共同调整 |

### 11.2 新增 Agent 配置字段的完整路径

不能只在管理表单和 createDeepAgent 参数中各加一行。需要沿以下路径保持一致：

```text
Web 表单与 DTO
  → Runtime agentInputSchema
  → AgentDefinition 草稿列
  → publishAgent 校验和版本复制
  → AgentVersion 列
  → loadAgentVersion / AgentRuntimeConfig
  → executeDeepAgent
  → 旧 Thread 与新 Thread 行为验证
```

字段属于运行配置时，应冻结进 AgentVersion；属于实时启停治理时，应明确由当前定义读取，不混入不可变缓存。具体边界由该字段语义决定。

### 11.3 跨仓库改动的评审要点

- 路由方法、路径、大小写字段、响应包裹形式与消费者一致。刷新目录返回数组，普通列表通常返回 `{ items }`。
- 普通用户内容查询使用 withUser，管理员角色不会自动获得他人内容。
- 已发布配置保持不变，维护旁路不进入常规请求。
- 改工具 Schema 时，同时考虑旧 AgentVersion 的 hash；新发布不迁移旧 Thread。
- SSE 先发头后的错误仍按事件传递；新增事件要有前端消费或明确用途。
- 新依赖或 SDK 升级重新核对默认工具、子代理和持久化行为。

这是依据现有代码整理的协作检查点；当前没有自动共享合同包、OpenAPI 生成或仓库定义的分支/评审制度。

## 12. 验证与运行维护

**配置删除验证（2026-09-08）：** 本机 `runtime_db` 已通过标准迁移器应用 0006；类型检查、Lint、TypeScript 构建和 16 项测试通过（含原有 6 项 RLS 集成测试、新增 1 项配置删除集成测试）。真实 Web→BFF→Runtime HTTP 检查验证了草稿绑定冲突 409、Agent/Skill 删除 200、重复删除 404。测试临时记录均已清理；未执行真实模型调用或生产环境验收。

`tests/admin-deletion.integration.test.ts` 使用显式 `RUNTIME_DATABASE_TEST_URL` 验证已发布配置删除、Skill 引用拦截、旧会话和版本保留、新 Run/新会话/重新编辑发布拒绝、重复删除和已删除 Skill 绑定拒绝。数据库需先完成 0006；测试创建独立记录，并仅在收尾按记录 ID 使用 maintenance 清理。Catalog 同步在该测试中使用替身，不代表模型或 MCP 实际调用验收。


**工具失败事件验证（2026-09-08）：** 类型检查、Lint 和 10 项测试通过，7 项数据库集成测试因未设置测试库变量跳过。新增 Run service 测试使用执行器和数据库替身，确认工具失败后立即发送 `tool.failed`、同名重试使用不同调用 ID、内部异常不进入工具 SSE，以及恢复后仍可发送 `run.completed`；未执行真实模型或 MCP 跨服务联调。

### 12.1 测试对应哪些保证

| 文件 / 命令 | 验证内容 | 条件 |
| --- | --- | --- |
| [src/shared/contracts.test.ts](./src/shared/contracts.test.ts) | Run body、额外覆盖字段拒绝、消息长度 | 无数据库 |
| [src/modules/runs/service.test.ts](./src/modules/runs/service.test.ts) | 工具失败即时 SSE、同名调用 ID 隔离、恢复后 Run 完成、不泄露内部工具异常 | 执行器和数据库使用替身 |
| [src/http/internal-network.test.ts](./src/http/internal-network.test.ts) | Tool scope 编码 | 无数据库；不是私网隔离验收 |
| [tests/rls.integration.test.ts](./tests/rls.integration.test.ts) | 用户隔离、越权写、版本不可变、Thread 不换绑、永久删除和旧回收站结构移除 | 明确设置测试 DB URL，完成所有迁移；会写入并清理测试记录 |
| `corepack pnpm smoke:mcp` | Web Catalog/MCP 的 Host/Origin、scope、真实时间工具、Schema mismatch | Web 和其数据库已准备；不需模型或 Runtime HTTP 监听，但 config 必填项仍需存在 |
| Web 的 `corepack pnpm smoke:platform` | 从登录到发布、对话、模型→MCP、隔离、取消、开关 | 两服务、数据库、假模型；会改测试环境数据 |
| Web 的 `corepack pnpm test:e2e` | 浏览器发布与双用户流程 | Chrome、服务和测试凭证 |

开启 RLS 测试时，先让测试库应用全部 migration，并显式设置变量：

```bash
RUNTIME_DATABASE_TEST_URL='postgresql://<runtime-owner>:<password>@<host>:<port>/<test-db>' \
corepack pnpm test
```

测试清理使用 maintenance，并非普通 API 的权限路径。不设置该变量时，6 项数据库测试会 skip，不能将 `pnpm test` 的退出码 0 当成数据库隔离已验证。

**本次核验结果（2026-09-07）：** `corepack pnpm typecheck`、`corepack pnpm lint`、`corepack pnpm build` 通过；`corepack pnpm test` 的 2 个单元测试文件、9 项测试通过，6 项 PostgreSQL 集成测试因未设置测试库变量跳过。模块路径、脚本引用和文档链接已静态核对；未执行数据库迁移、跨服务 smoke、浏览器验收或真实模型调用。

### 12.2 错误定位表

| 错误或现象 | 首查位置 | 解释 |
| --- | --- | --- |
| `INTERNAL_NETWORK_DENIED` | `http/internal-network.ts` 与 Web 地址配置 | Web Origin 不匹配；这不证明部署网络已经隔离 |
| `INVALID_INTERNAL_IDENTITY` | Web 身份头生成与 Runtime Zod schema | ID、角色、sessionVersion 格式问题 |
| `ADMIN_REQUIRED` | adminOnly / Web 会话角色 | 登录不等于管理权限 |
| `NOT_FOUND` | `modules/threads` / withUser | 不存在或当前用户不可见 |
| `TOOL_CATALOG_UNAVAILABLE` | `modules/tools`、Web Catalog | Web 不可达、目录失配或超时 |
| `TOOL_UNKNOWN_OR_DISABLED` | 发布查询与投影 | 草稿绑定工具不在可用目录 |
| `TOOL_SCHEMA_MISMATCH` | Web MCP 实现与版本 hash | 冻结 Schema 与现部署不一致 |
| `MCP_TOOL_SET_MISMATCH` | runner 的发现集合比较 | Tool 被停用、未登记或名称不一致 |
| `RUN_ALREADY_EXISTS` | runs 插入和唯一索引 | 重复键或已有活动 Run |
| `RUN_NOT_ACTIVE_IN_THIS_PROCESS` | activeRuns 与数据库状态 | 取消路由到另一进程，或重启后遗留状态 |
| `EMPTY_AGENT_RESPONSE` | runner 最终 AI 消息提取 | SDK 返回结果无有效文本 |
| 页面刷新丢失片段 | runs 最终保存逻辑 | 部分 token 没有逐段落库 |
| `Migration drift` | scripts/migrate.ts 和账本 | 已执行文件 checksum 与当前文件不同 |

### 12.3 运维时不能假设已具备的能力

数据库保存了 Run 和工具审计，但没有运维查询 UI、自动告警、Run 超时回收扫描、分布式取消、跨 Run checkpoint 恢复或生产回滚脚本。服务运行日志目前以 console 为主，没有统一 request ID 中间件或结构化日志平台集成。

只读排障可以沿 User ID → Thread ID → Run ID → tool_call_audits 追踪；使用用户内容查询时保持用户上下文。需要维护标志或更改状态的修复，应作为独立维护操作处理，不能直接复用普通请求入口绕过版本与隔离约束。

上线前需要真实部署证据来确认内部端点不可被公网直连、SSE 代理没有缓冲、模型和 MCP 可达、迁移账本匹配以及进程中断时的处理流程。本指南只陈述当前代码能力，不替代这些环境验收。

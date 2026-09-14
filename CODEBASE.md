# BioAZ Agent Runtime 技术架构与协作开发指南

> 面向 Runtime、工具集成和平台联调开发者。后台执行相关章节依据 2026-09-14 工作区源码、SQL 迁移、已安装 SDK 和测试更新；不是线上部署验收报告。
> 本文中的代码路径均相对本仓库根目录。配套阅读：[Web 技术架构](../bioaz-agent-web/CODEBASE.md)、[统一术语](../bioaz-agent-web/CONTEXT.md)。

维护约定见 [AGENTS.md](./AGENTS.md)：每次功能开发、修复或重构都检查本文；影响跨服务行为时同时检查两份架构文档，在同一任务中完成必要更新，并报告验证情况。

## 阅读导航

- [1. Runtime 负责什么](#1-runtime-负责什么)
- [2. 技术栈、模块与启动顺序](#2-技术栈模块与启动顺序)
- [3. 核心对象和实时配置](#3-核心对象和实时配置)
- [4. Agent 与 Skill 如何保存](#4-agent-与-skill-如何保存)
- [5. 一次 Run 的完整执行链](#5-一次-run-的完整执行链)
- [6. Deep Agents、模型和 MCP 的装配](#6-deep-agents模型和-mcp-的装配)
- [7. 数据模型、RLS 与事务](#7-数据模型rls-与事务)
- [8. HTTP、身份与 SSE 契约](#8-http身份与-sse-契约)
- [9. 失败、取消与恢复边界](#9-失败取消与恢复边界)
- [10. 配置、本地启动与构建](#10-配置本地启动与构建)
- [11. 协作开发与扩展入口](#11-协作开发与扩展入口)
- [12. 验证与运行维护](#12-验证与运行维护)

## 1. Runtime 负责什么

**Runtime 是 Agent 配置和执行状态的权威服务。** 它既管理 Agent/Skill 当前配置和绑定，也负责会话、模型调用、工具编排、Run 状态及工具审计。

Web 发来“当前用户在某个会话里说了一句话”，Runtime 自己决定该会话对应哪个 Agent、使用什么模型、Prompt、Skill 和工具。Web 不需要也不能在每次 Run 里提交完整 Agent 配置。

```mermaid
flowchart LR
  W[Web：身份和界面] --> A[app.ts：HTTP、权限、SSE]
  A --> C[modules/agents + skills：当前配置]
  A --> T[modules/threads：用户会话]
  A --> R[modules/runs：执行生命周期]
  C --> D[(runtime_db)]
  T --> D
  R --> D
  R --> E[modules/execution：SDK 装配]
  E --> M[OpenAI 兼容模型]
  E -->|MCP| WT[Web：工具实现]
```

Web 侧的 [MCP](../bioaz-agent-web/src/lib/services/tools/mcp.ts) 负责工具执行；[BFF](../bioaz-agent-web/src/lib/runtime-gateway/proxy.ts) 负责浏览器转发。Web Server Action 位于 src/actions/。

Runtime 不负责浏览器登录、密码、User 管理和工具实现代码，不直接访问 `web_db`。它接受 Web 的可信身份头，使用自身数据库保存业务配置和用户内容；调用工具时，再把 Run 的 scope 发送给 Web MCP。

当前是一个 Express 进程内的模块化服务：`runs/service.ts` 接收任务与管理实例，`scheduler.ts` 公平调度，`executor.ts` 执行并持久化，`events.ts` 提供快照和重放。没有独立 Worker 或 Redis。Deep Agents 负责模型和工具循环；是否允许使用某个 Agent、用户能读哪些会话、结果何时落库由平台代码与 SQL 决定。

## 2. 技术栈、模块与启动顺序

### 2.1 技术栈

版本依据 [package.json](./package.json) 和 [pnpm-lock.yaml](./pnpm-lock.yaml)。

| 技术                      | 仓库声明                                            | 用途                                        |
| ------------------------- | --------------------------------------------------- | ------------------------------------------- |
| Node.js / pnpm            | Node ≥24 / pnpm 10.15.1                             | 服务运行与依赖安装                          |
| TypeScript / Express      | 5.9.3 / 5.2.1                                       | HTTP 服务和类型检查                         |
| Deep Agents / LangChain   | 1.13.3 / 1.5.10                                     | Agent 执行和回调                            |
| `@langchain/openai`       | 1.3.0                                               | ChatOpenAI 模型适配                         |
| `@langchain/mcp-adapters` | 1.1.4                                               | Web MCP 工具发现和调用                      |
| PostgreSQL / pg           | 本地由 Web Compose 提供 PostgreSQL 16.4 / pg 8.23.0 | 配置、会话、审计，直接 SQL，无 ORM    |
| Zod / Helmet              | 4.5.4 / 8.1.0                                       | 参数验证、安全响应头                        |
| Vitest                    | 4.0.18                                              | 合同与数据库隔离测试                        |
| LangSmith                 | 0.9.0，含 pnpm override                             | 已安装 SDK 依赖；应用未单独实现追踪管理模块 |

### 2.2 模块责任

| 文件                                                                                       | 关键符号                                                        | 责任                                        |
| ------------------------------------------------------------------------------------------ | --------------------------------------------------------------- | ------------------------------------------- |
| [src/server.ts](./src/server.ts)                                                           | 进程入口、`shutdown`                                            | dotenv、监听、关闭连接池 |
| [src/app.ts](./src/app.ts)                                                                 | `createApp`                                        | 路由装配、请求解析、权限链、SSE 输出        |
| [src/config/index.ts](./src/config/index.ts)                                               | `config`                                                        | 环境变量校验和进程内配置缓存                |
| [src/database/index.ts](./src/database/index.ts)                                           | `query`, `transaction`, `withUser`                              | 连接池、事务和 RLS 上下文                   |
| [src/http/internal-network.ts](./src/http/internal-network.ts)                             | `internalIdentityMiddleware`, `adminOnly`, `internalMcpHeaders` | 接收 Web 身份，生成 MCP 请求头      |
| [src/modules/agents/service.ts](./src/modules/agents/service.ts)                           | `createAgent`, `updateAgent`, `loadAgentConfiguration`       | 当前配置、事务绑定、运行快照与状态校验        |
| [src/modules/skills/service.ts](./src/modules/skills/service.ts)                           | `createSkill`, `updateSkill`, `deleteSkill`                                                  | 文本 Skill 当前内容与软删除                 |
| [src/modules/threads/service.ts](./src/modules/threads/service.ts)                         | `createThread`, `getThread`, `loadThreadForRun`, `deleteThread` | 按用户读取与写入会话                        |
| [src/modules/runs/service.ts](./src/modules/runs/service.ts)                               | `submitRun`, `cancelRun`, `startBackgroundRuntime`                            | 并发控制、持久化、审计、取消、事件          |
| [src/modules/execution/deep-agent-runner.ts](./src/modules/execution/deep-agent-runner.ts) | `executeDeepAgent`, `DeepAgentExecutionEvent`                  | 装配模型与 MCP，将单一 stream 投影为平台事件 |
| [src/modules/execution/tool-display.ts](./src/modules/execution/tool-display.ts)           | `extractToolDisplay`                                          | 校验 MCP 提供的安全工具展示结果             |
| [src/modules/subtasks/delegation.ts](./src/modules/subtasks/delegation.ts) | `SubtaskQueue`, `delegationMiddleware` | 单层委派、可取消队列与独立执行适配 |
| [src/modules/subtasks/repository.ts](./src/modules/subtasks/repository.ts) | `recordSubtask`, `loadRunHistory` | 子任务生命周期和安全历史查询 |
| [src/shared/contracts.ts](./src/shared/contracts.ts)                                       | `runRequestSchema`                                              | Run body 的严格合同                         |
| [src/shared/errors.ts](./src/shared/errors.ts)                                             | `AppError`, `errorMiddleware`                                   | JSON 错误映射                               |

目录约定如下：`app.ts` 和 `server.ts` 只做组合与启动；业务能力进入 `modules/<业务>/`；配置、数据库和 HTTP 信任边界分别进入 `config/`、`database/`、`http/`；无业务归属的合同和错误进入 `shared/`。新增业务时优先建立独立模块目录，不把新 service 平铺回 `src/`。

模块之间没有独立 RPC。路由直接调用模块 service，service 使用参数化 SQL；数据库实体没有 ORM model 层。修改一个行为时，优先沿入口函数追踪到对应模块的 SQL 和执行事件，而不是增加无依据的抽象层。

### 2.3 启动顺序

1. `server.ts` 加载环境变量，建立最大 15 个连接的 PostgreSQL Pool；获取连接最多等待 5 秒，单条 SQL 最多执行 10 秒。
2. `startBackgroundRuntime()` 用独立数据库连接持有会话级 advisory lock，第二个执行实例启动失败。持锁连接每 2 秒探测一次，连接或查询失败会停止接收和执行。
3. 在启动维护事务中，将全部遗留 queued/running Run 改为 failed / RUNTIME_INTERRUPTED，收尾未结束子任务和工具，保留草稿并写入终态事件。
4. 创建单实例调度器后才监听 HTTP。`/readyz` 同时检查数据库与后台调度健康；`/healthz` 仅表示进程存活。
5. SIGINT/SIGTERM 停止接收、中断排队和运行任务、等待收尾，再释放实例锁和连接池；15 秒内不能完成则退出进程，遗留记录由下一次启动清理。

启动不自动迁移或 seed，必须先应用追加迁移。就绪检查不代表模型供应商、业务工具或真实吞吐量已通过验收。

## 3. 核心对象和实时配置

AgentDefinition、SkillDefinition 保存当前字段；AgentSkillBinding、AgentToolBinding 和 AgentSubagentBinding 保存有序关系。Subtask 保存根 Run 内的独立委派执行记录。Thread 只固定 Agent 身份，Run 不保存配置版本。定义的 enabled、deleted_at 和 allow_direct_chat 决定直接新会话/新 Run 是否可用；委派只检查启停和配置，不受直接对话开关限制。

每次 Run 在占用会话后，通过 `loadAgentConfiguration()` 的一条聚合 SQL 读取一致快照，包括主 Agent 和直接关联子 Agent 的字段、各自全部 Skill 的状态与内容、全部 Tool key；不递归加载下级关系。没有跨 Run 的配置缓存；已开始的 Run 不受之后的 Agent/Skill 保存影响。Tool 在 Web MCP 调用前仍复查当前状态。

保存立即影响所有既有会话的下一次 Run；历史 Run 不再保证配置复现。术语见 [CONTEXT.md](../bioaz-agent-web/CONTEXT.md)，决策见 [ADR 0006](../bioaz-agent-web/docs/adr/0006-live-agent-configuration.md)。

## 4. Agent 与 Skill 如何保存

Agent 创建/更新使用 `agentInputSchema`，字段与 `agent_skills`、`agent_tools`、`agent_subagents` 在同一事务中写入；更新先锁住 Agent 行，再删除并重建有序关系。保存不检查 Skill 启用或删除状态、Tool 是否存在，以及模型是否在白名单。请求格式、主键、本地 Skill 外键和事务仍生效；伪造 Skill UUID 被数据库拒绝。

Skill 保存直接写 `content`。删除 Agent/Skill 采用软删除并设置 enabled=false，关系保留；删除 Skill 不再检查是否被绑定。管理员列表排除软删除项，Agent DTO 保留 skillIds/toolKeys/subagentIds，管理界面展示失效绑定并允许明确解除。

新 Run 检查 Agent 状态、模型白名单及所有绑定 Skill；无效 Skill 返回 `AGENT_SKILL_BINDING_INVALID`。Tool 可用性由 Web MCP 统一检查，Runtime 不保存 Tool 主数据或投影。

普通 Agent 列表返回 enabled、allowDirectChat 且未删除的当前定义。关闭直接对话后，新会话和旧会话的新 Run 均被后端拒绝，历史查询和其他主 Agent 的委派仍可用。没有发布路由、发布按钮、版本号或目录同步步骤。

## 5. 一次 Run 的完整执行链

### 5.1 接收：固定配置并保存任务

入口为 `POST /v1/threads/:id/runs` → [submitRun](./src/modules/runs/service.ts)，成功返回 **202 `{ id, status }`**。接收完成后浏览器断开、退出登录或切换会话不会取消任务。

接收临界区串行执行幂等检查、Thread 行锁、活动 Run 检查、容量检查、配置读取和落库。同一事务保存 queued Run、用户 Message、会话标题与 run.queued 事件；提交后才交给调度器。满额或无权访问不留下消息或任务。

入队时固定主 Agent、直接子 Agent、模型、Prompt、Skills 和工具关系，在内存中保留至任务结束。出队只复查这些 Agent 是否仍启用、未删除；失效则任务失败。普通配置编辑不替换提交快照，业务工具仍在实际调用边界复查。配置业务校验失败的输入保留为可追踪的 failed Run，不调用模型。

### 5.2 全局、用户、模型配额与幂等

[RunScheduler](./src/modules/runs/scheduler.ts) 默认全局运行 10、每用户运行 2，全局排队 20、每用户排队 2。根 Run 占运行名额直到执行与收尾完成；可以直接启动时不占排队容量。用户间公平轮转，同一用户内部 FIFO，达到用户运行上限时允许其他用户先开始。

相同 user/thread/client_message_id 和消息返回原 Run；相同键配不同消息报 RUN_IDEMPOTENCY_CONFLICT。同一会话另一活动任务报 RUN_ALREADY_EXISTS，数据库唯一索引继续提供最终保护。满队列报 HTTP 429 / RUN_QUEUE_FULL。

根任务排队最长 30 分钟，超时为 failed / RUN_QUEUE_TIMEOUT；开始执行后普通任务最多 2 分钟、含子 Agent 最多 10 分钟，等待模型名额、内部子任务等待和汇总均计入执行时限。

[model-limiter.ts](./src/modules/execution/model-limiter.ts) 在共用 HTTP fetch 入口限制主、子 Agent 及使用该模型入口的内部请求，默认全局 10。名额从发请求持有到响应体结束、失败或取消，不能在响应头到达时释放。模型等待者可取消，重试也经过同一入口；工具执行不占模型请求名额。这不代替供应商 RPM/TPM 额度，也不覆盖其他应用共用 API Key 的消耗。

### 5.3 执行中：历史、工具和事件

用户消息保存后再次读取最近消息，确保本次输入包含在模型上下文中。`loadThreadForRun()` 取最近 50 条 Message，按时间和 ID 倒序取出后再反转为正序。会话页面 `getThread()` 读取的是完整历史，两者用途不同。

`executeDeepAgent()` 每个执行实例得到独立配置、User/Run ID、消息和 AbortSignal，各调用一次 DeepAgent `stream()`。它同时订阅 `updates`、`messages`、`tools`、`values` 四种模式，再归一为 `DeepAgentExecutionEvent`；不再执行 `invoke()`，也不再注入自定义 callback observer：

- `updates` 中完整的模型 ToolCall → `tool.requested`，表示模型已经决定调用哪个工具并携带完整参数；Runtime 此时创建 requested 审计。
- `tools` 的 start/end/error → `tool.started` / `tool.completed` / `tool.failed`，依次推进审计。原始参数、结果、错误只写审计，不进入 SSE。
- `messages` 中 AI 文本片段 → `message.delta`，最多缓冲 100ms 或 8192 字符后合并写入草稿和事件；非文本事件先刷出前面的文本，不投影模型内部 reasoning。
- 最后一个 `values` 快照 → `execution.completed`，其最后一条有效 AI 文本是唯一持久化的最终回答。

SDK 正常提供模型 tool call ID 时，四种 stream 事件按该 ID 关联；缺失时执行器用工具名队列和 Run 内 fallback ID 兜底。后台执行器再为这个 Run 内 ID 分配平台审计 UUID。SSE 中 `toolCallId` 始终是平台审计 ID，不是 SDK callback ID 或模型 ID；排查时应沿 `tool_call_audits.run_id` 关联 Run。

完成事件可额外携带 `displayName` 与 `result`。它们不是从原始结果自动截取，而是 Web 工具实现通过 MCP `_meta.bioaz` 生成的白名单展示数据，Runtime 经过长度和结构校验后才持久化到 `display_name`、`display_result` 并投影到 SSE。没有有效展示数据时仍完成调用，但页面只显示名称和状态。

### 5.4 进度与终态的事务边界

[executor.ts](./src/modules/runs/executor.ts) 串行处理主子事件。每个事件的工具审计／子任务投影、Run 草稿或状态与 run_events 记录共用一个短事务，Run 行锁与单调 event_seq 保证顺序。HTTP 订阅读取已提交日志，不参与执行控制，也不持有执行事务。

成功时同一事务写最终 assistant Message、completed Run、会话更新时间和带最终 text 的 run.completed。最终回答以执行器最后 values 状态为准，替换过程草稿，避免流片段拼接与最终答案不一致。

失败或取消时保留已持久化草稿、用户消息和已完成结果；未结束子任务与工具收尾为 cancelled，并在同一事务写根终态。只有显式用户取消使用 Run cancelled；超时、中断和执行失败使用 failed 及稳定原因。页面将草稿标为未完成，不能将其当成权威最终 Message。

数据库失败会停止全局调度并中止其他执行；若连终态也无法保存，下一次启动负责收敛遗留状态。模型和工具的外部副作用不属于数据库事务，取消不会撤销已发生的业务操作。

### 5.5 子 Agent 委派

Agent 管理 DTO 新增 `allowDirectChat: boolean`（默认 true）和 `subagentIds: string[]`（默认空数组，按关联顺序保存）。请求拒绝重复 ID、自我关联，引用受本地外键约束；软删除关系保留。启用但关闭直接对话的子 Agent 仍可被其他 Agent 使用。

[delegation.ts](./src/modules/subtasks/delegation.ts) 用稳定的 `agent_<UUID去连字符>` 标识注册已关联 Agent，用名称和描述帮助主模型选择。主 Agent 可以同时拥有业务 Tools 和子 Agent。通过同名 `subAgentMiddleware` 替换 SDK 默认入口，禁用未配置的通用子 Agent；子执行器替换为空工具中间件，从能力上保证只委派一层。

`CompiledSubAgent` 适配器只取委派说明，构造独立 user 消息，再调用单次流式执行器。子 Agent 使用自己的 Prompt/Skills/模型/工具范围，不继承主对话或文件状态，结果只返回最终文本与执行状态。独立执行使用 Core 的 `AsyncLocalStorageProviderSingleton.runWithConfig` 清除父图 callback/config 继承，防止工具事件重复进入父流；执行实例 metadata 进一步区分文本流。SDK 升级需运行真实图测试验证这两个边界。

```mermaid
flowchart LR
  U[用户请求] --> R[根 Run 固定主子配置]
  R --> M[主 Agent 规划与调用工具]
  M --> D[task: 已关联 Agent]
  D --> Q[Run 内并发队列]
  Q --> C[独立子执行器]
  C --> T[子 Agent 自己的 MCP scope]
  C --> S[子任务状态与结果]
  S --> M
  M --> A[主 Agent 最终回答]
```

并发默认 `SUBAGENT_MAX_CONCURRENCY=3`；有子 Agent 的根 Run 使用 `SUBAGENT_RUN_TIMEOUT_MS=600000`，包括 Run 开始后的模型等待、子任务等待、执行及汇总；根任务排队独立计时。普通 Run 继续使用 RUN_TIMEOUT_MS，每个执行实例保留 MAX_AGENT_STEPS。用户取消、执行超时或服务中断向全部子任务传播；排队者不再启动，迟到结果不能改写终态。已发出的外部业务副作用不会自动撤销。

普通子任务失败返回 `SUBTASK_EXECUTION_FAILED` 给主 Agent，自行判断补派或说明信息不足，平台不自动重试业务操作。配置/工具授权错误和子任务事件持久化错误中止整个 Run。配置启动时失效分别报 `AGENT_DIRECT_CHAT_DISABLED`、`AGENT_SUBAGENT_BINDING_INVALID`；业务 Tool 继续在 MCP 执行边界复查。

主子事件由后台执行器的串行出口按“先落库、后 SSE”处理。工具 ID 加子任务实例前缀，审计额外保存 subtask_id。子任务普通文本不投影主回答，task 自身不重复显示成普通工具。子任务完成表示执行结束，不证明业务结论正确。

## 6. Deep Agents、模型和 MCP 的装配

### 6.1 每个 Run 重新装配

[执行器](./src/modules/execution/deep-agent-runner.ts) 每次新建 `MultiServerMCPClient`，HTTP 指向 MCP_URL，禁用 SSE fallback，使用 userId、runId、agentId 与 toolKeys 建立上下文。

Web 对全部请求 key 执行一致性检查后返回 tools/list；Runtime 不再维护版本 Hash 或版本工具集合比较。建连失败发生在调用模型前。SDK 包装的明确绑定错误归一为 `AGENT_TOOL_BINDING_INVALID`，网络错误保持原语义。

ChatOpenAI 使用本次配置的 modelId、temperature=0、streaming=true；DeepAgent 使用当前 Prompt 与 Skill、`checkpointer: false`。执行器消费一次多模式 `stream()`，不会在流结束后再 `invoke()`，因此模型和工具不会被重复执行。递归限制为 `MAX_AGENT_STEPS * 2 + 1`，不等同于精确工具调用次数。

工具调用中绑定失效由 `toolBindingGuard` 的 `wrapToolCall` 在执行边界捕获并触发专用 AbortController，而不是依赖 stream/callback 到达时机；即使 Agent 图把普通工具异常转成 ToolMessage，Run 仍失败。普通业务工具错误仍允许恢复。最终无有效文本报 EMPTY_AGENT_RESPONSE，finally 关闭 MCP。

### 6.2 平台 Skill 如何进入模型

`skillPrompt()` 将快照里的 Skill 名称、描述和内容追加到 systemPrompt 后的 `# Skills` 区段。当前没有把平台 Skill 配置传给 SDK 的 `skills` 文件目录参数，也没有扫描 SKILL.md、挂载脚本或执行管理员上传文件。

Prompt 拼接不是权限实现。Tool scope、运行配置校验和用户隔离都在外层代码或数据库里执行。

### 6.3 SDK 默认能力与平台能力要分开看

应用没有配置宿主文件系统 backend、shell、长期 store 或持久化 checkpointer。安装的 `deepagents@1.13.3` 默认使用 StateBackend，并装配文件操作、子代理、摘要等中间件；部分默认能力还受模型 harness profile 影响。

平台显式替换了默认子 Agent 中间件，只允许配置的单层委派；这不关闭 SDK 的所有内部文件或摘要能力。因此 `tools: mcpTools` 限定的是业务 MCP 工具范围，不能解释成模型完全没有框架内部工具。

SDK 的临时文件/工作状态存在本次调用内，不等于读写服务器真实目录。平台没有对这些状态提供跨 Run 的持久化恢复接口。

### 6.4 模型上下文与审计范围

持久化权威是 Runtime 的 Messages。下一轮重新装配时只回放最近 user/assistant 文本，不回放完整工具交互图，也没有恢复上次 LangGraph checkpoint。

`messages` stream 会发送调用期间的 AI 文本片段，最终保存的却是最后一个 `values` 状态里的最后一条有效 AI 文本。多次模型输出或 SDK 内部流程可能使过程片段与最终入库文本不同；完成事件携带权威最终文本，页面用它替换草稿。

`tools` stream 按名称记录，并未过滤成“仅 Web 注册工具”；加入或启用 SDK 内置工具后，审计中可能出现对应名称。审计 status 表示 SDK 工具生命周期的完成或失败，不自动等价于工具所代表的业务操作成功。当前没有计费、token 用量或自定义 LangSmith trace URL 入库逻辑。

## 7. 数据模型、RLS 与事务

### 7.1 数据归属和关系

```mermaid
erDiagram
  agent_definitions ||--o{ agent_skills : binds
  skill_definitions ||--o{ agent_skills : referenced_by
  agent_definitions ||--o{ agent_tools : allows
  agent_definitions ||--o{ threads : fixed_identity
  threads ||--o{ runs : contains
  threads ||--o{ messages : contains
  runs ||--o{ messages : groups
  runs ||--o{ tool_call_audits : records
  runs ||--o{ run_events : replays
```

`agent_definitions` 保存 system_prompt、model_id、enabled、deleted_at；`skill_definitions` 保存 content、enabled、deleted_at。关系表保留 position；agent_skills 对本地 Skill 有外键，agent_tools.tool_key 没有跨库外键。

Thread 保留 user_id、agent_id、title；Run 保留 thread_id、client_message_id、status、时间与 error_code。Message 和 Tool Audit 都通过 run_id 归属一次运行。Tool Audit 的状态为 requested/running/completed/failed/cancelled，并保存 arguments、原始 result、error_code、起止时间以及独立的 display_name/display_result；会话接口只投影可安全展示的字段，不下发原始审计内容。两者与用户 RLS 结构继续保留。没有版本表或 Tool 投影。Web 的 users 与 tool_definitions 不在 Runtime 数据库中。

`schema_migrations` 继续记录迁移文件、checksum 和执行时间。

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

Thread、Message、Run、Tool Audit 和 Subtask 用户数据表都启用并 FORCE RLS；普通路径比较 `user_id::text` 与 `app.user_id`。涉及用户内容的关系使用 `(user_id, id)` 组合外键，限制跨用户关联。0009 新增的子任务和子任务工具审计通过包含 user/thread/run 的复合外键保证归属；旧关系没有把所有“同 Run 必须同 Thread”的组合关系都编码为复合约束，具体关联一致性仍依赖调用路径正确构造。

管理员同样使用自己的 userId，不会因 role=admin 绕过 RLS。猜到别人的 Thread ID，查询结果仍为空，API 返回 NOT_FOUND。配置表没有逐用户 RLS；全局配置管理依赖 admin 路由判断。

### 7.3 owner 连接与 maintenance

应用和迁移当前共用 `bioaz_runtime_owner` 的 DATABASE_URL。初始化角色是 NOSUPERUSER、NOBYPASSRLS；配合 FORCE RLS，普通应用查询仍受隔离。

迁移 0004 将早期“owner 自动绕过”的规则改成事务局部 `app.maintenance='on'` 才能进入维护路径。维护标志允许 Thread 换绑，普通请求不会设置它。

这是受信代码必须遵守的访问约定，不能抵抗拿到 owner 凭证后主动修改表或策略的主体。集成测试、维护迁移可以使用该标志；新业务路由不要借它绕过用户隔离。

### 7.4 迁移历史与永久删除

后台执行使用追加迁移 `0010_background_runs.sql`：为 runs 增加 draft_text/event_seq，创建带 RLS 与级联外键的 run_events，并从既有成功消息补齐展示草稿，不清空业务数据。升级时停止接收新任务、完成或终止在途工作，运行 Runtime 迁移，再同步更新两端协议。Web 本次无需数据库迁移。

[0009_subagent_delegation.sql](./db/migrations/0009_subagent_delegation.sql) 只追加 allow_direct_chat、agent_subagents、subtasks、工具审计 subtask_id 及约束。子任务使用 FORCE RLS，随所属 Run/Thread 删除级联清理；不会清理既有数据。新库执行全量迁移；已有库由迁移器跳过已应用文件，仅追加 0009。以下清空数据的说明仅属于历史 0007，不是本次升级步骤。


历史 0001–0007 不可修改。[0007_live_agent_configuration.sql](./db/migrations/0007_live_agent_configuration.sql) 清空用户授权的全部配置和会话业务表，移除版本和投影结构，重命名当前字段及关系表，重建只锁定 Thread.agent_id 的触发器。追加的 [0008_streamed_tool_display.sql](./db/migrations/0008_streamed_tool_display.sql) 为工具审计增加 requested 状态与安全展示字段，不修改原始 arguments/result 的审计用途。

配套 Web 迁移只删除 catalog_revision，完整保留 Tool 记录、当前 Schema、实现关联、启用状态和账号认证数据。迁移账本保留；不从发布版本回填，也不创建历史归档表。

上线顺序：停止接收新 Run、排空或明确终止在途运行；备份两库并记录行数；同时升级两端数据库及服务；确认 Tool 主数据逐字段不变后再开放入口。回滚恢复两套备份和旧服务，不能仅回滚代码。迁移执行器逐文件事务维护 checksum，不支持并发执行或自动 down migration。

日常 Thread 删除仍为物理级联删除消息、Run 和审计；没有回收站。API 目前不阻止其他客户端并发删除运行中会话，此限制仍需在调用侧理解。

## 8. HTTP、身份与 SSE 契约

### 8.1 身份和工具上下文

子任务沿用根 Run ID 与用户 ID，agentId 和 tool scope 使用实际执行的子 Agent 配置，不合并主子权限。


所有 `/v1/*` 先经过 `internalIdentityMiddleware`，要求 Origin 等于 WEB_BASE_URL 的 origin，以及：

| Header                    | 要求                                            |
| ------------------------- | ----------------------------------------------- |
| `x-bioaz-user-id`         | UUID                                            |
| `x-bioaz-role`            | user / admin                                    |
| `x-bioaz-session-version` | 正整数；Runtime 只校验格式，不查询 Web 当前版本 |

`/v1/admin/*` 还经过 `adminOnly`。Runtime 不解析浏览器 cookie，也不单独验证 Auth.js JWT。

向 Web MCP 发请求时携带 Runtime Origin 和 `x-bioaz-user-id`、`x-bioaz-run-id`、`x-bioaz-agent-id`、`x-bioaz-tool-scope`。scope 是 `string[]`（最多 50 个 key，每个最多 100 字符） 的 JSON 经 base64url 编码，没有签名。

Runtime Origin 由 `http://${HOST}:${PORT}` 拼接。HOST=0.0.0.0 时生成的 Origin 也会是该形式，不自动变成外部域名；部署时必须使 Web 的 ALLOWED_MCP_ORIGINS 与实际发出的头匹配。

这些头的信任依赖私网隔离，Origin 不是来源身份认证。当前决策见 [Web ADR 0005](../bioaz-agent-web/docs/adr/0005-private-network-service-trust.md)。

### 8.2 用户和健康接口

| 方法 / 路径                   | 请求或响应                 | 说明                             |
| ----------------------------- | -------------------------- | -------------------------------- |
| `GET /healthz`                | `{ status: "ok" }`         | 不经过 /v1 身份链                |
| `GET /readyz`                 | `{ status: "ready" }`      | 数据库与后台调度健康                 |
| `GET /v1/agents`              | `{ items: [...] }`         | 全局启用且未删除 Agent           |
| `POST /v1/threads`            | `{ agentId }` → 201 Thread | 固定 Agent 身份             |
| `GET /v1/threads`             | `{ items: [...] }`         | 当前用户会话，按 updated_at 倒序 |
| `GET /v1/threads/:id`         | Thread + messages          | 完整消息；助手消息含历史 toolCalls |
| `DELETE /v1/threads/:id`      | `{ id }`                   | 当前用户永久删除                 |
| `POST /v1/threads/:id/runs`   | 严格 Run body → 202 JSON        | 处理一次输入                     |
| `GET /v1/runs/:id` | 状态、text、cursor、toolCalls、subtasks | 当前用户的一致快照 |
| `GET /v1/runs/:id/events?after=N` | 带 seq 的 SSE | 重放 N 之后的事件并继续订阅 |
| `POST /v1/runs/:id/cancel`    | `{ id, status }`           | 发取消信号或返回已有终态         |
| `GET /v1/capabilities/models` | `{ items: string[] }`      | 配置中的精确模型 allowlist       |

当前没有会话分页参数、全局 Run 列表 API、原始审计查询 API、Thread 改名/换绑 API。列表数据量增长时，应先扩展合同再修改 UI，不能假设服务器已有分页行为。

### 8.3 管理接口

| 路径 | 方法 | 用途 |
| --- | --- | --- |
| `/v1/admin/agents` | GET / POST | 当前定义列表或创建 |
| `/v1/admin/agents/:id` | PUT / DELETE | 完整更新当前字段及关系，或软删除 |
| `/v1/admin/skills` | GET / POST | 当前 Skill 列表或创建 |
| `/v1/admin/skills/:id` | PUT / DELETE | 更新当前内容，或软删除并保留绑定 |

Agent body：name、description?、systemPrompt、modelId、enabled?、skillIds?、toolKeys?。Skill body：name、description?、content、enabled?。PUT 是完整更新；省略关系数组会使用空数组默认值，不应当作 PATCH。

管理 DTO 不含 latestVersion/latestPublishedVersionId，Thread DTO 不含 agentVersionId。发布接口和 Tool Catalog 接口均已删除。

### 8.4 SSE 事件、快照和错误

```text
id: 2
event: run.started
data: {"type":"run.started","runId":"...","seq":2}

```

定义与查询位于 [events.ts](./src/modules/runs/events.ts)。所有事件含 seq；run.queued 表示已接收，run.started 表示已开始执行，message.delta 为合并文本，run.completed 带最终 text，run.failed 带白名单 error，run.cancelled 表示用户取消。工具和 subtask 生命周期字段继续沿用现有安全展示协议，原始参数、结果与内部异常不进入事件。

`GET /v1/runs/:id` 在 REPEATABLE READ 用户事务中读取 `{ id, threadId, status, text, cursor, error?, toolCalls, subtasks }`。会话详情的 runs 同样携带 text、cursor、error 和安全工具／子任务数据。会话列表含可空 activeRun `{ id, status }`。

`GET /v1/runs/:id/events?after=N` 每批最多读取 200 个已提交事件，追平后每 250ms 检查后续事件，每 15 秒发送 heartbeat。终态日志发完后关闭连接；写入遇背压即断开该订阅，客户端重取快照恢复。浏览器使用显式 after 查询参数，不依赖 Last-Event-ID 请求头。每批读取都重新通过 RLS 校验归属；非法游标返回 400，越权或不存在返回 404。

提交接口的请求校验、容量和幂等冲突使用 HTTP JSON 错误。202 仅确认接收，执行结果必须读取快照或终态事件。未知执行错误对外统一为 RUN_FAILED。事务事件日志和草稿随会话保留，删除会话级联清理；活动会话必须先取消任务才能删除。

## 9. 失败、取消与恢复边界

### 9.1 状态转换

```mermaid
stateDiagram-v2
  [*] --> queued: 接收并保存
  queued --> running: 获得运行名额且配置仍可用
  queued --> cancelled: 用户取消
  queued --> failed: 排队超时或配置失效或服务中断
  running --> completed: 最终回答与终态提交
  running --> cancelled: 用户取消
  running --> failed: 执行失败或超时或服务中断
```

浏览器断线只关闭订阅，不改变 Run 状态。用户取消运行任务后先返回 cancelling，收尾提交才是终态；取消排队任务会移出队列，之后绝不启动。

### 9.2 页面恢复与进程中断

任务、草稿、安全审计和事件可持久化，但执行配置快照、调度队列、模型状态及 AbortController 仍在单进程内存中。重新登录恢复的是对原任务的观察；进程重启后，旧的排队和运行任务全部标记中断，不恢复队列、不重新调用工具，不接续 LangGraph checkpoint。

数据库会话锁防止正常误启动第二实例；锁连接错误或探测失败时当前进程停止调度并退出。这不是支持网络分区接管的多实例系统，部署必须保持单执行实例，不能依靠锁实现高可用切换。

正在运行的任务不因普通 Agent 编辑或停用而自动取消；排队任务出队时复查 Agent 启停。退出登录不取消已接收工作。用户禁用和工具的业务授权仍遵循既有身份及 MCP 边界，本改造不新增实时用户禁用广播机制。

## 10. 配置、本地启动与构建

### 10.1 配置来源和作用

[src/config/index.ts](./src/config/index.ts) 首次读取时解析 process.env 并缓存。服务入口和迁移/假模型联调相关脚本按各自代码加载配置；`server.ts`、migrate、smoke:mcp 使用 dotenv/config 读取工作目录的 `.env`，已有进程环境优先。修改配置后需重启服务。

| 变量                        | 默认 / 要求                   | 作用                                  |
| --------------------------- | ----------------------------- | ------------------------------------- |
| `HOST`, `PORT`              | 127.0.0.1 / 4000              | HTTP 监听，也参与发给 Web 的 Origin   |
| `DATABASE_URL`              | 必填                          | runtime_db 的 owner 连接              |
| `WEB_BASE_URL`              | http://127.0.0.1:3001         | 可信 Web Origin         |
| `MCP_URL`                   | http://127.0.0.1:3001/api/mcp | 单一 Web MCP 服务地址                 |
| `OPENAI_BASE_URL`           | 必填 URL                      | OpenAI 兼容模型端点                   |
| `OPENAI_API_KEY`            | 必填非空                      | 模型凭证，只在 Runtime 服务端使用     |
| `ALLOWED_MODELS`            | 必填，逗号分隔                | 管理表单可选及新 Run 允许的 model ID |
| `RUN_TIMEOUT_MS`            | 120000                        | 普通 Run 执行时限，不含根任务排队                     |
| `SUBAGENT_MAX_CONCURRENCY` | 3（范围 1–20） | 每 Run 子任务并发上限 |
| `SUBAGENT_RUN_TIMEOUT_MS` | 600000 | 有子 Agent 的根 Run 执行时限，不含根任务排队 |
| `TOOL_TIMEOUT_MS`           | 15000                         | MCP 调用超时                          |
| `MAX_AGENT_STEPS`           | 8，范围 1–64                  | 转换为 recursionLimit                 |
| `RUNTIME_DATABASE_TEST_URL` | 可选，仅测试文件读取          | 启用真实 PostgreSQL RLS 集成测试      |
| `FAKE_OPENAI_PORT`          | 4010，仅假模型脚本读取        | 本地假模型端口                        |

配置要求 ALLOWED_MODELS 原字符串非空，但拆分后不会额外检查数组非空；不要配置成只有逗号或空格。项目并未验证模型供应商确实支持 allowlist 中每个 ID，需通过实际请求确认。

后台新增环境变量（修改后重启生效）：

| 变量 | 默认值 | 用途 |
| --- | ---: | --- |
| RUN_MAX_CONCURRENCY | 10 | 全局运行中的根 Run |
| USER_RUN_MAX_CONCURRENCY | 2 | 每用户运行中的根 Run |
| RUN_MAX_QUEUED | 20 | 全局排队容量 |
| USER_RUN_MAX_QUEUED | 2 | 每用户排队容量 |
| MODEL_MAX_CONCURRENCY | 10 | 进程内模型 HTTP 请求并发 |
| RUN_QUEUE_TIMEOUT_MS | 1800000 | 根任务最长排队毫秒数，独立于执行时限 |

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

[scripts/fake-openai-server.ts](./scripts/fake-openai-server.ts) 固定先调用 get_current_time，再返回固定文本，不是通用模型模拟器。测试 Agent 应绑定时间工具；`CANCEL_ME` 会延迟响应用于取消测试，`BACKGROUND_STREAM_PROBE` 返回持续分段文本用于断线恢复验收。这条路径验证集成逻辑，不验证真实模型质量或供应商兼容性。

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

配置字段沿 Web 管理表单/DTO → Runtime 输入 Schema → 当前定义列与追加迁移 → loadAgentConfiguration → executeDeepAgent 修改，并验证同一个 Thread 的下一次 Run。

新增 Tool 在 Web Registry 编写输入 Schema 和执行实现，登记到 tool_definitions，再把 key 保存到 Agent；Runtime 不新增工具实现或目录同步逻辑。Schema 变更需确认数据库与当前实现 Hash 一致，调用参数按当前实现校验。

新增用户内容表/API 必须带 user_id、RLS、本地外键和 withUser。SSE 改动同步 `DeepAgentExecutionEvent`、`RunEvent`、Web 解析与测试。私网信任、请求范围、错误传播及文档应在两仓库保持一致。

## 12. 验证与运行维护

后台执行验收（2026-09-14）：Runtime 64 项通过、1 项历史迁移测试跳过；两端类型/Lint/构建、平台 smoke、7项浏览器场景及4项进程故障注入通过。环境、复跑入口和容量边界见 [后台 Run 验收记录](../bioaz-agent-web/docs/background-run-validation.md)。


本机切换记录（2026-09-09）：Runtime 0007 与 Web 0003 已通过标准迁移器应用。Runtime 业务表全部清空；Web 2 条 Tool 与 1 个账号逐字段保持原值。迁移前两库备份已在隔离数据库完整恢复，全部表行数匹配。当前本地 Web 登录页及 Runtime readyz 为 200，保留工具通过真实 MCP smoke。

历史验收（2026-09-09）：Runtime 29 项、Web 35 项测试全部通过且无跳过（包含真实 PostgreSQL 集成测试）；两端 typecheck、lint、Runtime build、Web webpack build 通过；完整 platform smoke 与 2 项 Chrome E2E 通过。完整模型流程使用本地假模型，未验证原配置的外部模型供应商或生产部署。

测试必须区分替身单元测试与真实数据库/平台测试。实时改造和子 Agent 功能的分次验证记录见 [Web 验证章节](../bioaz-agent-web/CODEBASE.md#111-验证层次)。

| 检查 | 保证与条件 |
| --- | --- |
| typecheck / lint / build | 类型、风格和 TypeScript 构建 |
| runs/service.test.ts | 工具事件、恢复与审计；执行器及数据库替身 |
| execution/deep-agent-runner.test.ts | MCP 错误归一、绑定失败强制终止；SDK 替身 |
| execution/subagent-sdk.test.ts | 真实 Deep Agents 图与可控模型：并行上限、排队、上下文隔离、事件归属、取消与失败分级 |
| subagents.integration.test.ts | 真实 PostgreSQL：可复用关联、直接对话限制、配置快照、失败历史、RLS、用户取消 |
| admin-deletion.integration.test.ts | 保存即用、同 Thread 配置刷新、失效 Skill、失败 Run 持久化、事务回滚 |
| rls.integration.test.ts | 跨用户隔离、越权写、Thread Agent 不可改绑、永久删除 |
| live-migration.integration.test.ts | 完整旧结构升级、授权数据清空和新约束；专用 runtime_migration_test 库 |
| smoke:mcp | 真实 SDK 的 key scope、执行、空范围和绑定错误传播 |
| Web smoke:platform / test:e2e | 真实登录、BFF、会话、MCP、假模型与浏览器 |

普通集成测试需要 RUNTIME_DATABASE_TEST_URL；迁移测试需要 RUNTIME_MIGRATION_TEST_URL，且数据库名必须是 runtime_migration_test。未配置时跳过，不得报告为通过。迁移测试会重建专用库 public schema，禁止使用业务库。

常见错误：AGENT_DIRECT_CHAT_DISABLED 检查直接对话开关；AGENT_SUBAGENT_BINDING_INVALID 检查关联对象状态；AGENT_DISABLED 检查当前定义状态；AGENT_SKILL_BINDING_INVALID 检查本地 Skill 绑定；AGENT_TOOL_BINDING_INVALID 检查 Web 登记与 Registry；MODEL_NOT_ALLOWED 检查当前模型白名单；RUN_ALREADY_EXISTS 检查幂等键和活动 Run；Migration drift 检查已执行迁移是否被修改。

当前具备单实例后台排队、Run 快照查询、事件重放与启动中断收尾；不支持跨进程接管、重启续跑、完整历史配置还原或原始审计管理页面。readyz 不替代模型和工具 smoke。

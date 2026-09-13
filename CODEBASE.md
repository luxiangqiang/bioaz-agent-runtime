# BioAZ Agent Runtime 技术架构与协作开发指南

> 面向 Runtime、工具集成和平台联调开发者。依据 2026-09-09 当前工作区源码、SQL 迁移、已安装 SDK 和测试编写；不是线上部署验收报告。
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

当前是一个 Express 进程内的模块化服务，尚未拆成队列、Worker、调度器或工作流服务。`modules/runs/service.ts` 控制生命周期，Deep Agents 负责模型和工具循环；是否允许使用某个 Agent、用户能读哪些会话、结果何时落库由平台代码与 SQL 决定。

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
| [src/app.ts](./src/app.ts)                                                                 | `createApp`, `sendEvent`                                        | 路由装配、请求解析、权限链、SSE 输出        |
| [src/config/index.ts](./src/config/index.ts)                                               | `config`                                                        | 环境变量校验和进程内配置缓存                |
| [src/database/index.ts](./src/database/index.ts)                                           | `query`, `transaction`, `withUser`                              | 连接池、事务和 RLS 上下文                   |
| [src/http/internal-network.ts](./src/http/internal-network.ts)                             | `internalIdentityMiddleware`, `adminOnly`, `internalMcpHeaders` | 接收 Web 身份，生成 MCP 请求头      |
| [src/modules/agents/service.ts](./src/modules/agents/service.ts)                           | `createAgent`, `updateAgent`, `loadAgentConfiguration`       | 当前配置、事务绑定、运行快照与状态校验        |
| [src/modules/skills/service.ts](./src/modules/skills/service.ts)                           | `createSkill`, `updateSkill`, `deleteSkill`                                                  | 文本 Skill 当前内容与软删除                 |
| [src/modules/threads/service.ts](./src/modules/threads/service.ts)                         | `createThread`, `getThread`, `loadThreadForRun`, `deleteThread` | 按用户读取与写入会话                        |
| [src/modules/runs/service.ts](./src/modules/runs/service.ts)                               | `runThread`, `cancelRun`, `RunEvent`                            | 并发控制、持久化、审计、取消、事件          |
| [src/modules/execution/deep-agent-runner.ts](./src/modules/execution/deep-agent-runner.ts) | `executeDeepAgent`, `DeepAgentExecutionEvent`                  | 装配模型与 MCP，将单一 stream 投影为平台事件 |
| [src/modules/execution/tool-display.ts](./src/modules/execution/tool-display.ts)           | `extractToolDisplay`                                          | 校验 MCP 提供的安全工具展示结果             |
| [src/modules/subtasks/delegation.ts](./src/modules/subtasks/delegation.ts) | `SubtaskQueue`, `delegationMiddleware` | 单层委派、可取消队列与独立执行适配 |
| [src/modules/subtasks/repository.ts](./src/modules/subtasks/repository.ts) | `recordSubtask`, `loadRunHistory` | 子任务生命周期和安全历史查询 |
| [src/shared/contracts.ts](./src/shared/contracts.ts)                                       | `runRequestSchema`                                              | Run body 的严格合同                         |
| [src/shared/errors.ts](./src/shared/errors.ts)                                             | `AppError`, `errorMiddleware`                                   | JSON 错误映射                               |

目录约定如下：`app.ts` 和 `server.ts` 只做组合与启动；业务能力进入 `modules/<业务>/`；配置、数据库和 HTTP 信任边界分别进入 `config/`、`database/`、`http/`；无业务归属的合同和错误进入 `shared/`。新增业务时优先建立独立模块目录，不把新 service 平铺回 `src/`。

模块之间没有独立 RPC。路由直接调用模块 service，service 使用参数化 SQL；数据库实体没有 ORM model 层。修改一个行为时，优先沿入口函数追踪到对应模块的 SQL 和执行事件，而不是增加无依据的抽象层。

### 2.3 启动顺序

1. `server.ts` 加载 `dotenv/config`。
2. `config()` 用 Zod 校验配置，创建最大 15 个连接的 PostgreSQL Pool。
3. `createApp()` 装配 Helmet、1 MB JSON body 限制、健康路由、身份中间件和业务路由。
4. 监听 `HOST:PORT`，默认 `127.0.0.1:4000`。
5. SIGINT/SIGTERM 调用 `server.close()` 和 `runtimePool.end()`。

`/healthz` 返回进程存活，`/readyz` 只执行 `SELECT 1`。它们不检查迁移版本、工具目录、模型连通性，也不证明整个对话链路可用。启动不自动迁移或 seed。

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

### 5.1 执行前：确定配置与占用会话

入口是 `POST /v1/threads/:id/runs` → [runThread()](./src/modules/runs/service.ts)。

1. 校验只包含 message 与 client_message_id 的请求，按当前用户 RLS 读取 Thread。
2. 在 `withUser` 事务中插入 running Run，取得单会话运行权。
3. 使用同一 client 的一条 SQL 读取主 Agent、直接子 Agent、各自 Skill 和关系，固定为本次 Run 配置；不递归读取子 Agent 下级关系。
4. 配置业务校验失败时暂存 AppError，仍提交 Run、用户 Message、标题更新；基础设施或 SQL 错误则回滚。
5. 注册取消与超时，发送 run.started；配置错误进入统一 failed 收尾，不调用模型。成功则加载历史并执行。

绑定失败的 Run 和用户消息可持久化追踪，重复 client_message_id 仍拒绝。普通用户不可见的 Thread、请求格式错误或并发占用失败发生在 Run 建立前，不产生新的执行记录。

### 5.2 并发和幂等靠什么保证

SQL 中有两层唯一性：

| 约束                                               | 保证                                   | 对调用者的实际表现   |
| -------------------------------------------------- | -------------------------------------- | -------------------- |
| `UNIQUE(user_id, thread_id, client_message_id)`    | 同一用户、会话、输入键只能保存一个 Run | 重复提交被拒绝       |
| `one_active_run_per_thread`，仅覆盖 queued/running | 同一会话最多一个活动 Run               | 第二个并发请求被拒绝 |

`runThread()` 把插入事务中的 `23505` 映射为 `RUN_ALREADY_EXISTS`，因此当前错误码不区分“重复幂等键”和“另一个 Run 正在运行”。它不返回已有 Run 结果，也不自动重放已有 SSE。

根 Run 的数据库列支持 queued，但当前仍直接创建 running。子任务另有 Run 内 FIFO 等待队列，不是持久任务调度器。

### 5.3 执行中：历史、工具和事件

用户消息保存后再次读取最近消息，确保本次输入包含在模型上下文中。`loadThreadForRun()` 取最近 50 条 Message，按时间和 ID 倒序取出后再反转为正序。会话页面 `getThread()` 读取的是完整历史，两者用途不同。

`executeDeepAgent()` 每个执行实例得到独立配置、User/Run ID、消息和 AbortSignal，各调用一次 DeepAgent `stream()`。它同时订阅 `updates`、`messages`、`tools`、`values` 四种模式，再归一为 `DeepAgentExecutionEvent`；不再执行 `invoke()`，也不再注入自定义 callback observer：

- `updates` 中完整的模型 ToolCall → `tool.requested`，表示模型已经决定调用哪个工具并携带完整参数；Runtime 此时创建 requested 审计。
- `tools` 的 start/end/error → `tool.started` / `tool.completed` / `tool.failed`，依次推进审计。原始参数、结果、错误只写审计，不进入 SSE。
- `messages` 中 AI 文本片段 → `message.delta`，不会逐 token 写数据库；不投影模型内部 reasoning。
- 最后一个 `values` 快照 → `execution.completed`，其最后一条有效 AI 文本是唯一持久化的最终回答。

SDK 正常提供模型 tool call ID 时，四种 stream 事件按该 ID 关联；缺失时执行器用工具名队列和 Run 内 fallback ID 兜底。`runThread()` 再为这个 Run 内 ID 分配平台审计 UUID。SSE 中 `toolCallId` 始终是平台审计 ID，不是 SDK callback ID 或模型 ID；排查时应沿 `tool_call_audits.run_id` 关联 Run。

完成事件可额外携带 `displayName` 与 `result`。它们不是从原始结果自动截取，而是 Web 工具实现通过 MCP `_meta.bioaz` 生成的白名单展示数据，Runtime 经过长度和结构校验后才持久化到 `display_name`、`display_result` 并投影到 SSE。没有有效展示数据时仍完成调用，但页面只显示名称和状态。

### 5.4 收尾：数据库先完成，再通知前端

执行成功后，在同一用户事务内插入最终 assistant Message、将 Run 改为 completed、更新 Thread 时间，然后发出 `run.completed`。后续 `getThread()` 读取完整历史时，会按 Message 与 Tool Audit 共同的 `run_id` 返回安全投影 `toolCalls: [{ id, name, displayName, status, result }]`；历史 requested/running 审计映射为 interrupted，表示进程中断后终态未知。

失败或被中止时，先停止后续执行，更新 Run 的终态和错误码；排队/运行中的子任务与未结束的工具审计改为 cancelled，已完成结果保留。用户已提交的 Message 保留，部分 assistant token 不持久化。随后发出 `run.failed` 或 `run.cancelled`，finally 清理定时器、断线监听和 activeRuns。

模型调用期间没有一直占用一个数据库事务；开始、每个工具审计和最终收尾分别使用短事务。这样不会为了等待模型而长期持有同一事务，但也意味着执行及其多个审计写入不是全局原子操作。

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

并发默认 `SUBAGENT_MAX_CONCURRENCY=3`；有子 Agent 的根 Run 使用 `SUBAGENT_RUN_TIMEOUT_MS=600000`，包括排队、执行及汇总。普通 Run 继续使用 RUN_TIMEOUT_MS，每个执行实例保留 MAX_AGENT_STEPS。用户取消、断线或超时向全部子任务传播；排队者不再启动，迟到结果不能改写终态。已发出的外部业务副作用不会自动撤销。

普通子任务失败返回 `SUBTASK_EXECUTION_FAILED` 给主 Agent，自行判断补派或说明信息不足，平台不自动重试业务操作。配置/工具授权错误和子任务事件持久化错误中止整个 Run。配置启动时失效分别报 `AGENT_DIRECT_CHAT_DISABLED`、`AGENT_SUBAGENT_BINDING_INVALID`；业务 Tool 继续在 MCP 执行边界复查。

主子事件由 runThread 的串行出口按“先落库、后 SSE”处理。工具 ID 加子任务实例前缀，审计额外保存 subtask_id。子任务普通文本不投影主回答，task 自身不重复显示成普通工具。子任务完成表示执行结束，不证明业务结论正确。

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

`messages` stream 会发送调用期间的 AI 文本片段，最终保存的却是最后一个 `values` 状态里的最后一条有效 AI 文本。多次模型输出或 SDK 内部流程可能使浏览器看到的流片段与最终入库文本不完全相同，不能把所有 delta 拼接当成权威历史。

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
| `GET /readyz`                 | `{ status: "ready" }`      | 只探测数据库连接                 |
| `GET /v1/agents`              | `{ items: [...] }`         | 全局启用且未删除 Agent           |
| `POST /v1/threads`            | `{ agentId }` → 201 Thread | 固定 Agent 身份             |
| `GET /v1/threads`             | `{ items: [...] }`         | 当前用户会话，按 updated_at 倒序 |
| `GET /v1/threads/:id`         | Thread + messages          | 完整消息；助手消息含历史 toolCalls |
| `DELETE /v1/threads/:id`      | `{ id }`                   | 当前用户永久删除                 |
| `POST /v1/threads/:id/runs`   | 严格 Run body → SSE        | 处理一次输入                     |
| `POST /v1/runs/:id/cancel`    | `{ id, status }`           | 发取消信号或返回已有终态         |
| `GET /v1/capabilities/models` | `{ items: string[] }`      | 配置中的精确模型 allowlist       |

当前没有分页参数、Run 查询/列表 API、审计查询 API、Thread 改名/换绑 API。列表数据量增长时，应先扩展合同再修改 UI，不能假设服务器已有分页行为。

### 8.3 管理接口

| 路径 | 方法 | 用途 |
| --- | --- | --- |
| `/v1/admin/agents` | GET / POST | 当前定义列表或创建 |
| `/v1/admin/agents/:id` | PUT / DELETE | 完整更新当前字段及关系，或软删除 |
| `/v1/admin/skills` | GET / POST | 当前 Skill 列表或创建 |
| `/v1/admin/skills/:id` | PUT / DELETE | 更新当前内容，或软删除并保留绑定 |

Agent body：name、description?、systemPrompt、modelId、enabled?、skillIds?、toolKeys?。Skill body：name、description?、content、enabled?。PUT 是完整更新；省略关系数组会使用空数组默认值，不应当作 PATCH。

管理 DTO 不含 latestVersion/latestPublishedVersionId，Thread DTO 不含 agentVersionId。发布接口和 Tool Catalog 接口均已删除。

### 8.4 SSE 事件与错误

```text
event: run.started
data: {"type":"run.started","runId":"..."}

```

每条事件由 `event:`、JSON `data:` 和空行组成。定义位于 [RunEvent](./src/modules/runs/service.ts)，编码位于 [sendEvent](./src/app.ts)。

| type                                              | 字段             | 意义                                                     |
| ------------------------------------------------- | ---------------- | -------------------------------------------------------- |
| `run.started`                                     | runId            | 已创建运行记录                                           |
| `message.delta`                                   | delta            | 文本片段                                                 |
| `tool.requested`                                  | toolCallId, tool | 模型已选择工具并建立 requested 审计，不传递参数          |
| `tool.started`                                    | toolCallId, tool | 工具实际开始执行                                         |
| `tool.completed`                                  | toolCallId, tool, displayName?, result? | 工具完成；可带经过校验的安全展示摘要，不传原始结果 |
| `tool.failed`                                     | toolCallId, tool | 工具失败；内部异常只保留在审计                           |
| `run.completed`                                   | runId            | 成功终态已持久化                                         |
| `run.failed`                                      | runId, error     | 执行失败；创建前错误可能没有 runId                       |
| `run.cancelled`                                   | runId            | 取消终态                                                 |

body 校验发生在开启 SSE 之前，失败可得到 HTTP 400 JSON；后续执行检查在 `flushHeaders()` 后，错误通过 HTTP 200 中的 run.failed 表达。JSON 错误中间件将 AppError 映射到指定状态、ZodError 映射 400、唯一冲突映射 409，其余异常记录日志后返回 500。

Web 按 `toolCallId` 将 requested、running 和终态显示在对应助手消息里，同名并发调用分别更新。Run 取消或失败会将页面仍处于 requested/running 的调用标为已取消；断线或缺失工具结束事件时显示状态未知。已收到的完成和失败状态不会被 Run 终态覆盖。刷新或切换会话后，`GET /v1/threads/:id` 按共同 `run_id` 返回历史 `toolCalls`；包含 id、name、displayName、status 和可选的安全 result，不暴露 arguments、原始 result 或 error_code。

新增 SSE：`subtask.queued/started/completed/failed/cancelled`，载荷为 `subtask: { id, agentId, agentName, task, status, result?, error? }`。工具生命周期事件增加可选 subtaskId。普通失败只给出稳定错误码，不透传内部异常。

会话详情新增 `runs: [{ id, status, error?, createdAt, subtasks }]`；subtasks 包含各自安全 toolCalls。既有 messages.toolCalls 仅返回根执行器的工具。Web 用 Run 归属补齐没有最终助手消息的失败/取消过程；不会将合成展示项写回消息表。

没有事件序号、Last-Event-ID、重放日志或 SSE heartbeat；浏览器和代理不能把这个协议当作支持自动续传的事件订阅服务。实时工具状态仍不支持 SSE 续传，但连接结束后可重新读取 Thread，用已经持久化的最终消息和工具审计恢复历史展示。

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

| 触发                   | 实现与结果                                                                |
| ---------------------- | ------------------------------------------------------------------------- |
| 用户点击停止           | `cancelRun` 找到本进程同用户 controller，abort reason=RUN_CANCELLED       |
| SSE 连接关闭           | `res.close` → connectionSignal → controller，reason=CLIENT_DISCONNECTED   |
| 总运行超时             | RUN_TIMEOUT_MS 定时器 abort，最终状态是 cancelled，error_code=RUN_TIMEOUT |
| 工具请求超时           | MCP defaultToolTimeout；SDK 错误路径决定工具及最终 Run 结果               |
| 模型/工具执行异常      | 无 abort 时 Run failed；错误 message 截断为 200 字符                      |
| 当前进程找不到活动 Run | 若 DB 已终态直接返回，否则 `RUN_NOT_ACTIVE_IN_THIS_PROCESS`               |

Agent 停用只在新 Run 启动前检查，不会主动中断已运行的模型。Tool 停用在 MCP 发现与调用时复查；已执行出去的副作用没有自动撤销保证。Skill 停用或删除影响下一次 Run，已开始的运行保留内存内容。模型白名单在每次 Run 装配前检查。

### 9.2 当前恢复能力

`activeRuns` 是本进程 Map，不在数据库中保存 AbortController，不支持跨实例广播取消。数据库唯一索引能防止多实例同时占用一个会话，但不能把取消请求路由到正确进程。

当前没有重启时扫描并修复遗留 running Run、任务重试、Worker 接管或 checkpoint 恢复。进程异常退出可能留下 running 记录，进而因唯一索引阻止会话继续运行。关闭钩子也没有显式遍历 activeRuns 完成中止和数据库收尾。

因此 [重建 Run 的 ADR](./docs/adr/0001-rebuild-runs-from-messages.md) 中“失败后取消而非恢复”应理解为设计方向；不能据此声称进程崩溃后数据库状态会自动收敛到 cancelled。

常规错误处理也依赖数据库可写；若终态事务本身失败，数据库状态不保证完成收尾。生产恢复流程目前没有仓库脚本，应先确认故障进程、记录和影响范围，再单独设计维护操作。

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
| `RUN_TIMEOUT_MS`            | 120000                        | 总 Run 中止定时器                     |
| `SUBAGENT_MAX_CONCURRENCY` | 3（范围 1–20） | 每 Run 子任务并发上限 |
| `SUBAGENT_RUN_TIMEOUT_MS` | 600000 | 有子 Agent 的根 Run 总时限 |
| `TOOL_TIMEOUT_MS`           | 15000                         | MCP 调用超时                          |
| `MAX_AGENT_STEPS`           | 8，范围 1–64                  | 转换为 recursionLimit                 |
| `RUNTIME_DATABASE_TEST_URL` | 可选，仅测试文件读取          | 启用真实 PostgreSQL RLS 集成测试      |
| `FAKE_OPENAI_PORT`          | 4010，仅假模型脚本读取        | 本地假模型端口                        |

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

配置字段沿 Web 管理表单/DTO → Runtime 输入 Schema → 当前定义列与追加迁移 → loadAgentConfiguration → executeDeepAgent 修改，并验证同一个 Thread 的下一次 Run。

新增 Tool 在 Web Registry 编写输入 Schema 和执行实现，登记到 tool_definitions，再把 key 保存到 Agent；Runtime 不新增工具实现或目录同步逻辑。Schema 变更需确认数据库与当前实现 Hash 一致，调用参数按当前实现校验。

新增用户内容表/API 必须带 user_id、RLS、本地外键和 withUser。SSE 改动同步 `DeepAgentExecutionEvent`、`RunEvent`、Web 解析与测试。私网信任、请求范围、错误传播及文档应在两仓库保持一致。

## 12. 验证与运行维护


本机切换记录（2026-09-09）：Runtime 0007 与 Web 0003 已通过标准迁移器应用。Runtime 业务表全部清空；Web 2 条 Tool 与 1 个账号逐字段保持原值。迁移前两库备份已在隔离数据库完整恢复，全部表行数匹配。当前本地 Web 登录页及 Runtime readyz 为 200，保留工具通过真实 MCP smoke。

历史验收（2026-09-09）：Runtime 29 项、Web 35 项测试全部通过且无跳过（包含真实 PostgreSQL 集成测试）；两端 typecheck、lint、Runtime build、Web webpack build 通过；完整 platform smoke 与 2 项 Chrome E2E 通过。完整模型流程使用本地假模型，未验证原配置的外部模型供应商或生产部署。

测试必须区分替身单元测试与真实数据库/平台测试。实时改造和子 Agent 功能的分次验证记录见 [Web 验证章节](../bioaz-agent-web/CODEBASE.md#111-验证层次)。

| 检查 | 保证与条件 |
| --- | --- |
| typecheck / lint / build | 类型、风格和 TypeScript 构建 |
| runs/service.test.ts | 工具事件、恢复与审计；执行器及数据库替身 |
| execution/deep-agent-runner.test.ts | MCP 错误归一、绑定失败强制终止；SDK 替身 |
| execution/subagent-sdk.test.ts | 真实 Deep Agents 图与可控模型：并行上限、排队、上下文隔离、事件归属、取消与失败分级 |
| subagents.integration.test.ts | 真实 PostgreSQL：可复用关联、直接对话限制、配置快照、失败历史、RLS、断线取消 |
| admin-deletion.integration.test.ts | 保存即用、同 Thread 配置刷新、失效 Skill、失败 Run 持久化、事务回滚 |
| rls.integration.test.ts | 跨用户隔离、越权写、Thread Agent 不可改绑、永久删除 |
| live-migration.integration.test.ts | 完整旧结构升级、授权数据清空和新约束；专用 runtime_migration_test 库 |
| smoke:mcp | 真实 SDK 的 key scope、执行、空范围和绑定错误传播 |
| Web smoke:platform / test:e2e | 真实登录、BFF、会话、MCP、假模型与浏览器 |

普通集成测试需要 RUNTIME_DATABASE_TEST_URL；迁移测试需要 RUNTIME_MIGRATION_TEST_URL，且数据库名必须是 runtime_migration_test。未配置时跳过，不得报告为通过。迁移测试会重建专用库 public schema，禁止使用业务库。

常见错误：AGENT_DIRECT_CHAT_DISABLED 检查直接对话开关；AGENT_SUBAGENT_BINDING_INVALID 检查关联对象状态；AGENT_DISABLED 检查当前定义状态；AGENT_SKILL_BINDING_INVALID 检查本地 Skill 绑定；AGENT_TOOL_BINDING_INVALID 检查 Web 登记与 Registry；MODEL_NOT_ALLOWED 检查当前模型白名单；RUN_ALREADY_EXISTS 检查幂等键和活动 Run；Migration drift 检查已执行迁移是否被修改。

当前没有持久后台队列、多实例取消协调、进程崩溃自动收尾、独立的 Run/审计查询 API、SSE 重放或完整历史配置还原。会话详情只提供工具审计的安全展示子集，不是审计管理接口。readyz 只检查数据库连接，不能替代平台 smoke。

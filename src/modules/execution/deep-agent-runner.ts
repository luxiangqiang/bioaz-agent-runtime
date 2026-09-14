import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import { ChatOpenAI } from "@langchain/openai";
import { modelFetch } from "./model-limiter.js";
import { createDeepAgent } from "deepagents";
import {
  delegationMiddleware,
  type SubtaskEvent,
} from "../subtasks/delegation.js";
import { createMiddleware } from "langchain";
import { config } from "../../config/index.js";
import { internalMcpHeaders } from "../../http/internal-network.js";
import type { AgentRuntimeConfig } from "../agents/service.js";
import { extractToolDisplay, type ToolDisplay } from "./tool-display.js";

export type StoredMessage = {
  role: "user" | "assistant" | "tool";
  content: { text?: string };
};

export type DeepAgentExecutionEvent = (
  | { type: "message.delta"; delta: string }
  | { type: "tool.requested"; callId: string; name: string; input: unknown }
  | { type: "tool.started"; callId: string; name: string; input: unknown }
  | ({
      type: "tool.completed";
      callId: string;
      name: string;
      output: unknown;
    } & Partial<ToolDisplay>)
  | { type: "tool.failed"; callId: string; name: string; error: unknown }
  | { type: "execution.completed"; text: string }
  | SubtaskEvent
) & { subtaskId?: string };

type ToolStreamEvent =
  | {
      event: "on_tool_start";
      toolCallId?: string;
      name: string;
      input: unknown;
    }
  | { event: "on_tool_event"; toolCallId?: string; name: string; data: unknown }
  | { event: "on_tool_end"; toolCallId?: string; name: string; output: unknown }
  | {
      event: "on_tool_error";
      toolCallId?: string;
      name: string;
      error: unknown;
    };

/** 按绑定顺序拼接本次 Run 固定的 Skill 内容。 */
function skillPrompt(agent: AgentRuntimeConfig): string {
  if (!agent.skills.length) return agent.systemPrompt;
  const skills = agent.skills
    .map(
      (skill) =>
        `\n## Skill: ${skill.name}\n${skill.description}\n\n${skill.content}`,
    )
    .join("\n");
  return `${agent.systemPrompt}\n\n# Skills\n${skills}`;
}

/** 从模型的文本或多段内容中提取可展示回答。 */
function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (
        part &&
        typeof part === "object" &&
        "type" in part &&
        part.type === "text" &&
        "text" in part
      ) {
        return typeof part.text === "string" ? part.text : "";
      }
      return "";
    })
    .join("");
}

/** 从 updates 中递归查找已经完整生成的模型 ToolCall，避免使用参数增量作为业务事件。 */
function toolCallsFromUpdate(
  update: unknown,
): Array<{ id?: string; name: string; args: unknown }> {
  const calls: Array<{ id?: string; name: string; args: unknown }> = [];
  const queue: unknown[] = [update];
  const visited = new Set<unknown>();
  while (queue.length && visited.size < 100) {
    const value = queue.shift();
    if (!value || typeof value !== "object" || visited.has(value)) continue;
    visited.add(value);
    if (Array.isArray(value)) {
      queue.push(...value);
      continue;
    }
    const record = value as Record<string, unknown>;
    if (Array.isArray(record.tool_calls)) {
      for (const candidate of record.tool_calls) {
        if (!candidate || typeof candidate !== "object") continue;
        const call = candidate as Record<string, unknown>;
        if (typeof call.name === "string") {
          calls.push({
            id: typeof call.id === "string" ? call.id : undefined,
            name: call.name,
            args: call.args,
          });
        }
      }
    }
    for (const key of ["messages", "message", "output"]) {
      if (key in record) queue.push(record[key]);
    }
    // updates 的顶层通常以节点名为 key；只展开非消息对象这一层。
    if (!("messages" in record) && !("tool_calls" in record))
      queue.push(...Object.values(record));
  }
  return calls;
}

/** 从 values 状态中读取最后一条有文本的 AI 消息，作为唯一持久化的最终回答。 */
function finalTextFromState(state: unknown): string {
  if (!state || typeof state !== "object") return "";
  const messages = (state as { messages?: unknown[] }).messages;
  if (!Array.isArray(messages)) return "";
  const finalMessage = [...messages].reverse().find((message) => {
    if (!message || typeof message !== "object") return false;
    const candidate = message as {
      getType?: () => string;
      type?: string;
      content?: unknown;
    };
    const type =
      typeof candidate.getType === "function"
        ? candidate.getType()
        : candidate.type;
    return type === "ai" && Boolean(textFromContent(candidate.content));
  }) as { content?: unknown } | undefined;
  return textFromContent(finalMessage?.content);
}

/** SDK 会包装 HTTP/MCP 异常，只识别明确绑定错误标记；网络和业务异常保持原语义。 */
export function isToolBindingError(error: unknown): boolean {
  const visited = new Set<unknown>();
  while (error instanceof Error && !visited.has(error)) {
    visited.add(error);
    if (/\bAGENT_TOOL_BINDING_INVALID\b/.test(error.message)) return true;
    error = error.cause;
  }
  return false;
}

/** 区分需要中止整个 Run 的授权错误，普通业务或网络错误不在这里升级。 */
function authorizationFailure(error: unknown): string | undefined {
  if (isToolBindingError(error)) return "AGENT_TOOL_BINDING_INVALID";
  const visited = new Set<unknown>();
  while (error instanceof Error && !visited.has(error)) {
    visited.add(error);
    if (
      /INTERNAL_NETWORK_DENIED|INVALID_INTERNAL_CONTEXT|AGENT_TOOL_PERMISSION_DENIED|HTTP (401|403)\b/.test(
        error.message,
      )
    )
      return "AGENT_TOOL_PERMISSION_DENIED";
    error = error.cause;
  }
  return undefined;
}

/**
 * 主 Agent 执行入口，在内部调度子 Agent 并收集事件；子 Agent 运行时不再递归调度。
 * @param input
 */
export async function* executeDeepAgent(input: {
  agent: AgentRuntimeConfig; // 主 Agent 配置，包含直接子 Agent 的信息
  userId: string; // 用户 ID，用于内部网络鉴权
  runId: string; // 当前运行的唯一标识
  messages: StoredMessage[]; // 历史消息记录
  signal: AbortSignal; // 运行中断信号
  executionId?: string; // 当前执行的唯一标识，子 Agent 运行时传入父 Agent 的 executionId
  onSubtaskEvent?: (event: DeepAgentExecutionEvent) => Promise<void>; // 子任务事件处理器，主 Agent 运行时传入，子 Agent 运行时不再递归调度
}): AsyncGenerator<DeepAgentExecutionEvent> {
  const settings = config();
  const executionId = input.executionId ?? "root";
  const children = input.executionId ? [] : (input.agent.subagents ?? []);
  if (children.length && !input.onSubtaskEvent)
    throw new Error("DELEGATION_EVENT_SINK_REQUIRED");
  // 绑定失效不可由模型恢复为成功；专用信号阻止后续步骤，用户取消仍使用外部信号。
  const bindingAbort = new AbortController();
  const signal = AbortSignal.any([input.signal, bindingAbort.signal]);
  let bindingFailure: Error | undefined;
  // 链接 MCP 客户端
  const mcp = new MultiServerMCPClient({
    web_tools: {
      transport: "http",
      url: settings.MCP_URL,
      headers: internalMcpHeaders({
        userId: input.userId,
        runId: input.runId,
        agentId: input.agent.agentId,
        toolKeys: input.agent.toolKeys,
      }),
      automaticSSEFallback: false,
      defaultToolTimeout: settings.TOOL_TIMEOUT_MS,
    },
  });

  try {
    signal.throwIfAborted();
    // 获取当前 Agent 可用工具
    const tools = await mcp.getTools();
    // 模型执行前检查每个直接子 Agent 的业务工具
    for (const child of children) {
      const childMcp = new MultiServerMCPClient({
        web_tools: {
          transport: "http",
          url: settings.MCP_URL,
          headers: internalMcpHeaders({
            userId: input.userId,
            runId: input.runId,
            agentId: child.agentId,
            toolKeys: child.toolKeys,
          }),
          automaticSSEFallback: false,
          defaultToolTimeout: settings.TOOL_TIMEOUT_MS,
        },
      });
      try {
        // 检查子 Agent 的工具可用性
        signal.throwIfAborted();
        await childMcp.getTools();
      } finally {
        await childMcp.close().catch(() => undefined);
      }
    }
    signal.throwIfAborted();

    const model = new ChatOpenAI({
      apiKey: settings.OPENAI_API_KEY,
      model: input.agent.modelId,
      temperature: 0,
      streaming: true,
      configuration: { baseURL: settings.OPENAI_BASE_URL, fetch: modelFetch },
    });
    // 监控所有工具调用错误，权限/绑定错误直接中止 Run
    const bindingGuard = createMiddleware({
      name: "toolBindingGuard",
      // 工具调用前的钩子函数
      wrapToolCall: async (request, handler) => {
        try {
          return await handler(request); // 调用完才会真正的执行工具调用
        } catch (error) {
          const failure = authorizationFailure(error);
          if (failure) {
            bindingFailure = new Error(failure);
            bindingAbort.abort(bindingFailure);
          }
          throw error;
        }
      },
    });
    // 子任务 Agent 实例
    const emitChild = async (event: DeepAgentExecutionEvent) => {
      try {
        await input.onSubtaskEvent?.(event);
      } catch (error) {
        bindingFailure = new Error("SUBTASK_PERSISTENCE_FAILED", {
          cause: error,
        });
        bindingAbort.abort(bindingFailure);
        throw bindingFailure;
      }
    };
    // 增加 task 工具、追加委派提示、把 task 路由给指定子 Agent
    const delegation = delegationMiddleware({
      agents: children, // 直接子 Agent 配置，包含其工具和模型信息
      model, // 主 Agent 使用的模型实例
      limit: settings.SUBAGENT_MAX_CONCURRENCY, // 子 Agent 最大并发数
      signal, // 运行中断信号
      emit: emitChild,
      fatal: (error) => {
        const failure = authorizationFailure(error);
        if (!failure) return false;
        bindingFailure = new Error(failure);
        bindingAbort.abort(bindingFailure);
        return true;
      },
      // 子 Agent 执行器，主 Agent 内部调度子 Agent
      execute: async (child, task, subtaskId) => {
        let result = "";
        for await (const event of executeDeepAgent({
          agent: child,
          userId: input.userId,
          runId: input.runId,
          messages: [{ role: "user", content: { text: task } }],
          signal,
          executionId: subtaskId,
        })) {
          signal.throwIfAborted();
          if (event.type === "execution.completed") result = event.text;
          else if ("callId" in event)
            await emitChild({
              ...event,
              callId: `${subtaskId}:${event.callId}`,
              subtaskId,
            });
        }
        return result;
      },
    });
    // 创建主 Agent 实例，包含直接子 Agent 的委派中间件
    const agent = createDeepAgent({
      name: input.agent.name,
      model,
      tools,
      systemPrompt: skillPrompt(input.agent),
      checkpointer: false,
      middleware: [bindingGuard, delegation],
    });

    let streamedText = "";
    let finalState: unknown;
    let fallbackSequence = 0;
    const requested = new Set<string>();
    const pendingByName = new Map<string, string[]>();
    const activeByName = new Map<string, string[]>();
    const nextFallbackId = (name: string) =>
      `fallback:${name}:${++fallbackSequence}`;
    const enqueue = (
      map: Map<string, string[]>,
      name: string,
      callId: string,
    ) => {
      map.set(name, [...(map.get(name) ?? []), callId]);
    };
    const take = (map: Map<string, string[]>, name: string) => {
      const values = map.get(name) ?? [];
      const callId = values.shift();
      if (values.length) map.set(name, values);
      else map.delete(name);
      return callId;
    };
    const remove = (
      map: Map<string, string[]>,
      name: string,
      callId: string,
    ) => {
      const values = (map.get(name) ?? []).filter((value) => value !== callId);
      if (values.length) map.set(name, values);
      else map.delete(name);
    };

    const stream = await agent
      .withConfig({ metadata: { bioazExecutionId: executionId } })
      .stream(
        {
          messages: input.messages
            .filter((message) => message.role !== "tool")
            .map((message) => ({
              role: message.role,
              content: message.content.text ?? "",
            })),
        },
        {
          signal,
          recursionLimit: settings.MAX_AGENT_STEPS * 2 + 1,
          streamMode: ["updates", "messages", "tools", "values"],
        },
      );
    for await (const chunk of stream as AsyncIterable<[string, unknown]>) {
      if (bindingFailure) throw bindingFailure;
      signal.throwIfAborted();
      const [mode, payload] = chunk;
      if (mode === "messages") {
        const metadata = Array.isArray(payload)
          ? (payload[1] as { bioazExecutionId?: string })
          : undefined;
        if (
          metadata?.bioazExecutionId &&
          metadata.bioazExecutionId !== executionId
        )
          continue;
        const message = Array.isArray(payload) ? payload[0] : undefined;
        if (!message || typeof message !== "object") continue;
        const candidate = message as {
          getType?: () => string;
          type?: string;
          content?: unknown;
        };
        const type =
          typeof candidate.getType === "function"
            ? candidate.getType()
            : candidate.type;
        if (type !== "ai") continue;
        const delta = textFromContent(candidate.content);
        if (!delta) continue;
        streamedText += delta;
        yield { type: "message.delta", delta };
        continue;
      }
      if (mode === "updates") {
        for (const call of toolCallsFromUpdate(payload)) {
          if (call.name === "task") continue;
          const callId = call.id ?? nextFallbackId(call.name);
          if (requested.has(callId)) continue;
          requested.add(callId);
          enqueue(pendingByName, call.name, callId);
          yield {
            type: "tool.requested",
            callId,
            name: call.name,
            input: call.args,
          };
        }
        continue;
      }
      if (mode === "values") {
        finalState = payload;
        continue;
      }
      if (mode !== "tools" || !payload || typeof payload !== "object") continue;

      const event = payload as ToolStreamEvent;
      if (event.name === "task") continue;
      if (event.event === "on_tool_event") continue;
      if (event.event === "on_tool_start") {
        const callId =
          event.toolCallId ??
          take(pendingByName, event.name) ??
          nextFallbackId(event.name);
        remove(pendingByName, event.name, callId);
        if (!requested.has(callId)) {
          requested.add(callId);
          yield {
            type: "tool.requested",
            callId,
            name: event.name,
            input: event.input,
          };
        }
        enqueue(activeByName, event.name, callId);
        yield {
          type: "tool.started",
          callId,
          name: event.name,
          input: event.input,
        };
        continue;
      }
      const callId =
        event.toolCallId ??
        take(activeByName, event.name) ??
        nextFallbackId(event.name);
      remove(activeByName, event.name, callId);
      if (event.event === "on_tool_end") {
        const display = extractToolDisplay(event.output);
        yield {
          type: "tool.completed",
          callId,
          name: event.name,
          output: event.output,
          ...(display ?? {}),
        };
      } else {
        yield {
          type: "tool.failed",
          callId,
          name: event.name,
          error: event.error,
        };
      }
    }
    if (bindingFailure) throw bindingFailure;
    if (input.signal.aborted)
      throw input.signal.reason ?? new Error("RUN_CANCELLED");
    const finalText = finalTextFromState(finalState);
    if (!finalText) throw new Error("EMPTY_AGENT_RESPONSE");
    if (!streamedText) yield { type: "message.delta", delta: finalText };
    yield { type: "execution.completed", text: finalText };
  } catch (error) {
    if (bindingFailure) throw bindingFailure;
    const failure = authorizationFailure(error);
    if (failure) throw new Error(failure);
    throw error;
  } finally {
    await mcp.close().catch(() => undefined);
  }
}

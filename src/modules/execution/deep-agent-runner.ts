import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import { ChatOpenAI } from "@langchain/openai";
import { createDeepAgent } from "deepagents";
import { createMiddleware } from "langchain";
import { config } from "../../config/index.js";
import { internalMcpHeaders } from "../../http/internal-network.js";
import type { AgentRuntimeConfig } from "../agents/service.js";
import { extractToolDisplay, type ToolDisplay } from "./tool-display.js";

export type StoredMessage = { role: "user" | "assistant" | "tool"; content: { text?: string } };

export type DeepAgentExecutionEvent =
  | { type: "message.delta"; delta: string }
  | { type: "tool.requested"; callId: string; name: string; input: unknown }
  | { type: "tool.started"; callId: string; name: string; input: unknown }
  | ({ type: "tool.completed"; callId: string; name: string; output: unknown } & Partial<ToolDisplay>)
  | { type: "tool.failed"; callId: string; name: string; error: unknown }
  | { type: "execution.completed"; text: string };

type ToolStreamEvent =
  | { event: "on_tool_start"; toolCallId?: string; name: string; input: unknown }
  | { event: "on_tool_event"; toolCallId?: string; name: string; data: unknown }
  | { event: "on_tool_end"; toolCallId?: string; name: string; output: unknown }
  | { event: "on_tool_error"; toolCallId?: string; name: string; error: unknown };

/** 按绑定顺序拼接本次 Run 固定的 Skill 内容。 */
function skillPrompt(agent: AgentRuntimeConfig): string {
  if (!agent.skills.length) return agent.systemPrompt;
  const skills = agent.skills
    .map((skill) => `\n## Skill: ${skill.name}\n${skill.description}\n\n${skill.content}`)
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
      if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part) {
        return typeof part.text === "string" ? part.text : "";
      }
      return "";
    })
    .join("");
}

/** 从 updates 中递归查找已经完整生成的模型 ToolCall，避免使用参数增量作为业务事件。 */
function toolCallsFromUpdate(update: unknown): Array<{ id?: string; name: string; args: unknown }> {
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
    if (!("messages" in record) && !("tool_calls" in record)) queue.push(...Object.values(record));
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
    const candidate = message as { getType?: () => string; type?: string; content?: unknown };
    const type = typeof candidate.getType === "function" ? candidate.getType() : candidate.type;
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

/**
 * 每次 Run 新建模型与 MCP 连接，并把 LangGraph stream 投影成平台执行事件。
 * 绑定失效在工具执行边界中止，stream 只负责观察，不再维护第二套 callback 状态源。
 */
export async function* executeDeepAgent(input: {
  agent: AgentRuntimeConfig;
  userId: string;
  runId: string;
  messages: StoredMessage[];
  signal: AbortSignal;
}): AsyncGenerator<DeepAgentExecutionEvent> {
  const settings = config();
  // 绑定失效不可由模型恢复为成功；专用信号阻止后续步骤，用户取消仍使用外部信号。
  const bindingAbort = new AbortController();
  const signal = AbortSignal.any([input.signal, bindingAbort.signal]);
  let bindingFailure: Error | undefined;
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
    const tools = await mcp.getTools();
    const model = new ChatOpenAI({
      apiKey: settings.OPENAI_API_KEY,
      model: input.agent.modelId,
      temperature: 0,
      streaming: true,
      configuration: { baseURL: settings.OPENAI_BASE_URL },
    });
    const bindingGuard = createMiddleware({
      name: "toolBindingGuard",
      wrapToolCall: async (request, handler) => {
        try {
          return await handler(request);
        } catch (error) {
          if (isToolBindingError(error)) {
            bindingFailure = new Error("AGENT_TOOL_BINDING_INVALID");
            bindingAbort.abort(bindingFailure);
          }
          throw error;
        }
      },
    });
    const agent = createDeepAgent({
      name: input.agent.name,
      model,
      tools,
      systemPrompt: skillPrompt(input.agent),
      checkpointer: false,
      middleware: [bindingGuard],
    });

    let streamedText = "";
    let finalState: unknown;
    let fallbackSequence = 0;
    const requested = new Set<string>();
    const pendingByName = new Map<string, string[]>();
    const activeByName = new Map<string, string[]>();
    const nextFallbackId = (name: string) => `fallback:${name}:${++fallbackSequence}`;
    const enqueue = (map: Map<string, string[]>, name: string, callId: string) => {
      map.set(name, [...(map.get(name) ?? []), callId]);
    };
    const take = (map: Map<string, string[]>, name: string) => {
      const values = map.get(name) ?? [];
      const callId = values.shift();
      if (values.length) map.set(name, values);
      else map.delete(name);
      return callId;
    };
    const remove = (map: Map<string, string[]>, name: string, callId: string) => {
      const values = (map.get(name) ?? []).filter((value) => value !== callId);
      if (values.length) map.set(name, values);
      else map.delete(name);
    };

    const stream = await agent.stream(
      {
        messages: input.messages
          .filter((message) => message.role !== "tool")
          .map((message) => ({ role: message.role, content: message.content.text ?? "" })),
      },
      {
        signal,
        recursionLimit: settings.MAX_AGENT_STEPS * 2 + 1,
        streamMode: ["updates", "messages", "tools", "values"],
      },
    );
    for await (const chunk of stream as AsyncIterable<[string, unknown]>) {
      const [mode, payload] = chunk;
      if (mode === "messages") {
        const message = Array.isArray(payload) ? payload[0] : undefined;
        if (!message || typeof message !== "object") continue;
        const candidate = message as { getType?: () => string; type?: string; content?: unknown };
        const type = typeof candidate.getType === "function" ? candidate.getType() : candidate.type;
        if (type !== "ai") continue;
        const delta = textFromContent(candidate.content);
        if (!delta) continue;
        streamedText += delta;
        yield { type: "message.delta", delta };
        continue;
      }
      if (mode === "updates") {
        for (const call of toolCallsFromUpdate(payload)) {
          const callId = call.id ?? nextFallbackId(call.name);
          if (requested.has(callId)) continue;
          requested.add(callId);
          enqueue(pendingByName, call.name, callId);
          yield { type: "tool.requested", callId, name: call.name, input: call.args };
        }
        continue;
      }
      if (mode === "values") {
        finalState = payload;
        continue;
      }
      if (mode !== "tools" || !payload || typeof payload !== "object") continue;

      const event = payload as ToolStreamEvent;
      if (event.event === "on_tool_event") continue;
      if (event.event === "on_tool_start") {
        const callId = event.toolCallId ?? take(pendingByName, event.name) ?? nextFallbackId(event.name);
        remove(pendingByName, event.name, callId);
        if (!requested.has(callId)) {
          requested.add(callId);
          yield { type: "tool.requested", callId, name: event.name, input: event.input };
        }
        enqueue(activeByName, event.name, callId);
        yield { type: "tool.started", callId, name: event.name, input: event.input };
        continue;
      }
      const callId = event.toolCallId ?? take(activeByName, event.name) ?? nextFallbackId(event.name);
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
        yield { type: "tool.failed", callId, name: event.name, error: event.error };
      }
    }
    if (bindingFailure) throw bindingFailure;
    if (input.signal.aborted) throw input.signal.reason ?? new Error("RUN_CANCELLED");
    const finalText = finalTextFromState(finalState);
    if (!finalText) throw new Error("EMPTY_AGENT_RESPONSE");
    if (!streamedText) yield { type: "message.delta", delta: finalText };
    yield { type: "execution.completed", text: finalText };
  } catch (error) {
    if (bindingFailure || isToolBindingError(error)) throw new Error("AGENT_TOOL_BINDING_INVALID");
    throw error;
  } finally {
    await mcp.close().catch(() => undefined);
  }
}

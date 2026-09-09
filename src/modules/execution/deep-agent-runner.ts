import { MultiServerMCPClient } from "@langchain/mcp-adapters";
import { ChatOpenAI } from "@langchain/openai";
import { createDeepAgent } from "deepagents";
import { config } from "../../config/index.js";
import { internalMcpHeaders } from "../../http/internal-network.js";
import type { AgentRuntimeConfig } from "../agents/service.js";

export type StoredMessage = { role: "user" | "assistant" | "tool"; content: { text?: string } };

export type RunObserver = {
  onText(text: string): void | Promise<void>;
  onToolStart(callId: string, name: string, input: unknown): void | Promise<void>;
  onToolEnd(callId: string, output: unknown): void | Promise<void>;
  onToolError(callId: string, error: unknown): void | Promise<void>;
};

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

/** 每次 Run 新建模型与 MCP 连接，固定 Agent/Skill 配置，工具状态仍由 Web 逐次验证。 */
export async function executeDeepAgent(input: {
  agent: AgentRuntimeConfig;
  userId: string;
  runId: string;
  messages: StoredMessage[];
  signal: AbortSignal;
  observer: RunObserver;
}): Promise<string> {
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
    const agent = createDeepAgent({
      name: input.agent.name,
      model,
      tools,
      systemPrompt: skillPrompt(input.agent),
      checkpointer: false,
    });

    let streamedText = "";
    const callback = {
      handleLLMNewToken: async (token: string) => {
        if (!token) return;
        streamedText += token;
        await input.observer.onText(token);
      },
      handleToolStart: async (_tool: unknown, toolInput: unknown, runId: string, _parent?: string, _tags?: string[], _metadata?: unknown, name?: string) => {
        await input.observer.onToolStart(runId, name ?? "unknown", toolInput);
      },
      handleToolEnd: async (output: unknown, runId: string) => input.observer.onToolEnd(runId, output),
      handleToolError: async (error: unknown, runId: string) => {
        if (isToolBindingError(error)) {
          bindingFailure = new Error("AGENT_TOOL_BINDING_INVALID");
          bindingAbort.abort(bindingFailure);
        }
        await input.observer.onToolError(runId, error);
      },
    };
    const result = await agent.invoke(
      {
        messages: input.messages
          .filter((message) => message.role !== "tool")
          .map((message) => ({ role: message.role, content: message.content.text ?? "" })),
      },
      {
        signal,
        recursionLimit: settings.MAX_AGENT_STEPS * 2 + 1,
        callbacks: [callback],
      },
    );
    if (bindingFailure) throw bindingFailure;
    if (input.signal.aborted) throw input.signal.reason ?? new Error("RUN_CANCELLED");
    const finalMessage = [...(result.messages ?? [])].reverse().find((message) => {
      const type = typeof message.getType === "function" ? message.getType() : message.type;
      return type === "ai" && Boolean(textFromContent(message.content));
    });
    const finalText = textFromContent(finalMessage?.content);
    if (!finalText) throw new Error("EMPTY_AGENT_RESPONSE");
    if (!streamedText) await input.observer.onText(finalText);
    return finalText;
  } catch (error) {
    if (bindingFailure || isToolBindingError(error)) throw new Error("AGENT_TOOL_BINDING_INVALID");
    throw error;
  } finally {
    await mcp.close().catch(() => undefined);
  }
}

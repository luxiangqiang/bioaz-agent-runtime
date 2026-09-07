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

function skillPrompt(agent: AgentRuntimeConfig): string {
  if (!agent.skills.length) return agent.systemPrompt;
  const skills = agent.skills
    .map((skill) => `\n## Skill: ${skill.name}\n${skill.description}\n\n${skill.content}`)
    .join("\n");
  return `${agent.systemPrompt}\n\n# Published skills\n${skills}`;
}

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

export async function executeDeepAgent(input: {
  agent: AgentRuntimeConfig;
  userId: string;
  runId: string;
  messages: StoredMessage[];
  signal: AbortSignal;
  observer: RunObserver;
}): Promise<string> {
  const settings = config();
  const mcp = new MultiServerMCPClient({
    web_tools: {
      transport: "http",
      url: settings.MCP_URL,
      headers: internalMcpHeaders({
        userId: input.userId,
        runId: input.runId,
        agentVersionId: input.agent.agentVersionId,
        tools: input.agent.tools.map((tool) => ({ key: tool.key, schemaHash: tool.schemaHash })),
      }),
      automaticSSEFallback: false,
      defaultToolTimeout: settings.TOOL_TIMEOUT_MS,
    },
  });

  try {
    const tools = await mcp.getTools();
    const expected = new Set(input.agent.tools.map((tool) => tool.key));
    const discovered = new Set(tools.map((tool) => tool.name));
    if (expected.size !== discovered.size || [...expected].some((key) => !discovered.has(key))) {
      throw new Error("MCP_TOOL_SET_MISMATCH");
    }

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
      handleToolError: async (error: unknown, runId: string) => input.observer.onToolError(runId, error),
    };
    const result = await agent.invoke(
      {
        messages: input.messages
          .filter((message) => message.role !== "tool")
          .map((message) => ({ role: message.role, content: message.content.text ?? "" })),
      },
      {
        signal: input.signal,
        recursionLimit: settings.MAX_AGENT_STEPS * 2 + 1,
        callbacks: [callback],
      },
    );
    if (input.signal.aborted) throw input.signal.reason ?? new Error("RUN_CANCELLED");
    const finalMessage = [...(result.messages ?? [])].reverse().find((message) => {
      const type = typeof message.getType === "function" ? message.getType() : message.type;
      return type === "ai" && Boolean(textFromContent(message.content));
    });
    const finalText = textFromContent(finalMessage?.content);
    if (!finalText) throw new Error("EMPTY_AGENT_RESPONSE");
    if (!streamedText) await input.observer.onText(finalText);
    return finalText;
  } finally {
    await mcp.close().catch(() => undefined);
  }
}

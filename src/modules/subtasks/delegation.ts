import { randomUUID } from "node:crypto";
import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";
import { RunnableLambda } from "@langchain/core/runnables";
import { AIMessage, createMiddleware, type AgentMiddleware } from "langchain";
import { createSubAgentMiddleware, type CompiledSubAgent } from "deepagents";
import type { AgentRuntimeConfig } from "../agents/service.js";

export type Subtask = {
  id: string;
  agentId: string;
  agentName: string;
  task: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled";
  result?: string;
  error?: string;
};
export type SubtaskEvent = {
  type:
    | "subtask.queued"
    | "subtask.started"
    | "subtask.completed"
    | "subtask.failed"
    | "subtask.cancelled";
  subtask: Subtask;
};

/** Run 内 FIFO 信号量：等待者可取消，取消后不再启动排队任务。 */
export class SubtaskQueue {
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  /** 持有一个执行名额直到任务收尾；等待和执行共用根 Run 的取消信号。 */
  async run<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal.removeEventListener("abort", cancel);
        this.active++;
        resolve();
      };
      const cancel = () => {
        this.waiting = this.waiting.filter((item) => item !== start);
        reject(signal.reason);
      };
      if (this.active < this.limit) start();
      else {
        this.waiting.push(start);
        signal.addEventListener("abort", cancel, { once: true });
      }
    });
    try {
      signal.throwIfAborted();
      return await work();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

// 创建委派中间件
export function delegationMiddleware(input: {
  agents: AgentRuntimeConfig[];
  model: Parameters<typeof createSubAgentMiddleware>[0]["defaultModel"];
  limit: number;
  signal: AbortSignal;
  emit: (event: SubtaskEvent) => Promise<void>;
  execute: (
    agent: AgentRuntimeConfig,
    task: string,
    subtaskId: string,
  ) => Promise<string>;
  fatal: (error: unknown) => boolean;
}): AgentMiddleware {
  // 1. 读取任务说明
  // 2. 创建 Subtask
  // 3. 进入并发队列
  // 4. 调用子 Agent
  // 5. 返回子 Agent 最终结果
  if (!input.agents.length)
    return createMiddleware({ name: "subAgentMiddleware", tools: [] });
  const queue = new SubtaskQueue(input.limit);
  // 为每个直接子 Agent 创建独立的 RunnableLambda，避免共享状态和流式回调
  const subagents: CompiledSubAgent[] = input.agents.map((agent) => ({
    name: `agent_${agent.agentId.replaceAll("-", "")}`,
    description: `${agent.name}: ${agent.description || "按自身职责完成委派任务"}`,
    mode: "isolated",
    runnable: RunnableLambda.from(
      async (state: { messages?: Array<{ content: unknown }> }) => {
        input.signal.throwIfAborted();
        const content = state.messages?.at(-1)?.content;
        if (typeof content !== "string" || !content.trim())
          throw new Error("INVALID_SUBTASK_DESCRIPTION");
        const subtask: Subtask = {
          id: randomUUID(),
          agentId: agent.agentId,
          agentName: agent.name,
          task: content,
          status: "queued",
        };
        await input.emit({ type: "subtask.queued", subtask: { ...subtask } });
        try {
          return await queue.run(input.signal, async () => {
            await input.emit({
              type: "subtask.started",
              subtask: { ...subtask, status: "running" },
            });
            // 独立执行器不得继承父图的流式 callback，否则同一工具事件会同时出现在主、子流。
            const result =
              await AsyncLocalStorageProviderSingleton.runWithConfig(
                { callbacks: [], configurable: {} },
                () => input.execute(agent, content, subtask.id),
              );
            input.signal.throwIfAborted();
            await input.emit({
              type: "subtask.completed",
              subtask: { ...subtask, status: "completed", result },
            });
            // 只返回最终结果，不把 SDK 文件状态、工具消息或子对话合并进主图。
            return {
              messages: [
                new AIMessage(JSON.stringify({ status: "completed", result })),
              ],
            };
          });
        } catch (error) {
          if (input.signal.aborted || input.fatal(error)) throw error;
          await input.emit({
            type: "subtask.failed",
            subtask: {
              ...subtask,
              status: "failed",
              error: "SUBTASK_EXECUTION_FAILED",
            },
          });
          return {
            messages: [
              new AIMessage(
                JSON.stringify({
                  status: "failed",
                  error: "SUBTASK_EXECUTION_FAILED",
                  message:
                    "子任务执行失败。请判断是否需要重新分派，或明确说明结果缺失。",
                }),
              ),
            ],
          };
        }
      },
    ),
  }));
  // 创建子 Agent 委派中间件，让主 Agent 可以使用 task 委派给已关联的专业 Agent
  return createSubAgentMiddleware({
    defaultModel: input.model,
    subagents,
    generalPurposeAgent: false,
    systemPrompt:
      "你可以使用 task 委派给已关联的专业 Agent。任务说明必须包含目标、必要背景、约束及期望结果。独立任务可以同时分派，有依赖的任务应在获得前一步结果后再分派。子任务失败不等于业务已完成，汇总时说明缺失信息。",
  });
}

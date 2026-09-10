import { z } from "zod";

const toolDisplayFieldSchema = z.object({
  label: z.string().min(1).max(80),
  value: z.string().max(500),
});

const toolDisplayResultSchema = z.object({
  summary: z.string().min(1).max(500),
  fields: z.array(toolDisplayFieldSchema).max(12).optional(),
});

const toolDisplayEnvelopeSchema = z.object({
  displayName: z.string().min(1).max(120),
  result: toolDisplayResultSchema,
});

export type ToolDisplayResult = z.infer<typeof toolDisplayResultSchema>;
export type ToolDisplay = z.infer<typeof toolDisplayEnvelopeSchema>;

/** 从 MCP ToolMessage 的 meta/artifact 中提取服务端生成的安全展示数据。 */
export function extractToolDisplay(output: unknown): ToolDisplay | undefined {
  const queue: unknown[] = [output];
  const visited = new Set<unknown>();

  // SDK 输出可能是 ToolMessage、[content, artifacts] 或 Command；只沿已知容器查找并限制遍历量。
  while (queue.length && visited.size < 100) {
    const value = queue.shift();
    if (!value || typeof value !== "object" || visited.has(value)) continue;
    visited.add(value);

    if (Array.isArray(value)) {
      queue.push(...value);
      continue;
    }

    const record = value as Record<string, unknown>;
    const direct = toolDisplayEnvelopeSchema.safeParse(record.bioaz);
    if (direct.success) return direct.data;

    if (record.type === "mcp_meta") queue.push(record.data);
    for (const key of ["meta", "artifact", "artifacts", "content", "messages", "update", "result"]) {
      if (key in record) queue.push(record[key]);
    }
  }
  return undefined;
}

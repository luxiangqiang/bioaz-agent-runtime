import { describe, expect, it } from "vitest";
import { extractToolDisplay } from "./tool-display.js";

describe("工具安全展示结果", () => {
  it("从 MCP artifact 中提取符合合同的展示字段", () => {
    expect(extractToolDisplay({
      artifact: [{
        type: "mcp_meta",
        data: {
          bioaz: {
            displayName: "Current time",
            result: {
              summary: "已获取当前时间",
              fields: [{ label: "UTC", value: "2026-09-09T00:00:00.000Z" }],
            },
          },
        },
      }],
    })).toEqual({
      displayName: "Current time",
      result: {
        summary: "已获取当前时间",
        fields: [{ label: "UTC", value: "2026-09-09T00:00:00.000Z" }],
      },
    });
  });

  it("拒绝超长或结构不合法的数据，避免把任意 MCP meta 投影到 SSE", () => {
    expect(extractToolDisplay({
      meta: {
        bioaz: {
          displayName: "Current time",
          result: { summary: "x".repeat(501) },
        },
      },
    })).toBeUndefined();
  });
});

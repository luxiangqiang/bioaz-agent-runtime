import { describe, expect, it } from "vitest";
import { encodeToolScope } from "./internal-network.js";

describe("internal network headers", () => {
  it("serializes the exact Run Tool scope for Web MCP", () => {
    const tools = [{ key: "get_current_time", schemaHash: "a".repeat(64) }];
    const encoded = encodeToolScope(tools);
    expect(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"))).toEqual(tools);
  });
});

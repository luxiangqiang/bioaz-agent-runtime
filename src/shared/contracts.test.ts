import { describe, expect, it } from "vitest";
import { runRequestSchema } from "./contracts.js";

describe("runRequestSchema", () => {
  const valid = { message: "hello", client_message_id: "86d27f36-af77-4a52-9857-0142404c87ee" };

  it("accepts only message and idempotency key", () => {
    expect(runRequestSchema.parse(valid)).toEqual(valid);
  });

  it.each(["model", "systemPrompt", "skills", "tools", "agentId", "agentVersionId", "toolKeys", "user_id"])(
    "rejects request-level configuration override: %s",
    (field) => expect(() => runRequestSchema.parse({ ...valid, [field]: "forbidden" })).toThrow(),
  );

  it("enforces message limit", () => {
    expect(() => runRequestSchema.parse({ ...valid, message: "x".repeat(20_001) })).toThrow();
  });
});

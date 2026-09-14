import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLimitedFetch, ModelLimiter } from "./model-limiter.js";

afterEach(() => vi.restoreAllMocks());
describe("模型请求全局限流", () => {
  it("收到响应头仍占名额，消费完响应体后才允许下一请求", async () => {
    let body!: ReadableStreamDefaultController<Uint8Array>;
    const transport = vi.fn<typeof fetch>().mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              body = c;
            },
          }),
        ),
    );
    const fetcher = createLimitedFetch(new ModelLimiter(1), transport);
    const first = await fetcher("http://model.test");
    const second = fetcher("http://model.test");
    await Promise.resolve();
    expect(transport).toHaveBeenCalledTimes(1);
    const text = first.text();
    body.enqueue(new TextEncoder().encode("ok"));
    body.close();
    expect(await text).toBe("ok");
    const next = await second;
    expect(transport).toHaveBeenCalledTimes(2);
    await next.body!.cancel();
  });
  it("取消等待者不会发出请求，取消运行流释放名额且只释放一次", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => new Response(new ReadableStream()));
    const fetcher = createLimitedFetch(new ModelLimiter(1), transport);
    const active = new AbortController();
    const first = await fetcher("http://model.test", { signal: active.signal });
    const waiting = new AbortController();
    const second = fetcher("http://model.test", { signal: waiting.signal });
    waiting.abort(new Error("cancel wait"));
    await expect(second).rejects.toThrow("cancel wait");
    expect(transport).toHaveBeenCalledTimes(1);
    active.abort(new Error("cancel stream"));
    await expect(first.text()).rejects.toThrow("cancel stream");
    const third = await fetcher("http://model.test");
    await third.body!.cancel();
    expect(transport).toHaveBeenCalledTimes(2);
  });
  it("网络失败后释放名额，重试依然经过共用入口", async () => {
    const transport = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(new Response("ok"));
    const fetcher = createLimitedFetch(new ModelLimiter(1), transport);
    await expect(fetcher("http://model.test")).rejects.toThrow("network");
    expect(await (await fetcher("http://model.test")).text()).toBe("ok");
  });
  it("真实 HTTP 流的并发峰值不超过配置，多个模型调用者共享同一配额", async () => {
    let active = 0;
    let peak = 0;
    const server = createServer((_req, res) => {
      active++;
      peak = Math.max(peak, active);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: first\n\n");
      const timer = setTimeout(() => {
        active--;
        res.end("data: last\n\n");
      }, 25);
      res.on("close", () => clearTimeout(timer));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("missing address");
      const fetcher = createLimitedFetch(new ModelLimiter(10));
      const bodies = await Promise.all(
        Array.from({ length: 24 }, async () =>
          (await fetcher(`http://127.0.0.1:${address.port}`)).text(),
        ),
      );
      expect(peak).toBeLessThanOrEqual(10);
      expect(peak).toBeGreaterThan(1);
      expect(bodies).toHaveLength(24);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

import { config } from "../../config/index.js";

/** 可取消的 FIFO 信号量；等待者取消不能消耗或泄漏名额。 */
export class ModelLimiter {
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(private readonly limit: number) {}

  acquire(signal?: AbortSignal | null): Promise<() => void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const start = () => {
        signal?.removeEventListener("abort", cancel);
        this.active++;
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.active--;
          this.waiting.shift()?.();
        });
      };
      const cancel = () => {
        this.waiting = this.waiting.filter((entry) => entry !== start);
        reject(signal?.reason);
      };
      if (this.active < this.limit) start();
      else {
        this.waiting.push(start);
        signal?.addEventListener("abort", cancel, { once: true });
      }
    });
  }
}

/** 包装实际 HTTP 请求，持有名额直到响应体完成；响应头到达不代表流式请求结束。 */
export function createLimitedFetch(
  limiter: ModelLimiter,
  transport: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const signal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const release = await limiter.acquire(signal);
    try {
      signal?.throwIfAborted();
      const response = await transport(input, init);
      if (!response.body) {
        release();
        return response;
      }
      const reader = response.body.getReader();
      let finished = false;
      let output: ReadableStreamDefaultController<Uint8Array>;
      const finish = () => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", abort);
        release();
      };
      const abort = () => {
        if (finished) return;
        output.error(signal?.reason);
        void reader
          .cancel(signal?.reason)
          .catch(() => undefined)
          .finally(finish);
      };
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          output = controller;
        },
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (finished || signal?.aborted) return;
            if (chunk.done) {
              finish();
              controller.close();
            } else controller.enqueue(chunk.value);
          } catch (error) {
            if (!finished) {
              finish();
              controller.error(error);
            }
          }
        },
        async cancel(reason) {
          try {
            await reader.cancel(reason);
          } finally {
            finish();
          }
        },
      });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      return new Response(body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    } catch (error) {
      release();
      throw error;
    }
  };
}

let sharedFetch: typeof fetch | undefined;
/** 主、子 Agent 和框架内部模型调用共用一个进程级入口，不按模型实例分别计数。 */
export const modelFetch: typeof fetch = (input, init) => {
  sharedFetch ??= createLimitedFetch(
    new ModelLimiter(config().MODEL_MAX_CONCURRENCY),
  );
  return sharedFetch(input, init);
};

import { afterEach, describe, expect, it, vi } from "vitest";
import { RunScheduler, type SchedulerLimits } from "./scheduler.js";

const limits: SchedulerLimits = {
  running: 2,
  perUserRunning: 1,
  queued: 3,
  perUserQueued: 2,
  queueTimeout: 1000,
};
/** 由测试显式释放运行，验证排队顺序而不依赖真实模型速度。 */
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
/** 给 Promise 链一次完整调度机会。 */
async function tick() {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

afterEach(() => vi.useRealTimers());
describe("后台 Run 公平调度", () => {
  it("接收临界区覆盖异步落库，竞争请求不突破运行和排队容量", async () => {
    const scheduler = new RunScheduler(
      { ...limits, running: 1, queued: 1, perUserQueued: 1 },
      vi.fn(),
    );
    const gate = deferred();
    const submit = (id: string) =>
      scheduler.exclusive(async () => {
        scheduler.assertCapacity("a");
        await tick();
        scheduler.enqueue({
          id,
          userId: "a",
          execute: () => gate.promise,
          settle: async () => {},
        });
      });
    const results = await Promise.allSettled([
      submit("1"),
      submit("2"),
      submit("3"),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "rejected",
    ]);
    expect(scheduler.stats()).toMatchObject({ running: 1, queued: 1 });
    scheduler.halt();
    gate.resolve();
    await scheduler.drain();
  });
  it("用户之间轮转、用户内部 FIFO，达到用户上限时让其它用户先执行", async () => {
    const scheduler = new RunScheduler(
      { ...limits, running: 1, queued: 10 },
      vi.fn(),
    );
    const order: string[] = [];
    const gates = new Map<string, ReturnType<typeof deferred>>();
    for (const [id, userId] of [
      ["a0", "a"],
      ["a1", "a"],
      ["a2", "a"],
      ["b1", "b"],
      ["b2", "b"],
      ["c1", "c"],
    ]) {
      const gate = deferred();
      gates.set(id, gate);
      scheduler.enqueue({
        id,
        userId,
        execute: async () => {
          order.push(id);
          await gate.promise;
        },
        settle: async () => {},
      });
    }
    await tick();
    expect(order).toEqual(["a0"]);
    for (const id of ["a0", "b1", "c1", "a1", "b2", "a2"]) {
      gates.get(id)!.resolve();
      await tick();
    }
    await scheduler.drain();
    expect(order).toEqual(["a0", "b1", "c1", "a1", "b2", "a2"]);
  });
  it("排队取消和排队超时不启动模型，并立即归还等待容量", async () => {
    vi.useFakeTimers();
    const scheduler = new RunScheduler({ ...limits, running: 1 }, vi.fn());
    const gate = deferred();
    const execute = vi.fn();
    const settle = vi.fn().mockResolvedValue(undefined);
    scheduler.enqueue({
      id: "run",
      userId: "a",
      execute: () => gate.promise,
      settle,
    });
    scheduler.enqueue({ id: "cancel", userId: "b", execute, settle });
    expect(scheduler.cancel("other", "cancel")).toBe(false);
    expect(scheduler.cancel("b", "cancel")).toBe(true);
    await tick();
    expect(settle).toHaveBeenCalledWith("RUN_CANCELLED");
    scheduler.enqueue({ id: "timeout", userId: "c", execute, settle });
    await vi.advanceTimersByTimeAsync(1001);
    expect(settle).toHaveBeenCalledWith("RUN_QUEUE_TIMEOUT");
    expect(execute).not.toHaveBeenCalled();
    expect(scheduler.stats().queued).toBe(0);
    gate.resolve();
    await scheduler.drain();
  });
  it("运行取消要等执行收尾才释放运行名额", async () => {
    const scheduler = new RunScheduler({ ...limits, running: 1 }, vi.fn());
    const gate = deferred();
    let signal: AbortSignal | undefined;
    const next = vi.fn().mockResolvedValue(undefined);
    scheduler.enqueue({
      id: "a",
      userId: "a",
      execute: async (value) => {
        signal = value;
        await gate.promise;
      },
      settle: async () => {},
    });
    scheduler.enqueue({
      id: "b",
      userId: "b",
      execute: next,
      settle: async () => {},
    });
    await tick();
    scheduler.cancel("a", "a");
    await tick();
    expect(signal?.aborted).toBe(true);
    expect(next).not.toHaveBeenCalled();
    gate.resolve();
    await tick();
    expect(next).toHaveBeenCalledTimes(1);
    await scheduler.drain();
  });
  it("持久化异常关闭调度，排队任务只中断，不继续执行", async () => {
    const fatal = vi.fn();
    const scheduler = new RunScheduler({ ...limits, running: 1 }, fatal);
    const execute = vi.fn().mockResolvedValue(undefined);
    const settle = vi.fn().mockResolvedValue(undefined);
    scheduler.enqueue({
      id: "a",
      userId: "a",
      execute: async () => {
        throw new Error("database offline");
      },
      settle,
    });
    scheduler.enqueue({ id: "b", userId: "b", execute, settle });
    await scheduler.drain();
    expect(fatal).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(scheduler.stats().accepting).toBe(false);
    expect(() => scheduler.assertCapacity("c")).toThrow("RUNTIME_UNAVAILABLE");
  });
});

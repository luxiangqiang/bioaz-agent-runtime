import { describe, expect, it } from "vitest";
import { SubtaskQueue } from "./delegation.js";

/** 手动控制在途任务结束，验证排队取消不会意外开始业务操作。 */
function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("子任务排队取消", () => {
  it("取消等待者后不再开始，释放名额不会阻塞其他 Run", async () => {
    const queue = new SubtaskQueue(1);
    const controller = new AbortController();
    const first = gate();
    const entered = gate();
    const running = queue.run(controller.signal, async () => {
      entered.release();
      await first.promise;
    });
    await entered.promise;
    let started = false;
    const queued = queue.run(controller.signal, async () => {
      started = true;
    });
    const rejected = expect(queued).rejects.toThrow("cancelled");
    controller.abort(new Error("cancelled"));
    await rejected;
    first.release();
    await running;
    expect(started).toBe(false);
    expect(
      await queue.run(new AbortController().signal, async () => "next"),
    ).toBe("next");
  });
});

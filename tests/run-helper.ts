import { setTimeout as delay } from "node:timers/promises";
import { submitRun, cancelRun } from "../src/modules/runs/service.js";
import { readRunEvents, type RunEvent } from "../src/modules/runs/events.js";
export type { RunEvent };

/** 测试适配器：通过新接收和重放协议等待结果，可显式模拟用户取消。 */
export async function runThread(
  userId: string,
  threadId: string,
  raw: unknown,
  emit: (event: RunEvent) => void | Promise<void>,
  cancel?: AbortSignal,
) {
  const run = await submitRun(userId, threadId, raw);
  const onCancel = () => {
    void cancelRun(userId, run.id).catch(() => undefined);
  };
  cancel?.addEventListener("abort", onCancel, { once: true });
  if (cancel?.aborted) onCancel();
  let cursor = 0;
  try {
    for (let tries = 0; tries < 1000; tries++) {
      const batch = await readRunEvents(userId, run.id, cursor);
      for (const event of batch.events) {
        const { seq, ...payload } = event;
        await emit(payload);
        cursor = seq;
      }
      if (
        !["queued", "running"].includes(batch.status) &&
        cursor >= batch.cursor
      )
        return;
      await delay(10);
    }
    throw new Error("Test Run did not finish");
  } finally {
    cancel?.removeEventListener("abort", onCancel);
  }
}

import { AppError } from "../../shared/errors.js";

type Job = {
  id: string;
  userId: string;
  execute: (signal: AbortSignal) => Promise<void>;
  settle: (reason: string) => Promise<void>;
};
type Entry = Job & {
  controller: AbortController;
  phase: "queued" | "running" | "settling";
  timer?: ReturnType<typeof setTimeout>;
};
export type SchedulerLimits = {
  running: number;
  perUserRunning: number;
  queued: number;
  perUserQueued: number;
  queueTimeout: number;
};

/** 单进程公平调度器：接收串行化，执行不占接收锁，名额持有到收尾完成。 */
export class RunScheduler {
  private entries = new Map<string, Entry>();
  private admission = Promise.resolve();
  private lastUser?: string;
  private accepting = true;
  private pending = new Set<Promise<void>>();

  constructor(
    private readonly limits: SchedulerLimits,
    private readonly fatal: (error: unknown) => void,
  ) {}

  /** 在同一临界区完成幂等检查、容量校验、持久化和入队。 */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.admission.then(work);
    this.admission = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** 可直接启动时不占排队配额；关闭或满额必须在创建记录前拒绝。 */
  assertCapacity(userId: string) {
    if (!this.accepting) throw new AppError(503, "RUNTIME_UNAVAILABLE");
    const jobs = [...this.entries.values()];
    if (this.canStart(userId)) return;
    const waiting = jobs.filter((job) => job.phase === "queued");
    if (
      waiting.length >= this.limits.queued ||
      waiting.filter((job) => job.userId === userId).length >=
        this.limits.perUserQueued
    )
      throw new AppError(429, "RUN_QUEUE_FULL");
  }

  /** 仅由持有接收锁的调用方入队；已提交但服务刚关闭的任务只做中断收尾。 */
  enqueue(job: Job) {
    const entry: Entry = {
      ...job,
      phase: "queued",
      controller: new AbortController(),
    };
    this.entries.set(job.id, entry);
    if (!this.accepting) {
      this.finishQueued(entry, "RUNTIME_INTERRUPTED");
      return;
    }
    entry.timer = setTimeout(
      () => this.finishQueued(entry, "RUN_QUEUE_TIMEOUT"),
      this.limits.queueTimeout,
    );
    this.pump();
  }

  /** 取消属于当前用户的任务；返回 false 时由持久化状态解释是否已结束。 */
  cancel(userId: string, id: string): boolean {
    const job = this.entries.get(id);
    if (!job || job.userId !== userId) return false;
    if (job.phase === "queued") this.finishQueued(job, "RUN_CANCELLED");
    else job.controller.abort(new Error("RUN_CANCELLED"));
    return true;
  }

  /** 停止调度并传播中止信号；等待中的任务绝不再开始调用模型。 */
  halt(reason = "RUNTIME_INTERRUPTED") {
    this.accepting = false;
    for (const job of this.entries.values()) {
      if (job.phase === "queued") this.finishQueued(job, reason);
      else job.controller.abort(new Error(reason));
    }
  }

  /** 等待接收事务和执行收尾，供有界服务关闭使用。 */
  async drain() {
    await this.admission;
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  /** 暴露不含用户内容的容量指标，供就绪检查和测试使用。 */
  stats() {
    const entries = [...this.entries.values()];
    return {
      accepting: this.accepting,
      running: entries.filter((job) => job.phase === "running").length,
      queued: entries.filter((job) => job.phase === "queued").length,
    };
  }

  private canStart(userId: string) {
    const running = [...this.entries.values()].filter(
      (job) => job.phase === "running",
    );
    return (
      running.length < this.limits.running &&
      running.filter((job) => job.userId === userId).length <
        this.limits.perUserRunning
    );
  }

  /** 从上一次获得名额的用户之后开始轮转，用户内部始终选择最早入队者。 */
  private pump() {
    if (!this.accepting) return;
    while (true) {
      const queued = [...this.entries.values()].filter(
        (job) => job.phase === "queued",
      );
      const users = [...new Set(queued.map((job) => job.userId))];
      const index = this.lastUser ? users.indexOf(this.lastUser) : -1;
      const order = [...users.slice(index + 1), ...users.slice(0, index + 1)];
      const user = order.find((id) => this.canStart(id));
      const job = queued.find((entry) => entry.userId === user);
      if (!job) return;
      this.lastUser = user;
      job.phase = "running";
      clearTimeout(job.timer);
      this.track(job, () => job.execute(job.controller.signal));
    }
  }

  private finishQueued(job: Entry, reason: string) {
    if (job.phase !== "queued") return;
    clearTimeout(job.timer);
    job.phase = "settling";
    this.track(job, () => job.settle(reason));
    this.pump();
  }

  /** 普通任务失败在执行器内落库；逸出的异常意味着持久化或调度已不可靠。 */
  private track(job: Entry, work: () => Promise<void>) {
    const pending = Promise.resolve()
      .then(work)
      .catch((error: unknown) => {
        this.halt("RUN_PERSISTENCE_FAILED");
        this.fatal(error);
      })
      .finally(() => {
        this.entries.delete(job.id);
        this.pending.delete(pending);
        this.pump();
      });
    this.pending.add(pending);
  }
}

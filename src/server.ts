import "dotenv/config";
import { createApp } from "./app.js";
import { config } from "./config/index.js";
import { runtimePool } from "./database/index.js";
import {
  startBackgroundRuntime,
  stopBackgroundRuntime,
} from "./modules/runs/service.js";

const settings = config();
let shuttingDown = false;
let server: ReturnType<ReturnType<typeof createApp>["listen"]> | undefined;

/** 先阻止新请求并中断后台任务，收尾完成才关闭数据库；卡住时有界退出。 */
async function shutdown(failed = false) {
  if (shuttingDown) return;
  shuttingDown = true;
  server?.close();
  const deadline = setTimeout(() => process.exit(1), 15000);
  deadline.unref();
  try {
    await stopBackgroundRuntime();
    server?.closeAllConnections();
    await runtimePool.end();
    process.exitCode = failed ? 1 : 0;
  } catch {
    process.exitCode = 1;
  } finally {
    clearTimeout(deadline);
  }
}

try {
  await startBackgroundRuntime(() => {
    console.error(
      "Runtime stopped: execution persistence or instance lock unavailable",
    );
    void shutdown(true);
  });
  server = createApp().listen(settings.PORT, settings.HOST, () => {
    console.log(
      `Runtime listening on http://${settings.HOST}:${settings.PORT}`,
    );
  });
  server.on("error", () => {
    void shutdown(true);
  });
} catch (error) {
  console.error(
    error instanceof Error ? error.message : "Runtime startup failed",
  );
  await shutdown(true);
}
process.once("SIGINT", () => {
  void shutdown();
});
process.once("SIGTERM", () => {
  void shutdown();
});

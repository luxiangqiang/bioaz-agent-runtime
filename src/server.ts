import "dotenv/config";
import { createApp } from "./app.js";
import { config } from "./config/index.js";
import { runtimePool } from "./database/index.js";
import { refreshToolCatalog } from "./modules/tools/catalog-service.js";

const settings = config();
const app = createApp();
// 服务启动入口
const server = app.listen(settings.PORT, settings.HOST, () => {
  console.log(`Runtime listening on http://${settings.HOST}:${settings.PORT}`);
});
refreshToolCatalog().catch((error) => console.warn("Initial Tool Catalog refresh failed", error));

async function shutdown() {
  server.close();
  await runtimePool.end();
}

process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

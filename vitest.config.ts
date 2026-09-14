import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    fileParallelism: false, // 集成测试共享测试库时串行获取单实例执行锁
    include: ["src/**/*.test.ts", "tests/**/*.test.ts"],
  },
});

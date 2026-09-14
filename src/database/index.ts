import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { config } from "../config/index.js";

export const runtimePool = new Pool({
  connectionString: config().DATABASE_URL,
  max: 15,
  connectionTimeoutMillis: 5000,
  statement_timeout: 10000,
});

/** 无用户内容的配置查询；用户数据必须经 withUser 设置事务身份。 */
export async function query<T extends QueryResultRow>(
  text: string,
  values: unknown[] = [],
) {
  return runtimePool.query<T>(text, values);
}

/** 短事务可选择一致快照，异常回滚后归还连接。 */
export async function transaction<T>(
  work: (client: PoolClient) => Promise<T>,
  isolation?: "REPEATABLE READ",
): Promise<T> {
  const client = await runtimePool.connect();
  try {
    await client.query(
      isolation ? "BEGIN ISOLATION LEVEL REPEATABLE READ" : "BEGIN",
    );
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** 用户身份只在当前事务生效；历史读取可使用一致快照防止游标漂移。 */
export async function withUser<T>(
  userId: string,
  work: (client: PoolClient) => Promise<T>,
  isolation?: "REPEATABLE READ",
): Promise<T> {
  return transaction(async (client) => {
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    return work(client);
  }, isolation);
}

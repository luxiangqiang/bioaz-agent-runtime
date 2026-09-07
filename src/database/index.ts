import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { config } from "../config/index.js";

export const runtimePool = new Pool({ connectionString: config().DATABASE_URL, max: 15 });

export async function query<T extends QueryResultRow>(text: string, values: unknown[] = []) {
  return runtimePool.query<T>(text, values);
}

export async function transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await runtimePool.connect();
  try {
    await client.query("BEGIN");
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

export async function withUser<T>(userId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  return transaction(async (client) => {
    await client.query("SELECT set_config('app.user_id', $1, true)", [userId]);
    return work(client);
  });
}

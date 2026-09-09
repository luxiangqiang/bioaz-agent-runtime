import { z } from "zod";
import { config } from "../../config/index.js";
import { query, transaction } from "../../database/index.js";
import { internalRuntimeHeaders } from "../../http/internal-network.js";
import { AppError } from "../../shared/errors.js";

export const catalogItemSchema = z.object({
  key: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string(),
  inputSchema: z.record(z.string(), z.unknown()),
  schemaHash: z.string().length(64),
  enabled: z.boolean(),
  catalogRevision: z.string().min(1),
});

const catalogSchema = z.object({ tools: z.array(catalogItemSchema) });
export type CatalogItem = z.infer<typeof catalogItemSchema>;

// 同步 web agent tools 工具有哪些(同步到表 tool_catalog_projection)
export async function refreshToolCatalog(): Promise<CatalogItem[]> {
  let response: globalThis.Response;
  try {
    response = await fetch(
      `${config().WEB_BASE_URL}/api/internal/tools/catalog`,
      {
        headers: internalRuntimeHeaders(),
        signal: AbortSignal.timeout(10_000),
      },
    );
  } catch (error) {
    throw new AppError(503, "TOOL_CATALOG_UNAVAILABLE", String(error));
  }
  if (!response.ok)
    throw new AppError(
      503,
      "TOOL_CATALOG_UNAVAILABLE",
      `Catalog returned ${response.status}`,
    );
  const catalog = catalogSchema.parse(await response.json());

  await transaction(async (client) => {
    for (const tool of catalog.tools) {
      await client.query(
        `INSERT INTO tool_catalog_projection(
           tool_key, display_name, description, input_schema, schema_hash, enabled, catalog_revision, synced_at
         ) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, now())
         ON CONFLICT (tool_key) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           description = EXCLUDED.description,
           input_schema = EXCLUDED.input_schema,
           schema_hash = EXCLUDED.schema_hash,
           enabled = EXCLUDED.enabled,
           catalog_revision = EXCLUDED.catalog_revision,
           synced_at = now()`,
        [
          tool.key,
          tool.displayName,
          tool.description,
          JSON.stringify(tool.inputSchema),
          tool.schemaHash,
          tool.enabled,
          tool.catalogRevision,
        ],
      );
    }
    const keys = catalog.tools.map((tool) => tool.key);
    if (keys.length === 0) {
      await client.query(
        "UPDATE tool_catalog_projection SET enabled = false, synced_at = now()",
      );
    } else {
      await client.query(
        "UPDATE tool_catalog_projection SET enabled = false, synced_at = now() WHERE NOT (tool_key = ANY($1::text[]))",
        [keys],
      );
    }
  });
  return catalog.tools;
}

export async function listToolCatalog() {
  const result = await query(
    `SELECT tool_key AS key, display_name AS "displayName", description,
            input_schema AS "inputSchema", schema_hash AS "schemaHash",
            enabled, catalog_revision AS "catalogRevision", synced_at AS "syncedAt"
       FROM tool_catalog_projection ORDER BY tool_key`,
  );
  return result.rows;
}

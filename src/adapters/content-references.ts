import SQL, { SQLStatement } from 'sql-template-strings'
import { AppComponents } from '../types'

/**
 * `now() - ttl` on the database clock: uploads created after it are live, at or before it expired.
 * `now()` is the transaction start, so start the transaction after taking the content lock.
 */
export function pendingExpiryCutoff(ttlMs: number): SQLStatement {
  return SQL`(now() - ${ttlMs / 1000}::float8 * interval '1 second')`
}

/**
 * Reads the keys referenced by published content: world scenes (including soft-deleted ones awaiting
 * eviction) and world thumbnails. Pending uploads don't count.
 * @param database Application database.
 * @param candidates Storage keys to check.
 * @returns The candidates published content references.
 */
export async function getPublishedContentKeys(
  database: AppComponents['database'],
  candidates: string[]
): Promise<Set<string>> {
  // Match scenes once per batch using the GIN-indexed expression. Per-hash lookups can
  // repeatedly decompress the same large scene. Intersect the matches with the requested keys.
  const result = await database.query<{ hash: string }>(SQL`
    WITH candidates AS (SELECT unnest(${candidates}::text[]) AS hash), content AS (
      SELECT jsonb_array_elements_text(jsonb_path_query_array(entity, '$.content[*].hash')) AS hash
      FROM world_scenes
      WHERE jsonb_path_query_array(entity, '$.content[*].hash') ?| ARRAY(SELECT hash FROM candidates)
    )
    SELECT hash FROM content JOIN candidates USING (hash)
    UNION
    SELECT c.hash FROM candidates c
    JOIN world_scenes ws ON ws.entity_id = regexp_replace(c.hash, '[.]auth$', '')
    WHERE ws.entity IS NOT NULL
    UNION
    SELECT c.hash FROM candidates c JOIN worlds w ON w.thumbnail_hash = c.hash`)
  return new Set(result.rows.map((row) => row.hash))
}

/**
 * Reads all sources of content references in one SQL snapshot. Call under the exclusive content
 * lock before deleting candidates, so publication cannot race either this read or physical deletion.
 * @param database Application database.
 * @param pendingTtlMs Pending upload lifetime; uploads live by the database clock count.
 * @param candidates Optional storage keys to check.
 * @returns Referenced keys, including soft-deleted scenes awaiting eviction.
 */
export async function getReferencedContentKeys(
  database: AppComponents['database'],
  pendingTtlMs: number,
  candidates?: string[]
): Promise<Set<string>> {
  const query = SQL`
    WITH entities AS (
      SELECT entity_id, entity FROM world_scenes WHERE entity IS NOT NULL
      UNION ALL
      SELECT entity_id, entity FROM pending_scenes WHERE created_at > `.append(pendingExpiryCutoff(pendingTtlMs))
    .append(SQL`
    ), refs AS (
      SELECT entity_id AS hash FROM entities
      UNION ALL SELECT entity_id || '.auth' FROM entities
      UNION ALL
      SELECT content->>'hash' FROM entities,
        LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(entity->'content') = 'array'
          THEN entity->'content' ELSE '[]'::jsonb END) AS content
      UNION ALL SELECT thumbnail_hash FROM worlds WHERE thumbnail_hash IS NOT NULL
    ) SELECT DISTINCT hash FROM refs`)
  if (candidates) query.append(SQL` WHERE hash = ANY(${candidates}::text[])`)
  const result = await database.query<{ hash: string }>(query)
  return new Set(result.rows.map((row) => row.hash))
}

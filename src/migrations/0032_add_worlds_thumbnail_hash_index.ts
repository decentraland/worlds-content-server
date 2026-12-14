import { Migration } from '../types'

export const migration: Migration = {
  id: '0032_add_worlds_thumbnail_hash_index',
  run: async ({ database }) => {
    // Backs the thumbnail reference check of published-content lookups (one probe per file hash).
    // CONCURRENTLY keeps deploys writing during the build; a failed build leaves an invalid index to drop first.
    const invalid = await database.query(`
      SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
      WHERE c.relname = 'worlds_thumbnail_hash_idx' AND NOT i.indisvalid
    `)
    if (invalid.rowCount) {
      await database.query('DROP INDEX CONCURRENTLY IF EXISTS worlds_thumbnail_hash_idx')
    }
    await database.query('CREATE INDEX CONCURRENTLY IF NOT EXISTS worlds_thumbnail_hash_idx ON worlds (thumbnail_hash)')
  }
}

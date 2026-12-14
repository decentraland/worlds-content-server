import { Migration } from '../types'
import { migration as migration_0001 } from './0001_fix_file_ids'
import { migration as migration_0002 } from './0002_create_worlds_table'
import { migration as migration_0003 } from './0003_compute_and_store_runtime_metadata'
import { migration as migration_0004 } from './0004_migrate_from_files_to_database'
import { migration as migration_0005 } from './0005_add_permissions_column'
import { migration as migration_0006 } from './0006_migrate_acls_to_permissions'
import { migration as migration_0007 } from './0007_fix_empty_permissions'
import { migration as migration_0008 } from './0008_make_permissions_column_not_null'
import { migration as migration_0009 } from './0009_drop_acl_column'
import { migration as migration_0010 } from './0010_remove_world_metadata_files'
import { migration as migration_0011 } from './0011_add_size_and_owner_columns'
import { migration as migration_0012 } from './0012_store_world_owner_and_size'
import { migration as migration_0013 } from './0013_create_blocked_table'
import { migration as migration_0014 } from './0014_permissions_set_addresses_lowercase'
import { migration as migration_0015 } from './0015_create_world_scenes_table'
import { migration as migration_0016 } from './0016_add_spawn_coordinates_column'
import { migration as migration_0017 } from './0017_add_world_settings_columns'
import { migration as migration_0018 } from './0018_add_search_index'
import { migration as migration_0019 } from './0019_add_trigram_search'
import { migration as migration_0020 } from './0020_create_world_permissions_table'
import { migration as migration_0021 } from './0021_migrate_permissions_to_world_permissions'
import { migration as migration_0022 } from './0022_normalize_permission_parcels'
import { migration as migration_0023 } from './0023_add_scene_deployment_status'
import { migration as migration_0024 } from './0024_denormalize_world_scene_stats'
import { migration as migration_0025 } from './0025_add_world_settings_version'
import { migration as migration_0026 } from './0026_create_pending_scenes_table'
import { migration as migration_0028 } from './0028_partial_upload_progress'
import { migration as migration_0029 } from './0029_pending_scene_batches'
import { migration as migration_0030 } from './0030_add_world_scenes_content_hashes_index'
import { migration as migration_0031 } from './0031_add_world_scenes_entity_id_index'
import { migration as migration_0032 } from './0032_add_worlds_thumbnail_hash_index'

export const allMigrations: Migration[] = [
  migration_0001,
  migration_0002,
  migration_0003,
  migration_0004,
  migration_0005,
  migration_0006,
  migration_0007,
  migration_0008,
  migration_0009,
  migration_0010,
  migration_0011,
  migration_0012,
  migration_0013,
  migration_0014,
  migration_0015,
  migration_0016,
  migration_0017,
  migration_0018,
  migration_0019,
  migration_0020,
  migration_0021,
  migration_0022,
  migration_0023,
  migration_0024,
  migration_0025,
  migration_0026,
  migration_0028,
  migration_0029,
  migration_0030,
  migration_0031,
  migration_0032
]

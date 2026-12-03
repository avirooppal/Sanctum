export {
  openDatabase,
  runMigrations,
  listAppliedMigrations,
  CORE_MIGRATIONS,
  type OpenDatabaseOptions,
  type AppliedMigration,
} from './database.js';
export { INITIAL_SCHEMA_MIGRATION, type Migration } from './migrations/001_initial_schema.js';

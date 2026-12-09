import Database from 'better-sqlite3';
import { existsSync, readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { v2Cut } from './v2cut.ts';

export type Db = Database.Database;

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

/** Open (or create) the database and apply pending migrations. `:memory:` for tests. */
export function openDb(file: string): Db {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  try {
    migrate(db, file === ':memory:' ? {} : { backup: (name) => backupBefore(db, file, name), dataDir: dirname(file) });
  } catch (e) {
    db.close();
    throw e;
  }
  return db;
}

/** First line of a migration that must run with foreign keys off (see migrate). */
export const FOREIGN_KEYS_OFF = '-- atlas: foreign_keys off';

/**
 * Migrations that convert Master's data in code (#562): run in the migration's transaction, before its SQL. The
 * database is copied to data/backups/ first (openDb); no copy, no conversion.
 */
const DATA_STEPS: Record<string, (db: Db, dataDir: string) => void> = { '0088_v2_cut.sql': v2Cut };

/**
 * Copy the database before a data step (#562): data/backups/atlas-<date>-before-<migration>.db, next to atlas.db. A
 * database with nothing in it yet (a new install) has nothing to keep. Throws when the copy fails: the engine stops.
 */
export function backupBefore(db: Db, file: string, migration: string): string | null {
  const used = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'cards'").get() && db.prepare('SELECT 1 FROM cards LIMIT 1').get();
  if (!used) return null;
  const dir = join(dirname(file), 'backups');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const to = join(dir, `atlas-${stamp}-before-${migration.replace(/\.sql$/, '')}.db`);
  try {
    mkdirSync(dir, { recursive: true });
    if (existsSync(to)) throw new Error('the file already exists');
    db.prepare('VACUUM INTO ?').run(to);
  } catch (e) {
    throw new Error(`could not back up the database to ${to} before migration ${migration}, so it did not run: ${e instanceof Error ? e.message : String(e)}`);
  }
  console.log(`atlas: database backed up to ${to} before migration ${migration}`);
  return to;
}

/**
 * Apply pending migrations. `backup` (openDb): called before a data step; it throws when it can't copy the database.
 * `before` (tests of a migration): only those whose name sorts before it.
 */
export function migrate(db: Db, o: { backup?: (migration: string) => void; before?: string; dataDir?: string } = {}): string[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const applied = new Set(
    db.prepare('SELECT name FROM schema_migrations').all().map((r) => (r as { name: string }).name),
  );
  const pending = readdirSync(MIGRATIONS_DIR)
    .filter((f) => /^\d{4}_.+\.sql$/.test(f) && !applied.has(f) && (!o.before || f < o.before))
    .sort();
  for (const name of pending) {
    const sql = readFileSync(join(MIGRATIONS_DIR, name), 'utf8');
    const step = DATA_STEPS[name];
    if (step) o.backup?.(name);
    // A migration that rebuilds a table other tables reference (SQLite can't alter a CHECK) starts with this marker:
    // SQLite's documented procedure runs it with foreign keys off (a no-op inside a transaction, so it's set before)
    // and checks every reference before committing.
    const fkOff = sql.startsWith(FOREIGN_KEYS_OFF);
    const fkWas = db.pragma('foreign_keys', { simple: true }) as number;
    if (fkOff) db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        step?.(db, o.dataDir ?? '');
        db.exec(sql);
        if (fkOff) {
          const broken = db.pragma('foreign_key_check') as unknown[];
          if (broken.length) throw new Error(`migration ${name} breaks ${broken.length} foreign key reference(s): ${JSON.stringify(broken.slice(0, 3))}`);
        }
        db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(name, new Date().toISOString());
      })();
    } finally {
      if (fkOff) db.pragma(`foreign_keys = ${fkWas ? 'ON' : 'OFF'}`);
    }
  }
  return pending;
}

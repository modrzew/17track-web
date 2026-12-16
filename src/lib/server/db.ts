import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { singleton } from './singleton';

// Append-only: each entry runs once, and PRAGMA user_version records how many have run.
// All timestamps are UTC ISO strings from Date.toISOString(), so they compare as text.
const MIGRATIONS = [
  `
  CREATE TABLE parcels (
    tracking_number TEXT PRIMARY KEY,
    carrier INTEGER NOT NULL,              -- 17Track carrier code
    provider TEXT NOT NULL,                -- id of the built-in provider
    title TEXT,
    params TEXT NOT NULL DEFAULT '{}',     -- JSON: postal_code, phone_number_last_4, ...
    status TEXT NOT NULL DEFAULT 'NotFound',
    created_at TEXT NOT NULL,
    last_checked_at TEXT,                  -- last successful check
    next_check_at TEXT,                    -- NULL once tracking has finished
    failure_count INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    on_17track INTEGER NOT NULL DEFAULT 0  -- 1 until 17Track confirms its copy is deleted
  ) STRICT;
  CREATE INDEX parcels_next_check ON parcels (next_check_at);

  CREATE TABLE events (
    id INTEGER PRIMARY KEY,
    tracking_number TEXT NOT NULL REFERENCES parcels (tracking_number) ON DELETE CASCADE,
    source TEXT NOT NULL,                  -- provider id, or '17track' for imported history
    occurred_at TEXT NOT NULL,
    description TEXT NOT NULL,
    location TEXT NOT NULL DEFAULT '',
    UNIQUE (tracking_number, occurred_at, description, location)
  ) STRICT;

  -- Outbox: rows are removed once ntfy has accepted them
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY,
    tracking_number TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    tag TEXT NOT NULL,
    created_at TEXT NOT NULL
  ) STRICT;
  `,
];

function openDatabase(): DatabaseSync {
  const path = process.env.DATABASE_PATH || 'data/tracker.db';
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });

  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

    const { user_version: applied } = db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    for (let version = applied; version < MIGRATIONS.length; version++) {
      db.exec(`BEGIN; ${MIGRATIONS[version]} PRAGMA user_version = ${version + 1}; COMMIT;`);
    }
    return db;
  } catch (error) {
    db.close(); // Also rolls back, and releases the lock so that the next attempt isn't blocked
    throw error;
  }
}

// Opened on first use rather than on import, because `next build` imports the routes
export function getDb(): DatabaseSync {
  return singleton('db', openDatabase);
}

/** Runs `fn` atomically. It must be synchronous: there is a single shared connection. */
export function transaction<T>(fn: () => T): T {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

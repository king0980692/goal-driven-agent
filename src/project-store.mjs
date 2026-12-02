import { mkdirSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyEvent } from './events.mjs';
import { canonical, hash, identifier, integer, localPath, requireThat } from './contract.mjs';

const databaseName = 'project.sqlite';
const initialHash = '0'.repeat(64);

function verifyJournal(db) {
  let previousHash = initialHash;
  let state;
  for (const row of db.prepare('SELECT * FROM events ORDER BY version').iterate()) {
    const event = JSON.parse(row.event);
    state = applyEvent(state, event);
    const checksum = hash(previousHash + row.event);
    requireThat(state.version === row.version && row.event === canonical(event) && checksum === row.checksum,
      'CORRUPT_JOURNAL', 'Invalid Project event chain');
    previousHash = checksum;
  }
  const snapshot = db.prepare('SELECT state, checksum FROM snapshot WHERE id = 1').get();
  requireThat(state ? snapshot?.state === canonical(state) && snapshot?.checksum === previousHash : !snapshot,
    'CORRUPT_JOURNAL', 'Project state and journal do not match');
  return { state, previousHash };
}

function readSnapshot(db, projectId) {
  const snapshot = db.prepare('SELECT state FROM snapshot WHERE id = 1').get();
  requireThat(snapshot, 'PROJECT_UNINITIALIZED', 'Project has no committed state');
  const state = JSON.parse(snapshot.state);
  requireThat(state.schemaVersion === 1 && state.projectId === projectId, 'PROJECT_MISMATCH',
    'Configured Project ID or schema does not match the directory');
  return state;
}

export function loadProject({ directory, projectId }) {
  localPath(directory, 'Project directory');
  identifier(projectId, 'Project ID');
  const db = new DatabaseSync(join(directory, databaseName), { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 1500');
    return readSnapshot(db, projectId);
  } finally {
    db.close();
  }
}

export function openProjectWriter({ directory, projectId, initialize }) {
  localPath(directory, 'Project directory');
  identifier(projectId, 'Project ID');
  if (initialize) mkdirSync(directory, { recursive: true, mode: 0o700 });
  else statSync(join(directory, databaseName));

  const lock = new DatabaseSync(join(directory, 'writer.sqlite'));
  let db;
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (cause) {
      throw Object.assign(new Error('Could not acquire the Project writer lock', { cause }), { code: 'WRITER_LOCKED' });
    }

    db = new DatabaseSync(join(directory, databaseName));
    // Keep the process lease on a separate SQLite file. Each event and its snapshot are committed together.
    db.exec('PRAGMA synchronous = FULL; PRAGMA busy_timeout = 1500');
    if (initialize) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS events (
          version INTEGER PRIMARY KEY, event TEXT NOT NULL, checksum TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS snapshot (
          id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL, checksum TEXT NOT NULL
        ) STRICT;
      `);
    }
    let { state, previousHash } = verifyJournal(db);
    if (state) {
      requireThat(state.projectId === projectId, 'PROJECT_MISMATCH', 'Project ID does not match the directory');
      requireThat(state.activeWriterHost === hostname(), 'WRITER_HOST_MISMATCH', 'Directory belongs to a different writer host');
      requireThat(!initialize, 'PROJECT_EXISTS', 'Project is already initialized');
    } else {
      requireThat(initialize, 'PROJECT_UNINITIALIZED', 'Project has no committed state');
    }
    let closed = false;
    const commit = (expectedVersion, event) => {
      requireThat(!closed, 'WRITER_CLOSED', 'Project writer is closed');
      integer(expectedVersion, 'expected Project version');
      requireThat(expectedVersion === (state?.version ?? 0), 'STALE_VERSION', 'Project version has changed');
      const serialized = canonical(event);
      const next = applyEvent(state, JSON.parse(serialized));
      if (next === state) return structuredClone(state);
      const checksum = hash(previousHash + serialized);
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT INTO events VALUES (?, ?, ?)').run(next.version, serialized, checksum);
        db.prepare(`
          INSERT INTO snapshot VALUES (1, ?, ?)
          ON CONFLICT(id) DO UPDATE SET state = excluded.state, checksum = excluded.checksum
        `).run(canonical(next), checksum);
        db.exec('COMMIT');
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // SQLite can roll a failed transaction back itself. The journal is checked on reopen.
        }
        try { db.close(); } finally { closed = true; lock.close(); }
        throw error;
      }
      state = next;
      previousHash = checksum;
      return structuredClone(state);
    };
    if (!state) commit(0, {
      type: 'initialize', projectId, activeWriterHost: hostname(), goal: initialize.goal, at: initialize.at,
    });
    return {
      load(id) {
        requireThat(!closed, 'WRITER_CLOSED', 'Project writer is closed');
        requireThat(id === projectId, 'PROJECT_MISMATCH', 'Unexpected Project ID');
        return structuredClone(state);
      },
      commit,
      close() {
        if (closed) return;
        closed = true;
        try { db.close(); } finally { lock.close(); }
      },
    };
  } catch (error) {
    try { if (db?.isOpen) db.close(); } finally { if (lock.isOpen) lock.close(); }
    throw error;
  }
}

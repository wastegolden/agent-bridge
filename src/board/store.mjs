import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fail } from '../contracts.mjs';

const harnesses = ['codex', 'claude-code', 'antigravity', 'dsh'];
const states = ['ready', 'running', 'parking', 'parked', 'wake_pending', 'settled', 'unknown'];
const sqlEnum = values => values.map(value => `'${value}'`).join(',');
const observationSchema = `
  CREATE TABLE workers (
    worker_id TEXT PRIMARY KEY,
    tree_id TEXT NOT NULL,
    root_task TEXT NOT NULL,
    principal TEXT NOT NULL,
    parent_worker_id TEXT REFERENCES workers(worker_id),
    owner TEXT NOT NULL,
    harness TEXT NOT NULL CHECK(harness IN (${sqlEnum(harnesses)})),
    attempt_id TEXT,
    control_rev INTEGER NOT NULL CHECK(control_rev >= 0),
    state TEXT NOT NULL CHECK(state IN (${sqlEnum(states)})),
    as_of INTEGER NOT NULL,
    last_host_event_at INTEGER,
    facts TEXT NOT NULL CHECK(json_type(facts)='object')
  ) STRICT;
  CREATE INDEX workers_tree ON workers(principal,tree_id,worker_id);
  CREATE INDEX workers_children ON workers(parent_worker_id,worker_id);
  CREATE TABLE board_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    tree_id TEXT NOT NULL,
    worker_id TEXT NOT NULL REFERENCES workers(worker_id),
    attempt_id TEXT,
    control_rev INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('worker','step','workspace','command','receipt','pin')),
    source_key TEXT NOT NULL,
    UNIQUE(worker_id,source_key)
  ) STRICT;
  CREATE INDEX board_events_tree ON board_events(tree_id,seq);
  CREATE INDEX board_events_worker ON board_events(worker_id,seq);
`;
const unconsumedIndex = 'CREATE INDEX IF NOT EXISTS commands_unconsumed ON commands(owner) WHERE consumed=0;';
const commandSchema = `
  CREATE TABLE commands (
    command_id TEXT PRIMARY KEY, issuer TEXT NOT NULL, caller_worker_id TEXT,
    owner TEXT NOT NULL, root_task TEXT NOT NULL, target TEXT NOT NULL REFERENCES workers(worker_id),
    expected_control_rev INTEGER NOT NULL CHECK(expected_control_rev >= 0), expected_attempt_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('queued','hold','preempt','wake')),
    payload TEXT NOT NULL CHECK(json_type(payload)='object'), created_at INTEGER NOT NULL,
    consumed INTEGER NOT NULL DEFAULT 0 CHECK(consumed IN (0,1))
  ) STRICT;
  CREATE INDEX commands_mailbox ON commands(owner,root_task,target,consumed);
  ${unconsumedIndex}
  CREATE TABLE command_receipts (
    command_id TEXT NOT NULL REFERENCES commands(command_id), n INTEGER NOT NULL CHECK(n >= 1),
    at INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('received','owner_claimed','dispatched',
      'queued_for_boundary','acknowledged','stop_confirmed','artifact_preserved','unsupported','owner_offline','unknown')),
    code TEXT, evidence_ref TEXT, PRIMARY KEY(command_id,n)
  ) STRICT;
  CREATE TABLE session_pins (
    harness TEXT NOT NULL CHECK(harness IN ('codex','claude-code','antigravity','dsh')),
    session_id TEXT NOT NULL, holder TEXT NOT NULL,
    reason TEXT NOT NULL CHECK(reason IN ('parked','dirty_workspace','active_attempt','cleanup_claim','cleaned')),
    at INTEGER NOT NULL, claim TEXT, CHECK((holder='') = (reason IN ('cleanup_claim','cleaned'))),
    PRIMARY KEY(harness,session_id,holder,reason)
  ) STRICT;
  PRAGMA user_version=2;
`;

const requiredFacts = ['parkedReason', 'capabilities', 'lastVerifiableStep', 'workspace', 'pendingCommands', 'missingEvidence'];
const eventKinds = new Set(['worker', 'step', 'workspace', 'command', 'receipt', 'pin']);
const isText = value => typeof value === 'string' && value.length > 0;
const isNullableText = value => value === null || isText(value);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// The same predicate bounds the worker list, its high-water mark, and subsequent pages.
function scopeFilter(principal, treeId, workerIds) {
  if (!isText(principal) || !isText(treeId) ||
      (workerIds !== null && !(Array.isArray(workerIds) && workerIds.every(isText)))) {
    fail('BOARD_ARGS_INVALID', 'Expected principal, treeId and an optional list of worker IDs');
  }
  const predicate = 'w.principal = ? AND w.tree_id = ?';
  if (workerIds === null) return { predicate, params: [principal, treeId] };
  return {
    predicate: predicate + ' AND w.worker_id IN (SELECT value FROM json_each(?))',
    params: [principal, treeId, JSON.stringify(workerIds)],
  };
}

const scopedEvents = 'FROM board_events e JOIN workers w ON w.worker_id = e.worker_id AND w.tree_id = e.tree_id';

/** Synchronous Board observation and command store, backed only by <stateDir>/board.sqlite. */
export class BoardStore {
  #db;
  #now;

  constructor({ stateDir, readOnly = false, now = Date.now }) {
    if (!isText(stateDir) || typeof readOnly !== 'boolean' || typeof now !== 'function') {
      fail('BOARD_ARGS_INVALID', 'Expected stateDir, a boolean readOnly and a clock function');
    }
    this.#now = now;
    try {
      if (!readOnly) mkdirSync(stateDir, { recursive: true });
      this.#db = new DatabaseSync(join(stateDir, 'board.sqlite'), { readOnly });
      this.#db.exec('PRAGMA busy_timeout=5000; PRAGMA cache_size=-1024;');
      if (readOnly) this.#db.exec('PRAGMA query_only=ON');
      else this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;');
      if (this.#db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal') {
        fail('BOARD_UNAVAILABLE', 'Board requires WAL mode');
      }
      // Only a writer takes the migration lock. A WAL reader can open during a write.
      this.#transaction(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE', () => {
        const { user_version: version } = this.#db.prepare('PRAGMA user_version').get();
        if (version === 2) {
          if (!readOnly) {
            this.#db.exec(unconsumedIndex);
            if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('session_pins') WHERE name='claim'").get()) {
              this.#db.exec('ALTER TABLE session_pins ADD COLUMN claim TEXT');
              // Original v2 pinned even a desktop adapter's final unsupported receipt.
              const unsupported = this.#db.prepare(`SELECT w.worker_id,w.harness,w.facts FROM workers w
                JOIN commands c ON c.command_id=json_extract(w.facts,'$.preempt.commandId')
                  AND c.target=w.worker_id AND c.expected_attempt_id=w.attempt_id AND c.action='preempt'
                WHERE json_extract(w.facts,'$.preempt.status')='unsupported'
                  AND (SELECT status FROM command_receipts WHERE command_id=c.command_id ORDER BY n DESC LIMIT 1)='unsupported'`).all();
              for (const w of unsupported) {
                const facts = JSON.parse(w.facts);
                const state = facts.preempt.previousState ?? (facts.parkedReason ? 'parking' : 'running');
                delete facts.preempt;
                this.#db.prepare("DELETE FROM session_pins WHERE harness=? AND holder=? AND reason='dirty_workspace'").run(w.harness,w.worker_id);
                this.#db.prepare('UPDATE workers SET facts=?,state=?,as_of=? WHERE worker_id=?').run(JSON.stringify(facts),state,this.#now(),w.worker_id);
              }
            }
          }
          return;
        }
        if (readOnly && version === 1) return;
        if (!readOnly && version === 1) {
          this.#db.exec(commandSchema);
          return;
        }
        if (!readOnly && version === 0 && !this.#db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' LIMIT 1"
        ).get()) {
          this.#db.exec(observationSchema + commandSchema);
          return;
        }
        fail('BOARD_SCHEMA_UNSUPPORTED', `Unsupported Board schema at user_version=${version}`);
      });
    } catch (cause) {
      this.#db?.close();
      if (cause.code === 'BOARD_SCHEMA_UNSUPPORTED' || cause.code === 'BOARD_UNAVAILABLE') throw cause;
      throw Object.assign(new Error('Could not open board.sqlite', { cause }), { code: 'BOARD_UNAVAILABLE' });
    }
  }

  get db() { return this.#db; }

  writeTransaction(action) {
    return this.#transaction('BEGIN IMMEDIATE', () => action(this.#db, this.#now()));
  }

  #transaction(begin, action) {
    this.#db.exec(begin);
    try {
      const result = action();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Replace the worker observation. Its scope is fixed and its host timestamp only advances. */
  upsertWorker(worker) {
    if (!isObject(worker) || !isObject(worker.facts)) fail('BOARD_ARGS_INVALID', 'Expected a worker with facts');
    const { workerId, treeId, principal, rootTask, parentWorkerId = null, owner, harness,
      attemptId = null, controlRev, state, asOf = this.#now(), lastHostEventAt = null, facts } = worker;
    if (![workerId, treeId, principal, rootTask, owner].every(isText) ||
        !harnesses.includes(harness) || !states.includes(state) ||
        !isNullableText(parentWorkerId) || !isNullableText(attemptId) ||
        !Number.isSafeInteger(controlRev) || controlRev < 0 || !Number.isSafeInteger(asOf) ||
        (lastHostEventAt !== null && !Number.isSafeInteger(lastHostEventAt))) {
      fail('BOARD_ARGS_INVALID', 'Invalid worker identifiers, harness, state, revision or timestamps');
    }
    // Validate the persisted representation (JSON drops undefined properties).
    let json;
    try { json = JSON.stringify(facts); }
    catch { fail('BOARD_ARGS_INVALID', 'Worker facts must be serializable as JSON'); }
    const stored = json && JSON.parse(json);
    if (!isObject(stored) || !requiredFacts.every(key => Object.hasOwn(stored, key)) || !isObject(stored.capabilities)) {
      fail('BOARD_ARGS_INVALID', 'Expected all six Board facts, including a capabilities object');
    }
    this.#transaction('BEGIN IMMEDIATE', () => {
      // The v1 observation writer projects rev 0 and an empty mailbox on every host event.
      // Once this attempt has commands, keep its mailbox and its newest revision.
      const mailbox = this.#db.prepare(`
        SELECT w.control_rev, json_extract(w.facts,'$.pendingCommands') AS pending FROM workers w
        WHERE w.worker_id=? AND w.attempt_id=? AND w.control_rev>0 AND EXISTS (
          SELECT 1 FROM commands c WHERE c.target=w.worker_id AND c.expected_attempt_id=w.attempt_id)
      `).get(workerId, attemptId);
      if (mailbox) json = JSON.stringify({ ...stored, pendingCommands: JSON.parse(mailbox.pending) });
      const result = this.#db.prepare(`
        INSERT INTO workers (worker_id, tree_id, root_task, principal, parent_worker_id, owner, harness,
          attempt_id, control_rev, state, as_of, last_host_event_at, facts) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(worker_id) DO UPDATE SET root_task=excluded.root_task, parent_worker_id=excluded.parent_worker_id,
          owner=excluded.owner, harness=excluded.harness, attempt_id=excluded.attempt_id, control_rev=excluded.control_rev,
          state=excluded.state, as_of=excluded.as_of, facts=excluded.facts,
          last_host_event_at=CASE WHEN workers.last_host_event_at IS NULL THEN excluded.last_host_event_at
            WHEN excluded.last_host_event_at > workers.last_host_event_at THEN excluded.last_host_event_at
            ELSE workers.last_host_event_at END
        WHERE workers.tree_id=excluded.tree_id AND workers.principal=excluded.principal
      `).run(workerId, treeId, rootTask, principal, parentWorkerId, owner, harness, attemptId,
        Math.max(controlRev, mailbox?.control_rev ?? 0), state, asOf, lastHostEventAt, json);
      if (!result.changes) fail('BOARD_SCOPE_DENIED', 'Worker is already bound to another scope');
    });
  }

  /** Append one source observation. Returns true on insertion and false on replay. */
  appendEvent({ treeId, workerId, attemptId = null, controlRev, at = this.#now(), kind, sourceKey }) {
    if (![treeId, workerId, sourceKey].every(isText) || !eventKinds.has(kind) ||
        !Number.isSafeInteger(controlRev) || controlRev < 0 || !Number.isSafeInteger(at) ||
        !isNullableText(attemptId)) {
      fail('BOARD_ARGS_INVALID', 'Invalid Board event');
    }
    const result = this.#db.prepare(`
      INSERT OR IGNORE INTO board_events (tree_id, worker_id, attempt_id, control_rev, at, kind, source_key)
      SELECT tree_id, worker_id, ?, ?, ?, ?, ? FROM workers WHERE tree_id=? AND worker_id=?
    `).run(attemptId, controlRev, at, kind, sourceKey, treeId, workerId);
    if (!result.changes && !this.#db.prepare('SELECT 1 FROM workers WHERE tree_id=? AND worker_id=?').get(treeId, workerId)) {
      fail('BOARD_WORKER_NOT_FOUND', 'Worker not found in tree');
    }
    return result.changes === 1;
  }

  /** Read visible worker facts and the matching event cursor from a single WAL snapshot. */
  getSnapshot({ principal, treeId, workerIds = null }) {
    const { predicate, params } = scopeFilter(principal, treeId, workerIds);
    return this.#transaction('BEGIN', () => {
      const rows = this.#db.prepare(`
        SELECT worker_id AS workerId, tree_id AS treeId, root_task AS rootTask, principal,
          parent_worker_id AS parentWorkerId, owner, harness, attempt_id AS attemptId, control_rev AS controlRev,
          state, as_of AS asOf, last_host_event_at AS lastHostEventAt, facts
        FROM workers w WHERE ${predicate} ORDER BY w.worker_id
      `).all(...params);
      const asOf = this.#now();
      const { cursor } = this.#db.prepare(`SELECT coalesce(max(e.seq), 0) AS cursor ${scopedEvents} WHERE ${predicate}`).get(...params);
      let lastHostEventAt = null;
      const workers = rows.map(row => {
        if (row.lastHostEventAt !== null && (lastHostEventAt === null || row.lastHostEventAt > lastHostEventAt)) {
          lastHostEventAt = row.lastHostEventAt;
        }
        return { ...row, facts: JSON.parse(row.facts) };
      });
      return { boardProtocolVersion: 1, treeId, rootTask: rows[0]?.rootTask ?? null, asOf, lastHostEventAt, cursor, workers };
    });
  }

  /** Read the next ascending page strictly after a scoped snapshot or page cursor. */
  getEvents({ principal, treeId, after = 0, limit = 100, workerIds = null }) {
    if (!Number.isSafeInteger(after) || after < 0) fail('INVALID_CURSOR', 'Expected a nonnegative integer cursor');
    if (!Number.isSafeInteger(limit) || limit < 1) fail('BOARD_ARGS_INVALID', 'Expected a positive integer limit');
    const { predicate, params } = scopeFilter(principal, treeId, workerIds);
    const events = this.#db.prepare(`
      SELECT e.seq, e.tree_id AS treeId, e.worker_id AS workerId, e.attempt_id AS attemptId,
        e.control_rev AS controlRev, e.at, e.kind, e.source_key AS sourceKey
      ${scopedEvents} WHERE ${predicate} AND e.seq > ? ORDER BY e.seq LIMIT ?
    `).all(...params, after, BigInt(limit) + 1n).map(row => ({ ...row }));
    const hasMore = events.length > limit;
    if (hasMore) events.pop();
    return { events, nextAfter: events.at(-1)?.seq ?? after, hasMore };
  }

  /** Look up capabilities within the caller's tree and principal. */
  getWorkerCapabilities({ principal, treeId, workerId }) {
    if (![principal, treeId, workerId].every(isText)) fail('BOARD_ARGS_INVALID', 'Expected principal, treeId and workerId');
    const row = this.#db.prepare('SELECT facts FROM workers WHERE principal=? AND tree_id=? AND worker_id=?')
      .get(principal, treeId, workerId);
    if (!row) fail('BOARD_WORKER_NOT_FOUND', 'Worker not found in scope');
    return JSON.parse(row.facts).capabilities;
  }

  /** Release this SQLite connection. */
  close() { this.#db.close(); }
}

export const openBoardStore = options => new BoardStore(options);

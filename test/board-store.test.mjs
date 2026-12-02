import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BoardStore, openBoardStore } from '../src/board/store.mjs';
import { makeTestDir } from './helpers/test-root.mjs';

const scope = { principal: 'alice', treeId: 'tree' };
const worker = {
  ...scope, workerId: 'root', rootTask: 'task-1', owner: 'alice', harness: 'codex',
  controlRev: 0, state: 'ready', asOf: 10, lastHostEventAt: 7,
  facts: { parkedReason: null, capabilities: { observe: true }, lastVerifiableStep: null,
    workspace: null, pendingCommands: [], missingEvidence: [] },
};
const event = { treeId: scope.treeId, workerId: 'root', attemptId: null, controlRev: 0,
  at: 10, kind: 'worker', sourceKey: 'host/1' };

function fixture(t) {
  const stateDir = makeTestDir('board-store');
  const dbPath = join(stateDir, 'board.sqlite');
  const connections = [];
  t.after(() => {
    for (const db of connections.reverse()) db.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  return {
    stateDir, dbPath,
    open(options) {
      const store = openBoardStore({ stateDir, ...options });
      connections.push(store);
      return store;
    },
    inspect() {
      const db = new DatabaseSync(dbPath);
      connections.push(db);
      return db;
    },
  };
}

test('initializes the STRICT v2 tables, indexes and foreign keys in board.sqlite', t => {
  const f = fixture(t);
  const store = f.open();
  assert.ok(store instanceof BoardStore);
  store.upsertWorker(worker);
  store.upsertWorker({ ...worker, workerId: 'child', parentWorkerId: 'root' });
  store.appendEvent(event);
  const db = f.inspect();
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.deepEqual(db.prepare("SELECT name FROM pragma_table_list WHERE strict=1 ORDER BY name").all()
    .map(r => r.name), ['board_events', 'command_receipts', 'commands', 'session_pins', 'workers']);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL ORDER BY name").all()
    .map(r => r.name), ['board_events_tree', 'board_events_worker', 'commands_mailbox', 'commands_unconsumed', 'workers_children', 'workers_tree']);
  assert.throws(() => store.upsertWorker({ ...worker, parentWorkerId: 'absent' }), /FOREIGN KEY/);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.ok(readdirSync(f.stateDir).every(name => /^board\.sqlite(?:-wal|-shm)?$/.test(name)));
});

test('requires all six stored facts and keeps the latest non-null host timestamp', t => {
  const store = fixture(t).open({ now: () => 99 });
  store.upsertWorker({ ...worker, lastHostEventAt: null });
  for (const [incoming, expected] of [[7, 7], [4, 7], [null, 7], [11, 11]]) {
    store.upsertWorker({ ...worker, state: 'running', asOf: undefined, lastHostEventAt: incoming });
    const snapshot = store.getSnapshot(scope);
    assert.equal(snapshot.lastHostEventAt, expected);
    assert.equal(snapshot.workers[0].lastHostEventAt, expected);
    assert.equal(snapshot.workers[0].asOf, 99);
    assert.equal(snapshot.workers[0].state, 'running');
  }
  for (const key of Object.keys(worker.facts)) {
    assert.throws(() => store.upsertWorker({ ...worker, facts: { ...worker.facts, [key]: undefined } }),
      { code: 'BOARD_ARGS_INVALID' });
  }
  for (const invalid of [{ harness: 'other' }, { state: 'missing' }, { asOf: '10' }, { controlRev: -1 }]) {
    assert.throws(() => store.upsertWorker({ ...worker, ...invalid }), { code: 'BOARD_ARGS_INVALID' });
  }
  assert.deepEqual(store.getWorkerCapabilities({ ...scope, workerId: 'root' }), worker.facts.capabilities);
});

test('deduplicates per worker and paginates only events in the selected scope', t => {
  const store = fixture(t).open({ now: () => 50 });
  for (const extra of [{}, { workerId: 'child' }, { workerId: 'other-p', principal: 'bob' },
    { workerId: 'other-t', treeId: 'elsewhere' }]) store.upsertWorker({ ...worker, ...extra });
  assert.equal(store.appendEvent(event), true);
  assert.equal(store.appendEvent({ ...event, kind: 'pin', at: 100 }), false);
  for (const workerId of ['other-p', 'child', 'other-t']) {
    assert.equal(store.appendEvent({ ...event, workerId, treeId: workerId === 'other-t' ? 'elsewhere' : 'tree' }), true);
  }
  assert.equal(store.appendEvent({ ...event, sourceKey: 'host/2', kind: 'step' }), true);
  assert.throws(() => store.appendEvent({ ...event, workerId: 'other-t' }), { code: 'BOARD_WORKER_NOT_FOUND' });

  const first = store.getEvents({ ...scope, limit: 2 });
  assert.deepEqual(first.events.map(e => e.workerId), ['root', 'child']);
  assert.deepEqual(first.events[0], { seq: 1, ...event });
  assert.equal(first.hasMore, true);
  assert.equal(first.nextAfter, first.events[1].seq);
  const second = store.getEvents({ ...scope, after: first.nextAfter, limit: 1 });
  assert.deepEqual(second.events.map(e => e.sourceKey), ['host/2']);
  assert.equal(second.hasMore, false);
  assert.equal(store.getSnapshot(scope).cursor, second.nextAfter);
  assert.deepEqual(store.getEvents({ ...scope, after: second.nextAfter }),
    { events: [], nextAfter: second.nextAfter, hasMore: false });

  const childScope = { ...scope, workerIds: ['child', 'other-p', 'other-t'] };
  const snapshot = store.getSnapshot(childScope);
  assert.deepEqual(snapshot.workers.map(w => w.workerId), ['child']);
  assert.equal(snapshot.cursor, first.nextAfter);
  assert.deepEqual(store.getEvents(childScope).events, [first.events[1]]);
  assert.deepEqual(store.getSnapshot({ ...scope, workerIds: [] }), {
    boardProtocolVersion: 1, treeId: 'tree', rootTask: null, asOf: 50,
    lastHostEventAt: null, cursor: 0, workers: [],
  });
  for (const workerId of ['other-p', 'other-t', 'missing']) {
    assert.throws(() => store.getWorkerCapabilities({ ...scope, workerId }), { code: 'BOARD_WORKER_NOT_FOUND' });
  }
  assert.throws(() => store.upsertWorker({ ...worker, principal: 'bob' }), { code: 'BOARD_SCOPE_DENIED' });
  assert.throws(() => store.getEvents({ ...scope, after: -1 }), { code: 'INVALID_CURSOR' });
  assert.throws(() => store.getEvents({ ...scope, limit: 0 }), { code: 'BOARD_ARGS_INVALID' });
});

test('a read-only WAL snapshot keeps its cursor when another connection commits during the read', t => {
  const f = fixture(t);
  const writer = f.open();
  writer.upsertWorker(worker);
  writer.appendEvent(event);
  const db = f.inspect();
  db.exec('BEGIN IMMEDIATE');
  db.prepare('UPDATE workers SET state=?, last_host_event_at=? WHERE worker_id=?').run('running', 12, 'root');
  db.prepare('INSERT INTO board_events (tree_id,worker_id,control_rev,at,kind,source_key) VALUES (?,?,?,?,?,?)')
    .run('tree', 'root', 0, 12, 'step', 'host/2');
  const reader = f.open({ readOnly: true, now: () => {
    // Commit between the store's worker SELECT and cursor SELECT, with no timing dependency.
    if (db.isTransaction) db.exec('COMMIT');
    return 20;
  } });
  const before = reader.getSnapshot(scope);
  assert.deepEqual(before, {
    boardProtocolVersion: 1, treeId: scope.treeId, rootTask: 'task-1', asOf: 20,
    lastHostEventAt: 7, cursor: 1, workers: [{ ...worker, parentWorkerId: null, attemptId: null }],
  });
  const after = reader.getSnapshot(scope);
  assert.equal(after.workers[0].state, 'running');
  assert.equal(after.lastHostEventAt, 12);
  assert.equal(after.cursor, 2);
  assert.deepEqual(reader.getEvents({ ...scope, after: before.cursor }).events.map(e => e.seq), [after.cursor]);
  assert.throws(() => reader.appendEvent({ ...event, sourceKey: 'forbidden' }), /readonly/i);
});

test('read-only open fails closed for missing and non-WAL databases', t => {
  const f = fixture(t);
  assert.throws(() => f.open({ readOnly: true }), { code: 'BOARD_UNAVAILABLE' });
  assert.equal(existsSync(f.dbPath), false);
  const db = f.inspect();
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA user_version=1');
  assert.throws(() => f.open({ readOnly: true }), { code: 'BOARD_UNAVAILABLE' });
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
});

test('accepts compatible v2 readers and refuses unknown versions and nonempty v0', t => {
  const f = fixture(t);
  f.open().upsertWorker(worker);
  const db = f.inspect();
  db.exec('PRAGMA user_version=2');
  assert.deepEqual(f.open({ readOnly: true }).getWorkerCapabilities({ ...scope, workerId: 'root' }), worker.facts.capabilities);
  assert.deepEqual(f.open().getWorkerCapabilities({ ...scope, workerId: 'root' }), worker.facts.capabilities);
  for (const version of [3, 0]) {
    db.exec(`PRAGMA user_version=${version}`);
    for (const readOnly of [true, false]) assert.throws(() => f.open({ readOnly }), { code: 'BOARD_SCHEMA_UNSUPPORTED' });
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, version);
    assert.equal(db.prepare('SELECT count(*) AS n FROM workers').get().n, 1);
  }
});

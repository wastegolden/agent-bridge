import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BoardStore } from '../src/board/store.mjs';
import {
  acquireSessionPin, appendCommandReceipt, claimCommandsForOwner, COMMAND_CLAIM_LIMIT, finishSessionCleanup, getCommandReceipt,
  isSessionPinned, markOwnerOffline, releaseSessionPin, submitCommand, tryClaimSessionCleanup,
} from '../src/board/commands.mjs';
import { makeTestDir } from './helpers/test-root.mjs';

const scope = { principal: 'alice', treeId: 'tree-A' };
const worker = { ...scope, workerId: 'worker', owner: 'owner-a', rootTask: 'root', harness: 'codex',
  attemptId: 'attempt-1', controlRev: 0, state: 'running',
  facts: { parkedReason: null, capabilities: { supportedActions: ['queued', 'preempt', 'hold', 'wake'] },
    lastVerifiableStep: null, workspace: null, pendingCommands: [], missingEvidence: [] } };
const command = { ...scope, commandId: 'c1', issuer: 'issuer-a', callerWorkerId: 'caller',
  targetWorkerId: worker.workerId, expectedControlRev: 0, expectedAttemptId: worker.attemptId,
  action: 'queued', payload: { text: 'hello' } };

function fixture(t) {
  const stateDir = makeTestDir('board-commands');
  const connections = [];
  t.after(() => {
    for (const db of connections.reverse()) db.close();
    rmSync(stateDir, { recursive: true, force: true });
  });
  return {
    open(readOnly = false) {
      const store = new BoardStore({ stateDir, readOnly, now: () => 50 });
      connections.push(store);
      return store;
    },
    inspect() {
      const db = new DatabaseSync(join(stateDir, 'board.sqlite'));
      connections.push(db);
      return db;
    },
  };
}

test('new and migrated v2 databases preserve observations, cursors and referential integrity', t => {
  const f = fixture(t);
  const store = f.open();
  const db = f.inspect();
  const tables = () => db.prepare('SELECT name FROM pragma_table_list WHERE strict=1 ORDER BY name')
    .all().map(row => row.name);
  const expected = ['board_events', 'command_receipts', 'commands', 'session_pins', 'workers'];
  assert.deepEqual(tables(), expected);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.match(db.prepare("SELECT sql FROM sqlite_schema WHERE name='commands_unconsumed'").get().sql, /WHERE consumed=0/i);
  db.exec('DROP INDEX commands_unconsumed; ALTER TABLE session_pins DROP COLUMN claim');
  f.open(true);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='commands_unconsumed'").get(), undefined);
  f.open();
  assert.equal(db.prepare("SELECT partial FROM pragma_index_list('commands') WHERE name='commands_unconsumed'").get().partial, 1);
  assert.equal(db.prepare("SELECT name FROM pragma_table_info('session_pins') WHERE name='claim'").get().name, 'claim');
  store.upsertWorker(worker);
  store.appendEvent({ treeId: scope.treeId, workerId: worker.workerId, controlRev: 0,
    attemptId: worker.attemptId, kind: 'worker', sourceKey: 'host/1' });
  const before = store.getSnapshot(scope);
  // Reconstruct the v1 on-disk layout with its existing worker, event and indexes.
  db.exec('DROP TABLE command_receipts; DROP TABLE commands; DROP TABLE session_pins; PRAGMA user_version=1');
  assert.deepEqual(f.open(true).getSnapshot(scope), before);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
  assert.deepEqual(tables(), ['board_events', 'workers']);
  const migrated = f.open();
  assert.deepEqual(migrated.getSnapshot(scope), before);
  assert.deepEqual(tables(), expected);
  assert.deepEqual(db.prepare("PRAGMA index_info('commands_mailbox')").all().map(row => row.name),
    ['owner', 'root_task', 'target', 'consumed']);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  submitCommand(migrated, command);
  assert.deepEqual(getCommandReceipt(f.open(true), command), getCommandReceipt(f.open(), command));
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  for (const version of [0, 3]) {
    db.exec('PRAGMA user_version=' + version);
    for (const readOnly of [true, false]) assert.throws(() => f.open(readOnly), { code: 'BOARD_SCHEMA_UNSUPPORTED' });
  }
});

test('replay survives a new attempt and enforces issuer, caller, fields and scope', t => {
  const store = fixture(t).open();
  store.upsertWorker(worker);
  const received = submitCommand(store, command);
  assert.deepEqual(received, { commandId: 'c1', targetWorkerId: 'worker', expectedAttemptId: 'attempt-1',
    receipts: [{ n: 1, at: 50, status: 'received', code: null, evidenceRef: null }] });
  store.upsertWorker({ ...worker, state: 'parking' });
  const [row] = store.getSnapshot(scope).workers;
  assert.deepEqual([row.controlRev, row.state, row.facts.pendingCommands], [1, 'parking', ['c1']]);
  store.upsertWorker({ ...worker, attemptId: 'attempt-2' });
  assert.deepEqual(submitCommand(store, command), received);
  assert.equal(store.getEvents(scope).events.length, 1);
  for (const change of [{ callerWorkerId: null }, { expectedControlRev: 1 }, { action: 'hold', payload: {} },
    { expectedAttemptId: 'attempt-2' }, { payload: { text: 'changed' } }, { principal: 'other' },
    { treeId: 'other' }, { targetWorkerId: 'other' }]) {
    assert.throws(() => submitCommand(store, { ...command, ...change }), { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  }
  assert.throws(() => submitCommand(store, { ...command, issuer: 'other' }), { code: 'BOARD_COMMAND_NOT_FOUND', status: 404 });
  for (const change of [{ issuer: 'other' }, { principal: 'other' }, { treeId: 'other' }, { commandId: 'absent' }]) {
    assert.throws(() => getCommandReceipt(store, { ...command, ...change }), { code: 'BOARD_COMMAND_NOT_FOUND', status: 404 });
  }
  assert.deepEqual(getCommandReceipt(store, command), received);
});

test('validates payload byte length, attempt, revision, scope, capability and state before insertion', t => {
  const store = fixture(t).open();
  store.upsertWorker(worker);
  for (const [change, code, status] of [
    [{ expectedAttemptId: 'older', expectedControlRev: 10 }, 'STALE_ATTEMPT', 409],
    [{ expectedControlRev: 10 }, 'STALE_CONTROL_REV', 409],
    [{ action: 'wake', payload: {} }, 'INVALID_STATE', 409],
    [{ principal: 'other' }, 'BOARD_WORKER_NOT_FOUND', 404],
    [{ treeId: 'other' }, 'BOARD_WORKER_NOT_FOUND', 404],
    [{ targetWorkerId: 'missing' }, 'BOARD_WORKER_NOT_FOUND', 404],
  ]) assert.throws(() => submitCommand(store, { ...command, ...change }), { code, status });
  store.upsertWorker({ ...worker, facts: { ...worker.facts, capabilities: {} } });
  assert.throws(() => submitCommand(store, command), { code: 'ACTION_UNSUPPORTED', status: 409 });
  store.upsertWorker(worker);
  for (const payload of [null, [], {}, { text: '' }, { text: 1 }, { text: 'hi', x: 1 }, { text: '😀'.repeat(2048) + 'a' }]) {
    assert.throws(() => submitCommand(store, { ...command, payload }), { code: 'BOARD_ARGS_INVALID' });
  }
  for (const action of ['hold', 'preempt', 'wake', 'invalid']) {
    assert.throws(() => submitCommand(store, { ...command, action }), { code: 'BOARD_ARGS_INVALID' });
  }
  assert.equal(store.getSnapshot(scope).cursor, 0);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM commands').get().n, 0);
  submitCommand(store, { ...command, payload: { text: '😀'.repeat(2048) } });
});

test('queued, hold, preempt and wake follow the worker state transition matrix', t => {
  const store = fixture(t).open();
  const actions = { ready: ['queued', 'hold'], running: ['queued', 'hold', 'preempt'],
    parking: ['preempt'], parked: ['wake'], wake_pending: [], settled: [], unknown: [] };
  for (const [state, allowed] of Object.entries(actions)) {
    for (const action of worker.facts.capabilities.supportedActions) {
      const targetWorkerId = state + '-' + action;
      store.upsertWorker({ ...worker, workerId: targetWorkerId, state });
      const submit = () => submitCommand(store, { ...command, commandId: targetWorkerId, targetWorkerId,
        action, payload: action === 'queued' ? command.payload : {} });
      if (allowed.includes(action)) assert.equal(submit().receipts[0].status, 'received');
      else assert.throws(submit, { code: 'INVALID_STATE', status: 409 });
    }
  }
});

test('FIFO claims respect owner, root and limit, and receipts remove only their own pending ID', t => {
  const f = fixture(t), store = f.open(), other = f.open();
  for (const more of [{}, { workerId: 'b', owner: 'owner-b' }, { workerId: 'a2', rootTask: 'root-2' }]) {
    store.upsertWorker({ ...worker, ...more });
  }
  for (const [commandId, targetWorkerId, expectedControlRev] of [
    ['z', 'worker', 0], ['b1', 'b', 0], ['x', 'a2', 0], ['a', 'worker', 1],
  ]) submitCommand(store, { ...command, commandId, targetWorkerId, expectedControlRev });
  const [first] = claimCommandsForOwner(other, { owner: 'owner-a', limit: 1 });
  assert.deepEqual([first.commandId, first.payload, first.expectedAttemptId], ['z', command.payload, worker.attemptId]);
  const claim = (owner, rootTask) => claimCommandsForOwner(store, { owner, rootTask }).map(c => c.commandId);
  assert.deepEqual(claim('owner-a', 'root'), ['a']);
  assert.deepEqual(claim('owner-a'), ['x']);
  assert.deepEqual(claim('owner-b'), ['b1']);
  assert.deepEqual(claim('owner-a'), []);
  assert.equal(markOwnerOffline(store, { commandId: 'z', expectedOwner: 'owner-a' }), false);
  const receipt = appendCommandReceipt(store, { commandId: 'a', status: 'acknowledged',
    code: 'OK', evidenceRef: 'host/7', removePending: true });
  assert.deepEqual(receipt.receipts.map(r => [r.n, r.status]), [[1, 'received'], [2, 'owner_claimed'], [3, 'acknowledged']]);
  assert.deepEqual(receipt.receipts[2], { n: 3, at: 50, status: 'acknowledged', code: 'OK', evidenceRef: 'host/7' });
  assert.deepEqual(submitCommand(other, { ...command, commandId: 'a', expectedControlRev: 1 }), receipt);
  const [row] = store.getSnapshot({ ...scope, workerIds: ['worker'] }).workers;
  assert.deepEqual([row.controlRev, row.facts.pendingCommands], [2, ['z']]);
  const events = store.getEvents({ ...scope, workerIds: ['worker'] }).events;
  assert.deepEqual(events.map(e => e.kind), ['command', 'command', 'receipt', 'receipt', 'receipt']);
});

test('offline marking consumes only an unclaimed command for the expected owner', t => {
  const store = fixture(t).open();
  store.upsertWorker(worker);
  submitCommand(store, command);
  const offline = expectedOwner => markOwnerOffline(store, { commandId: command.commandId, expectedOwner });
  assert.equal(offline('owner-b'), false);
  assert.equal(offline('owner-a'), true);
  assert.equal(offline('owner-a'), false);
  assert.deepEqual(claimCommandsForOwner(store, { owner: 'owner-a' }), []);
  assert.deepEqual(getCommandReceipt(store, command).receipts.map(r => r.status), ['received', 'owner_offline']);
  assert.deepEqual(store.getSnapshot(scope).workers[0].facts.pendingCommands, []);
  assert.deepEqual(store.getEvents(scope).events.map(e => e.kind), ['command', 'receipt']);
});

test('a large requested batch cannot claim beyond the mailbox cap', t => {
  const store = fixture(t).open();
  store.upsertWorker(worker);
  for (let i = 0; i < COMMAND_CLAIM_LIMIT + 2; i++) {
    submitCommand(store, { ...command, commandId: String(i), expectedControlRev: i });
  }
  const first = claimCommandsForOwner(store, { owner: worker.owner, limit: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(first.map(c => c.commandId), Array.from({ length: COMMAND_CLAIM_LIMIT }, (_, i) => String(i)));
  assert.equal(claimCommandsForOwner(store, { owner: worker.owner }).length, 2);
});

test('an event write failure rolls back mailbox, revision, receipts and pending IDs', t => {
  const store = fixture(t).open();
  store.upsertWorker(worker);
  store.db.exec("CREATE TEMP TRIGGER fail_event BEFORE INSERT ON board_events BEGIN SELECT raise(ABORT,'fixture'); END;");
  assert.throws(() => submitCommand(store, command), /fixture/);
  assert.throws(() => getCommandReceipt(store, command), { code: 'BOARD_COMMAND_NOT_FOUND' });
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM command_receipts').get().n, 0);
  assert.deepEqual(store.getSnapshot(scope).workers[0].facts.pendingCommands, []);
  store.db.exec('DROP TRIGGER fail_event');
  submitCommand(store, command);
});

test('session holder pins and cleanup claims exclude one another across connections', t => {
  const f = fixture(t), a = f.open(), b = f.open();
  const session = { harness: 'codex', sessionId: 's' };
  const parked = { ...session, holder: 'a', reason: 'parked' };
  const dirty = { ...session, holder: 'b', reason: 'dirty_workspace' };
  acquireSessionPin(a, parked);
  acquireSessionPin(b, parked);
  acquireSessionPin(b, dirty);
  assert.equal(isSessionPinned(a, session), true);
  assert.deepEqual(tryClaimSessionCleanup(b, session), { claimed: false, reasons: ['dirty_workspace', 'parked'] });
  releaseSessionPin(a, parked);
  assert.deepEqual(tryClaimSessionCleanup(a, session), { claimed: false, reasons: ['dirty_workspace'] });
  releaseSessionPin(b, dirty);
  assert.equal(isSessionPinned(b, session), false);
  assert.deepEqual(tryClaimSessionCleanup(a, session), { claimed: true, reasons: [] });
  assert.deepEqual(tryClaimSessionCleanup(b, session), { claimed: false, reasons: ['cleanup_claim'] });
  assert.throws(() => acquireSessionPin(b, dirty), { code: 'SESSION_CLEANUP_CLAIMED', status: 409 });
  assert.throws(() => releaseSessionPin(b, { ...session, holder: '', reason: 'cleanup_claim' }), { code: 'BOARD_ARGS_INVALID' });
  finishSessionCleanup(a, { ...session, cleaned: false });
  assert.equal(tryClaimSessionCleanup(b, session).claimed, true);
  finishSessionCleanup(b, { ...session, cleaned: true });
  assert.deepEqual(tryClaimSessionCleanup(a, session), { claimed: false, reasons: ['cleaned'] });
  assert.throws(() => acquireSessionPin(a, parked), { code: 'SESSION_CLEANUP_CLAIMED', status: 409 });
  acquireSessionPin(a, { ...parked, harness: 'dsh' });
  assert.equal(isSessionPinned(a, { ...session, harness: 'dsh' }), true);
});

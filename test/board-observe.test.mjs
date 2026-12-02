import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { observeDshEvents, sampleWorkspace } from '../src/board/observe.mjs';
import { BoardStore } from '../src/board/store.mjs';
import { normalizePeerConfig } from '../src/peer/config.mjs';
import { createPeerJobs } from '../src/peer/jobs.mjs';
import { applyLineage } from '../src/peer/lineage.mjs';
import { createPeerServer } from '../src/peer/server.mjs';
import { TaskStore } from '../src/store.mjs';
import { makeTestDir } from './helpers/test-root.mjs';

function fixture(t) {
  const dir = makeTestDir('board-observe');
  const cwd = path.join(dir, 'work');
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Board Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'commit.gpgSign', 'false');
  const write = (file, content) => writeFileSync(path.join(cwd, file), content);
  write('tracked', 'base');
  git('add', 'tracked');
  git('commit', '-qm', 'baseline');
  const config = normalizePeerConfig({ schemaVersion: 1, stateDir: path.join(dir, 'state'),
    peers: { codex: { executable: process.execPath, threadSection: null },
      'claude-code': { executable: process.execPath }, antigravity: { executable: process.execPath } } });
  const children = [], servers = [];
  let writes = 0;
  function server(self = 'codex', ancestor = null, options = {}) {
    const principal = options.principal ?? 'alice';
    const env = { AGENT_BRIDGE_SELF: self, ...options.env };
    const index = servers.length;
    const srv = createPeerServer({ config: options.config ?? config, env, startSweepTimer: false, logger() {},
      fetchImpl: options.fetchImpl,
      resolveLineage: options.resolveLineage ?? (async () => applyLineage(env, ancestor)),
      bridgeClient: { controllerIdentity: async () => ({ self: principal }),
        prepareDelegateCredential: async () => ({ principal: { id: principal }, token: 'fixture' }) },
      jobsFactory: spec => createPeerJobs({ ...spec, lineage: false, logger: options.jobLogger,
        ownerPid: options.ownerPid, onProgress(record) {
          options.beforeProject?.(record);
          return spec.onProgress(record);
        },
        ownerStartedAt: Math.round(Date.now() - process.uptime() * 1000) - index * 10,
        processStartTime: async () => null,
        spawnImpl() {
          const child = new EventEmitter();
          child.pid = process.pid;
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.stdin = new Writable({ write(chunk, encoding, callback) { writes++; callback(); } });
          children.push(child);
          return child;
        }, killTree: async () => ({ ok: true }) }) });
    servers.push(srv);
    return srv;
  }
  const finish = child => {
    if (child.finished) return;
    child.finished = true;
    child.stdout.end();
    child.stderr.end();
    child.emit('close', 0, null);
  };
  t.after(async () => {
    for (const child of children) finish(child);
    for (const srv of servers.reverse()) await srv.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { config, git, write, cwd, server, children, finish, writes: () => writes,
    async ask(srv, target, mode = 'review') {
      return (await srv.call('peer_ask', { cwd, target, mode, prompt: 'fixture', waitMs: 0 })).job;
    } };
}

async function until(read, predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await delay(20);
  } while (Date.now() < deadline);
  assert.fail('Observation did not arrive: ' + JSON.stringify(value));
}

test('active Claude polling writes no stdin and dispatches no new model', async t => {
  const f = fixture(t), srv = f.server();
  const job = await f.ask(srv, 'claude-code');
  const child = f.children[0];
  assert.ok(child.stdin.writableEnded);
  const before = [f.writes(), f.children.length];
  let endCalls = 0;
  child.stdin.on('error', assert.fail);
  child.stdin.end = child.stdin.write = () => { endCalls++; };
  child.stderr.write('working');
  const status = async () => (await srv.call('board_status', { workerIds: [job.jobId] })).workers[0];
  const row = await until(status, w => w.facts.stderrBytes === 7);
  assert.equal(row.state, 'running');
  assert.equal(row.facts.pidAlive, true);
  assert.ok(row.facts.elapsedMs >= 0);
  assert.equal(row.facts.liveSteps, false);
  assert.equal(row.facts.workspace.stagedCount, 0);
  child.stderr.write('...');
  await until(status, w => w.facts.stderrBytes === 10);
  const polled = await Promise.all(Array.from({ length: 48 }, status));
  assert.ok(polled.every(w => w.state === 'running' && w.facts.lastVerifiableStep === null));
  assert.deepEqual([f.writes(), f.children.length], before);
  assert.deepEqual(before, [1, 1]);
  assert.equal(endCalls, 0);
});

test('Git counts committed files, staged, unstaged and untracked paths, and flags ambiguous authorship', async t => {
  const f = fixture(t), srv = f.server();
  const first = await f.ask(srv, 'claude-code');
  const base = f.git('rev-parse', 'HEAD');
  f.write('one', '1');
  f.write('two', '2');
  f.git('add', 'one', 'two');
  f.git('commit', '-qm', 'two files in one commit');
  f.write('staged', '3');
  f.git('add', 'staged');
  f.write('tracked', '4');
  f.write('untracked', '5');
  const status = async id => (await srv.call('board_status', { workerIds: [id] })).workers[0].facts;
  assert.deepEqual((await status(first.jobId)).workspace, { cwd: f.cwd, baseCommit: base,
    headCommit: f.git('rev-parse', 'HEAD'), committedCount: 2, stagedCount: 1, unstagedCount: 1,
    untrackedCount: 1, sharedCwdUnknownAuthor: false });
  assert.equal((await sampleWorkspace(f.cwd)).sharedCwdUnknownAuthor, true);
  const second = await f.ask(srv, 'antigravity');
  for (const job of [first, second]) {
    const facts = await status(job.jobId);
    assert.equal(facts.workspace.sharedCwdUnknownAuthor, true);
    assert.ok(facts.missingEvidence.includes('authorship'));
  }
});

test('settled workspace evidence stays frozen after later edits in the same directory', async t => {
  const f = fixture(t), srv = f.server();
  const job = await f.ask(srv, 'antigravity');
  f.write('tracked', 'edited during attempt');
  const child = f.children[0];
  child.stdout.write('{"event":"result","result":{"response":"finished","status":"SUCCESS"}}\n');
  f.finish(child);
  const status = async () => (await srv.call('board_status', { workerIds: [job.jobId] })).workers[0];
  const terminal = await until(status, row => row.state === 'settled');
  assert.equal(terminal.facts.workspace.unstagedCount, 1);
  assert.equal(terminal.facts.workspace.untrackedCount, 0);
  f.write('after-settlement', 'another writer');
  f.git('add', 'tracked');
  const later = await status();
  assert.deepEqual(later.facts.workspace, terminal.facts.workspace);
  assert.deepEqual(later.facts.missingEvidence, terminal.facts.missingEvidence);
});

test('Codex frames persist the live session, tool exit and separate worker claim', async t => {
  const f = fixture(t), srv = f.server('antigravity');
  const job = await f.ask(srv, 'codex'), out = f.children[0].stdout;
  out.write('invalid line\n{"type":"thread.st');
  out.write('arted","thread_id":"thread-live"}\n');
  const disk = () => JSON.parse(readFileSync(path.join(f.config.stateDir, 'jobs', job.jobId, 'job.json')));
  await until(disk, r => r.status === 'running' && r.sessionId === 'thread-live');
  const tool = { id: 'cmd-1', type: 'command_execution', command: 'git status' };
  const frame = (type, item) => out.write(JSON.stringify({ type, item }) + '\n');
  const current = async () => (await srv.call('peer_check', { jobId: job.jobId })).job;
  frame('item.started', tool);
  assert.equal((await current()).lastVerifiableStep.kind, 'tool_started');
  frame('item.completed', { ...tool, exit_code: 9 });
  const step = (await current()).lastVerifiableStep;
  assert.deepEqual([step.kind, step.exitCode], ['tool_finished', 9]);
  const beforeClaim = await until(() => srv.call('board_events'),
    page => page.events.some(event => event.kind === 'step' && event.sourceKey === 'frame/3'));
  frame('item.completed', { type: 'agent_message', text: 'all passed' });
  const row = await until(async () => (await srv.call('board_status')).workers[0], w => w.facts.workerClaim);
  assert.deepEqual(row.facts.lastVerifiableStep, step);
  assert.equal(row.facts.workerClaim.text, 'all passed');
  assert.equal(row.facts.stdoutBytes, (await current()).stdoutBytes);
  const { events } = await srv.call('board_events', { after: beforeClaim.nextAfter });
  assert.ok(events.length > 0);
  assert.equal(events.some(event => event.kind === 'step'), false);
});

test('Antigravity init is durable before settlement and result prose stays a claim', async t => {
  const f = fixture(t), srv = f.server();
  const job = await f.ask(srv, 'antigravity'), child = f.children[0];
  const send = value => child.stdout.write(JSON.stringify(value) + '\n');
  send({ event: 'init', conversation_id: 'agy-live' });
  const disk = () => JSON.parse(readFileSync(path.join(f.config.stateDir, 'jobs', job.jobId, 'job.json')));
  await until(disk, r => r.sessionId === 'agy-live' && r.status === 'running');
  send({ event: 'step_update', step_update: { step_index: 3, state: 'DONE' } });
  assert.equal((await srv.call('peer_check', { jobId: job.jobId })).job.lastVerifiableStep.stepIndex, 3);
  send({ event: 'result', result: { response: 'done', status: 'SUCCESS' } });
  f.finish(child);
  await until(disk, r => r.status === 'completed');
  const row = (await srv.call('board_status')).workers[0];
  assert.equal(row.state, 'settled');
  assert.equal(row.facts.lastVerifiableStep.event, 'result');
  assert.equal(row.facts.workerClaim.text, 'done');
});

test('DSH reads real TaskStore events after an exclusive cursor including ignored frames', t => {
  const dir = makeTestDir('board-dsh');
  const store = new TaskStore({ directory: dir, ownerId: 'fixture' });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { task } = store.submit({ revision: 1, idempotencyKey: 'board', dependencies: [] },
    { submittedBy: 'alice', via: null });
  const types = ['attempt/claimed', 'tool/start', 'assistant/message', 'tool/end', 'task/settled'];
  for (const type of types) store.event(task.id, { type, attemptId: task.attemptId, name: 'read' });
  const first = observeDshEvents(store, task.id, { limit: 4 });
  assert.deepEqual(first.steps.map(s => s.kind), ['checkpoint', 'tool_started']);
  assert.ok(first.nextAfter > first.steps.at(-1).seq);
  const second = observeDshEvents(store, task.id, { after: first.nextAfter });
  assert.deepEqual(second.steps.map(s => s.event), types.slice(3));
  assert.deepEqual(observeDshEvents(store, task.id, { after: second.nextAfter }), { steps: [], nextAfter: second.nextAfter });
});

test('stdio Board polls bound DSH tasks through zero-wait bridge_check and advances the cursor', async t => {
  const f = fixture(t), requests = [];
  let taskOwner = 'alice';
  const srv = f.server('codex', null, { config: { ...f.config, bridge: { url: 'http://localhost:3080/mcp' } },
    env: { DSH_MCP_TOKEN: 'fixture-only' },
    fetchImpl: async (url, options) => {
      const { params } = JSON.parse(options.body);
      requests.push(params);
      return Response.json({ result: { structuredContent: { task: { id: 'bound-task', submittedBy: taskOwner },
        events: params.arguments.after ? [] : [{ type: 'tool/start', timestamp: 42, seq: 7, name: 'read' }] } } });
    } });
  const { treeId } = await srv.call('board_status');
  const board = new BoardStore({ stateDir: f.config.stateDir });
  board.upsertWorker({ treeId, principal: 'alice', rootTask: treeId, workerId: 'bound', owner: 'codex', harness: 'dsh',
    state: 'running', controlRev: 0, facts: { taskId: 'bound-task', capabilities: {}, parkedReason: null,
      lastVerifiableStep: null, workspace: null, pendingCommands: [], missingEvidence: [] } });
  board.close();
  for (let i = 0; i < 2; i++) {
    const snap = await srv.call('board_status');
    assert.deepEqual([snap.workers[0].facts.eventCursor, snap.workers[0].facts.lastVerifiableStep.tool], [7, 'read']);
  }
  assert.deepEqual(requests.map(r => [r.name, r.arguments.taskId, r.arguments.after, r.arguments.waitMs]),
    [['bridge_check', 'bound-task', 0, 0], ['bridge_check', 'bound-task', 7, 0]]);
  taskOwner = 'other';
  await assert.rejects(srv.call('board_status'), { code: 'BOARD_SCOPE_DENIED' });
});

test('SQLite writer contention leaves CLI streams draining and early session evidence durable', async t => {
  const f = fixture(t), srv = f.server('antigravity');
  const job = await f.ask(srv, 'codex'), child = f.children[0];
  const lock = new DatabaseSync(path.join(f.config.stateDir, 'board.sqlite'));
  lock.exec('BEGIN IMMEDIATE');
  try {
    child.stdout.write('{"type":"thread.started","thread_id":"busy-writer"}\n');
    const file = path.join(f.config.stateDir, 'jobs', job.jobId, 'job.json');
    await until(() => JSON.parse(readFileSync(file)), r => r.sessionId === 'busy-writer');
    child.stderr.write('still draining');
    assert.equal((await srv.call('peer_check', { jobId: job.jobId })).job.stderrBytes, 14);
  } finally {
    lock.exec('ROLLBACK');
    lock.close();
  }
  await until(async () => (await srv.call('board_status')).workers[0], r => r.facts.stderrBytes === 14);
});

test('terminal projection catches up after the SQLite busy timeout, with no further CLI event', async t => {
  const failures = [];
  const f = fixture(t), srv = f.server('codex', null, { jobLogger(event) {
    if (event.phase === 'board-progress') failures.push(event.code);
  } });
  const job = await f.ask(srv, 'antigravity'), child = f.children[0];
  const file = path.join(f.config.stateDir, 'jobs', job.jobId, 'job.json');
  const disk = () => JSON.parse(readFileSync(file));
  const lock = new DatabaseSync(path.join(f.config.stateDir, 'board.sqlite'));
  lock.exec('BEGIN IMMEDIATE');
  try {
    child.stdout.write('{"event":"init","conversation_id":"late-projection"}\n');
    child.stdout.write('{"event":"result","result":{"response":"finished","status":"SUCCESS"}}\n');
    child.stderr.write('last bytes');
    f.finish(child);
    await until(disk, r => r.status === 'completed' && !!r.boardProjectionPending);
    await until(() => failures, errors => errors.filter(code => code === 'ERR_SQLITE_ERROR').length >= 3, 40_000);
    assert.equal(lock.prepare('SELECT state FROM workers WHERE worker_id=?').get(job.jobId).state, 'running');
  } finally {
    lock.exec('ROLLBACK');
    lock.close();
  }
  await until(disk, r => !r.boardProjectionPending, 15_000);
  const [row] = (await srv.call('board_status', { workerIds: [job.jobId] })).workers;
  assert.deepEqual([row.state, row.facts.status, row.facts.stderrBytes, row.facts.sessionId],
    ['settled', 'completed', 10, 'late-projection']);
  assert.equal(row.facts.lastVerifiableStep.event, 'result');
});

test('an authenticated restarted owner rebuilds a failed terminal projection from the real job journal', async t => {
  const f = fixture(t);
  const original = f.server('codex', null, { ownerPid: 0x7ffffffe, beforeProject(record) {
    if (record.endedAt != null) throw Object.assign(new Error('writer unavailable'), { code: 'BOARD_UNAVAILABLE' });
  } });
  const job = await f.ask(original, 'antigravity');
  f.children[0].stdout.write('{"event":"result","result":{"response":"finished","status":"SUCCESS"}}\n');
  f.finish(f.children[0]);
  await original.call('peer_check', { jobId: job.jobId, waitMs: 5000 });
  const disk = () => JSON.parse(readFileSync(path.join(f.config.stateDir, 'jobs', job.jobId, 'job.json')));
  assert.ok(disk().boardProjectionPending);
  await original.close();
  const restarted = f.server();
  const blocker = new DatabaseSync(path.join(f.config.stateDir, 'board.sqlite'));
  blocker.exec('BEGIN IMMEDIATE');
  try {
    await assert.rejects(restarted.call('board_command', { commandId: 'locked-open', targetWorkerId: job.jobId,
      expectedAttemptId: job.jobId, expectedControlRev: 0, action: 'hold', payload: {} }), { code: 'BOARD_UNAVAILABLE' });
  } finally {
    blocker.exec('ROLLBACK');
    blocker.close();
  }
  const db = new DatabaseSync(path.join(f.config.stateDir, 'board.sqlite'), { readOnly: true });
  try {
    const state = () => db.prepare('SELECT state FROM workers WHERE worker_id=?').get(job.jobId).state;
    await restarted.call('board_status');
    assert.equal(state(), 'running');
    await f.ask(restarted, 'claude-code');
    assert.equal(state(), 'settled');
    assert.equal(disk().boardProjectionPending, undefined);
  } finally { db.close(); }
});

test('recovery projects a lost peer as unknown with missing owner evidence', async t => {
  const f = fixture(t), srv = f.server();
  const { treeId } = await srv.call('board_status');
  const id = 'peer-1234567890123-abcd1234';
  const dir = path.join(f.config.stateDir, 'jobs', id);
  mkdirSync(dir, { recursive: true });
  const workspace = await sampleWorkspace(f.cwd);
  const board = new BoardStore({ stateDir: f.config.stateDir });
  board.upsertWorker({ workerId: id, treeId, principal: 'alice', rootTask: treeId, owner: 'old', harness: 'claude-code',
    attemptId: id, controlRev: 0, state: 'running', facts: { parkedReason: null, capabilities: {},
      lastVerifiableStep: null, workspace, pendingCommands: [], missingEvidence: [] } });
  board.close();
  writeFileSync(path.join(dir, 'job.json'), JSON.stringify({ jobId: id, status: 'running',
    boardBinding: { principal: 'alice', treeId, rootTask: treeId, parentWorkerId: null }, workspace,
    root: 'codex', target: 'claude-code', cwd: f.cwd, ownerPid: null, startedAt: 1, endedAt: null,
    lastHostEventAt: 1, stdoutBytes: 0, stderrBytes: 0, liveSteps: false, lastVerifiableStep: null }));
  const foreign = 'peer-2234567890123-abcd1234';
  const foreignDir = path.join(f.config.stateDir, 'jobs', foreign);
  mkdirSync(foreignDir);
  const foreignJournal = JSON.stringify({ jobId: foreign, status: 'running', title: 'private',
    sessionId: 'private-session', boardBinding: { principal: 'alice', treeId: 'other-tree' } });
  writeFileSync(path.join(foreignDir, 'job.json'), foreignJournal);
  const listed = (await srv.call('peer_list', { limit: 1 })).jobs;
  assert.deepEqual(listed.map(job => [job.jobId, job.status]), [[id, 'lost']]);
  assert.equal(readFileSync(path.join(foreignDir, 'job.json'), 'utf8'), foreignJournal);
  const [lost] = (await srv.call('board_status')).workers;
  assert.equal(lost.state, 'unknown');
  assert.deepEqual(lost.facts.missingEvidence, ['owner']);
});

test('R5 scopes status, event cursors and capabilities to a verified delegate and its direct children', async t => {
  const f = fixture(t), root = f.server();
  const own = await f.ask(root, 'antigravity', 'delegate');
  const sibling = await f.ask(root, 'claude-code');
  const other = f.server();
  const foreign = await f.ask(other, 'claude-code');
  const ancestor = { target: own.target, chain: own.chain, rootTask: own.rootTask, jobId: own.jobId };
  const delegate = f.server('antigravity', ancestor);
  const child = await f.ask(delegate, 'claude-code');
  const visible = [own.jobId, child.jobId].sort();
  const ids = snap => snap.workers.map(w => w.workerId).sort();
  assert.deepEqual(ids(await delegate.call('board_status')), visible);
  assert.deepEqual(ids(await root.call('board_status')), [...visible, sibling.jobId].sort());
  assert.deepEqual(ids(await other.call('board_status')), [foreign.jobId]);
  assert.deepEqual((await delegate.call('peer_list')).jobs.map(job => job.jobId).sort(), visible);
  assert.deepEqual((await root.call('peer_list')).jobs.map(job => job.jobId).sort(), [...visible, sibling.jobId].sort());
  assert.deepEqual((await other.call('peer_list', { limit: 1 })).jobs.map(job => job.jobId), [foreign.jobId]);
  assert.deepEqual(ids(await delegate.call('board_status', { workerIds: [] })), []);
  const events = await delegate.call('board_events');
  assert.deepEqual([...new Set(events.events.map(e => e.workerId))].sort(), visible);
  assert.deepEqual(await delegate.call('board_capabilities', { targetWorkerId: child.jobId }),
    { observe: true, liveSteps: false, supportedActions: ['queued', 'hold', 'wake', 'preempt'], preempt: 'peer_cancel', resumable: false });
  for (const id of [sibling.jobId, foreign.jobId]) {
    for (const name of ['board_status', 'board_events', 'board_capabilities']) {
      await assert.rejects(delegate.call(name, name === 'board_capabilities' ? { targetWorkerId: id } : { workerIds: [id] }),
        { code: 'BOARD_SCOPE_DENIED' });
    }
  }
  const wrongPrincipal = f.server('antigravity', ancestor, { principal: 'bob' });
  await assert.rejects(wrongPrincipal.call('board_status'), { code: 'BOARD_SCOPE_DENIED' });
  const unverified = f.server('antigravity', null, { env: { AGENT_BRIDGE_CHAIN: 'codex>antigravity' } });
  await assert.rejects(unverified.call('board_status'), { code: 'BOARD_SCOPE_DENIED' });
  const disabled = f.server('antigravity', ancestor, { env: { DSH_BRIDGE_DISABLED: '1' } });
  await assert.rejects(disabled.call('board_status'), { code: 'BOARD_DISABLED' });
  assert.deepEqual((await disabled.call('peer_list')).jobs, []);
});

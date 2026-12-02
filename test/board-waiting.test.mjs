import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BoardStore } from '../src/board/store.mjs';
import { acquireSessionPin, finishSessionCleanup, releaseSessionPin, tryClaimSessionCleanup } from '../src/board/commands.mjs';
import { buildWakeInvocation, dispatchWake } from '../src/board/wake.mjs';
import { normalizePeerConfig } from '../src/peer/config.mjs';
import { createPeerJobs } from '../src/peer/jobs.mjs';
import { applyLineage } from '../src/peer/lineage.mjs';
import { appendIndexEvent } from '../src/peer/records.mjs';
import { createPeerServer } from '../src/peer/server.mjs';
import { sweepRecords } from '../src/peer/sweeper.mjs';
import { makeTestDir } from './helpers/test-root.mjs';

const sessionId = 'a73c13c2-5006-4731-b1d3-93a817b735bc';
async function until(read, check) {
  const end = Date.now() + 6000;
  let value;
  do {
    value = await read();
    if (check(value)) return value;
    await delay(15);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for host evidence: ' + JSON.stringify(value));
}

function fixture(t, { realClaude = false, limits, adapter, initialize = true } = {}) {
  const cwd = makeTestDir('board-wait'), stateDir = path.join(cwd, 'state'), claudeProjectsDir = path.join(cwd, 'claude');
  const config = normalizePeerConfig({ schemaVersion: 1, stateDir, limits, records: { claudeProjectsDir }, peers: {
    'claude-code': { executable: process.execPath }, codex: { executable: process.execPath, threadSection: null },
    antigravity: { executable: process.execPath } } });
  const servers = [], children = [];
  const bridge = { controllerIdentity: async () => ({ self: 'alice' }),
    prepareDelegateCredential: async () => ({ principal: { id: 'alice' }, token: 'fixture' }), dossier() {}, resultText() {} };
  let clock = Date.now();
  const store = initialize ? new BoardStore({ stateDir }) : null;
  const server = (self = 'codex', ancestor = null, extraEnv = {}, fetchImpl) => {
    const env = { AGENT_BRIDGE_SELF: self, ...extraEnv };
    const srv = createPeerServer({ config:fetchImpl ? { ...config, bridge:{ url:'http://localhost:3080/mcp' } } : config, env, fetchImpl, resolveLineage: async () => applyLineage(env, ancestor),
      now: () => clock, startSweepTimer: false, bridgeClient: bridge,
      jobsFactory: spec => createPeerJobs({ ...spec, lineage: false, processStartTime: async () => null,
        onProgress: record => {
          if (adapter) record.boardBinding.resumePoint.adapter = adapter;
          return spec.onProgress(record);
        },
        // Distinguish simulated servers sharing this PID while preserving its real birth time.
        ownerStartedAt: Math.round(performance.timeOrigin) + servers.length,
        spawnImpl(_cmd, args, options) {
          if (realClaude) {
            const child = spawn(process.execPath, ['-e', `process.stdin.resume();
              process.once('message', result => { console.log(JSON.stringify(result)); process.disconnect(); });`],
              { ...options, stdio:['pipe','pipe','pipe','ipc'], windowsHide:true });
            child.args = args;
            children.push(child);
            return child;
          }
          const c = new EventEmitter();
          c.args = args; c.prompt = ''; c.pid = process.pid;
          c.stdout = new PassThrough(); c.stderr = new PassThrough();
          c.stdin = new Writable({ write(chunk, _enc, cb) { c.prompt += chunk.toString(); cb(); } });
          children.push(c);
          return c;
        }, killTree: async () => ({ ok: true }) }) });
    servers.push(srv);
    return srv;
  };
  const finish = c => {
    if (c.ended) return;
    c.ended = true;
    if (realClaude) {
      if (c.connected) c.send({ type:'result',subtype:'success',result:'done',session_id:sessionId });
      return;
    }
    c.stdout.end(c.args.includes('--output-format') && c.args.includes('stream-json')
      ? JSON.stringify({ event: 'init', conversation_id: sessionId }) + '\n' + JSON.stringify({ event: 'result', result: { response: 'done', status: 'SUCCESS' } }) + '\n'
      : JSON.stringify({ type: 'result', subtype: 'success', result: 'done', session_id: sessionId }));
    c.stderr.end(); c.emit('close', 0, null);
  };
  t.after(async () => {
    children.forEach(finish);
    for (const srv of servers.reverse()) await srv.close();
    store?.close();
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, store, bridge, stateDir, claudeProjectsDir, server, children, finish,
    setTime(time) { clock = time; }, now: () => clock,
    ask: async (srv, target = 'claude-code', mode = 'delegate', more = {}) =>
      (await srv.call('peer_ask', { target, mode, cwd, prompt: 'original bounded task', waitMs: 0, ...more })).job,
    row: id => { const w = store.db.prepare('SELECT * FROM workers WHERE worker_id=?').get(id); return { ...w, facts: JSON.parse(w.facts) }; },
  };
}
const cmd = (srv, id, w, action, payload = {}) => srv.call('board_command', { commandId: id,
  targetWorkerId: w.worker_id, expectedAttemptId: w.attempt_id, expectedControlRev: w.control_rev, action, payload });
const statuses = async (srv, id) => (await srv.call('board_receipt', { commandId: id })).receipts.map(r => r.status);

for (const disabled of [false, true]) {
  test('explicit peer continuation and cleanup compete for the raw session (Board disabled=' + disabled + ')', async t => {
    const f = fixture(t), root = f.server('codex', null, disabled ? { DSH_BRIDGE_DISABLED: '1' } : {});
    const original = await f.ask(root);
    f.finish(f.children[0]);
    await root.call('peer_check', { jobId: original.jobId, waitMs: 5000 });
    const target = { harness: 'claude-code', sessionId };
    const resume = () => f.ask(root, 'claude-code', 'delegate', { sessionId });
    assert.equal(tryClaimSessionCleanup(f.store, target).claimed, true);
    await assert.rejects(resume(), { code: 'SESSION_CLEANUP_CLAIMED' });
    assert.equal(f.children.length, 1);
    finishSessionCleanup(f.store, { ...target, cleaned: false });
    const next = await resume();
    assert.deepEqual(tryClaimSessionCleanup(f.store, target), { claimed: false, reasons: ['active_attempt'] });
    f.finish(f.children[1]);
    await root.call('peer_check', { jobId: next.jobId, waitMs: 5000 });
    assert.equal(tryClaimSessionCleanup(f.store, target).claimed, true);
  });
}

test('the first cleanup on a peer-only ledger excludes continuation before raw deletion', async t => {
  const f = fixture(t, { initialize: false }), root = f.server('codex', null, { DSH_BRIDGE_DISABLED: '1' });
  const original = await f.ask(root);
  f.finish(f.children[0]);
  await root.call('peer_check', { jobId: original.jobId, waitMs: 5000 });
  const dir = path.join(f.claudeProjectsDir, 'demo');
  await mkdir(dir, { recursive:true });
  const raw = path.join(dir, sessionId + '.jsonl'), record = path.join(f.cwd, 'record.md');
  await writeFile(raw, '{}');
  await writeFile(record, 'collected');
  await appendIndexEvent(f.stateDir, { kind:'record', recordId:'first-cleanup', rootTask:'task', title:'Captured',
    projectRoot:f.cwd, path:record, sha256:'fixture', outcome:'accepted', eligibleAt:0, closedAt:0,
    sessions:[{ harness:'claude-code', id:sessionId, source:original.jobId }] });
  assert.equal(existsSync(path.join(f.stateDir, 'board.sqlite')), false);
  let refused = false;
  const sweep = await sweepRecords({ stateDir:f.stateDir, dryRun:false, claudeProjectsDir:f.claudeProjectsDir,
    fsImpl:{ rm:async file => {
      assert.equal(file, raw);
      await assert.rejects(f.ask(root, 'claude-code', 'delegate', { sessionId }), { code:'SESSION_CLEANUP_CLAIMED' });
      refused = true;
      await rm(file);
    } } });
  assert.equal(refused, true);
  assert.equal(sweep.actions[0].state, 'deleted');
  assert.equal(f.children.length, 1);
});

test('observation leaves an absent Board absent and disabled admission reads v1 under a writer lock', async t => {
  const f = fixture(t, { initialize: false });
  const observer = f.server(), disabled = f.server('codex', null, { DSH_BRIDGE_DISABLED: '1' });
  assert.deepEqual((await observer.call('board_status')).workers, []);
  await assert.rejects(observer.call('board_receipt', { commandId: 'absent' }), { code: 'BOARD_COMMAND_NOT_FOUND' });
  assert.equal(existsSync(path.join(f.stateDir, 'board.sqlite')), false);
  const writer = new BoardStore({ stateDir: f.stateDir });
  try {
    writer.db.exec('DROP TABLE command_receipts; DROP TABLE commands; DROP TABLE session_pins; PRAGMA user_version=1; BEGIN IMMEDIATE');
    assert.deepEqual((await observer.call('board_status')).workers, []);
    const job = await f.ask(disabled, 'claude-code', 'review');
    assert.equal(job.boardBinding, undefined);
    assert.equal(writer.db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(writer.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='commands'").get(), undefined);
  } finally { writer.db.exec('ROLLBACK'); writer.close(); }
});

test('owner death recovers real queued, hold and wake commands without another CLI start', async t => {
  const f = fixture(t), root = f.server(), parent = await f.ask(root, 'antigravity');
  const ancestor = { target: parent.target, chain: parent.chain, rootTask: parent.rootTask, jobId: parent.jobId };
  const child = spawn(process.execPath, ['test/fixtures/board-mailbox-owner.mjs',
    JSON.stringify({ stateDir: f.stateDir, cwd: f.cwd, ancestor, parentTimeOrigin: performance.timeOrigin })],
    { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(child, 'exit');
  try {
    const ready = once(child, 'message', { signal: AbortSignal.timeout(60_000) });
    const [[queued, hold, wake]] = await Promise.race([ready, exited.then(() => { throw Error('Owner failed to start'); })]);
    await cmd(root, 'queue', f.row(queued), 'queued', { text: 'read next' });
    await until(() => statuses(root, 'queue'), s => s.at(-1) === 'queued_for_boundary');
    await cmd(root, 'park', f.row(wake), 'hold');
    await until(() => statuses(root, 'park'), s => s.at(-1) === 'dispatched');
    child.send('finish');
    await until(() => statuses(root, 'park'), s => s.at(-1) === 'acknowledged');
    const blocked = once(child, 'message', { signal: AbortSignal.timeout(30_000) });
    await cmd(root, 'wake', f.row(wake), 'wake');
    assert.equal((await blocked)[0], 'wake-reserved');
    await cmd(root, 'hold', f.row(hold), 'hold');
    f.store.db.exec('BEGIN IMMEDIATE');
    try {
      const before = f.row(hold);
      assert.deepEqual(await statuses(root, 'hold'), ['received']);
      assert.deepEqual(f.row(hold), before);
    } finally { f.store.db.exec('ROLLBACK'); }
    child.kill();
    await exited;
    // Inspect durable receipts directly. Recovery must progress without read calls.
    for (const [id, status] of [['hold', 'owner_offline'], ['queue', 'unknown'], ['wake', 'unknown']]) {
      await until(() => f.store.db.prepare('SELECT status FROM command_receipts WHERE command_id=? ORDER BY n DESC LIMIT 1').get(id), r => r.status === status);
      assert.equal((await root.call('board_receipt', { commandId: id })).receipts.at(-1).code, 'OWNER_OFFLINE');
    }
    assert.deepEqual([queued, hold, wake].map(id => f.row(id).state), ['unknown', 'unknown', 'unknown']);
    assert.equal(f.row(parent.jobId).state, 'running');
    assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM workers').get().n, 4);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  }
});

test('unsupported adapter observed through peer_ask leaves the running worker and workspace available', async t => {
  const f = fixture(t, { realClaude: true, adapter: 'queue' });
  const root = f.server(), job = await f.ask(root);
  await cmd(root, 'stop-desktop', f.row(job.jobId), 'preempt');
  assert.deepEqual(await statuses(root, 'stop-desktop'), ['received','unsupported']);
  const worker = f.row(job.jobId);
  assert.equal(worker.state, 'running');
  assert.equal(worker.facts.preempt, undefined);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM session_pins WHERE holder=?').get(job.jobId).n, 0);
  const next = await f.ask(root, 'claude-code', 'review');
  assert.notEqual(next.jobId, job.jobId);
});

async function oversizedFrame(stdout, prefix) {
  stdout.write(prefix);
  const chunk = Buffer.from('é'.repeat(32 * 1024));
  for (let i = 0; i < 256; i++) {
    if (!stdout.write(chunk)) await once(stdout, 'drain');
  }
  stdout.write('"}\n');
}

test('Antigravity resumes the first verified init after skipping an oversized frame on the peer pipe', async t => {
  const f = fixture(t), root = f.server(), job = await f.ask(root, 'antigravity');
  const child = f.children[0];
  await cmd(root, 'pause-agy', f.row(job.jobId), 'hold');
  await oversizedFrame(child.stdout, '{"event":"init","conversation_id":"oversized","padding":"');
  // Both updates arrive in one chunk, before a progress sample can see init as the last step.
  child.stdout.write('{"event":"init","init":{"conversation_id":"first-verified"}}\n' +
    '{"event":"init","conversation_id":"later-id"}\n{"event":"step_update","step_update":{"step_index":6}}\n');
  const jobFile = path.join(f.stateDir, 'jobs', job.jobId, 'job.json');
  await until(async () => JSON.parse(await readFile(jobFile, 'utf8')), r => r.initSessionId === 'first-verified');
  await until(() => f.row(job.jobId), r => r.facts.resumePoint.initSessionId === 'first-verified');
  assert.equal(f.row(job.jobId).facts.lastVerifiableStep.stepIndex, 6);
  child.ended = true;
  const ended = once(child.stdout, 'end');
  child.stdout.end('{"event":"result","result":{"status":"SUCCESS","response":"done"}}');
  await ended;
  child.stderr.end();
  child.emit('close', 0, null);
  await until(() => f.row(job.jobId), r => r.state === 'parked');
  const result = JSON.parse(await readFile(path.join(f.stateDir, 'jobs', job.jobId, 'result.json'), 'utf8'));
  assert.equal(result.eventCounts.init, 2);
  assert.deepEqual(result.missingEvidence, ['oversizedOutputFrame']);
  assert.ok(f.row(job.jobId).facts.missingEvidence.includes('oversizedOutputFrame'));
  await cmd(root, 'resume-agy', f.row(job.jobId), 'wake');
  await until(() => statuses(root, 'resume-agy'), s => s.at(-1) === 'acknowledged');
  const args = f.children[1].args;
  assert.equal(args[args.indexOf('--conversation') + 1], 'first-verified');
});

for (const terminalSuccess of [false, true]) {
  test(`Codex preserves oversized frame evidence with terminal success ${terminalSuccess}`, async t => {
    const f = fixture(t), root = f.server('claude-code'), job = await f.ask(root, 'codex', 'review');
    const child = f.children[0];
    await oversizedFrame(child.stdout, '{"type":"turn.failed","message":"');
    child.ended = true;
    const ended = once(child.stdout, 'end');
    child.stdout.end('{"type":"thread.started","thread_id":"after-too-large"}\n' +
      '{"type":"item.completed","item":{"type":"agent_message","text":"完成"}}' +
      (terminalSuccess ? '\n{"type":"turn.completed","usage":{}}' : ''));
    await ended;
    child.stderr.end();
    child.emit('close', 0, null);
    await root.call('peer_check', { jobId: job.jobId, waitMs: 5000 });
    const result = await root.call('peer_result', { jobId: job.jobId });
    assert.equal(result.job.status, terminalSuccess ? 'completed' : 'failed');
    assert.equal(result.outcomeUnknown, !terminalSuccess);
    assert.deepEqual(result.job.missingEvidence, terminalSuccess
      ? ['oversizedOutputFrame'] : ['oversizedOutputFrame', 'terminalOutcome']);
    assert.ok(f.row(job.jobId).facts.missingEvidence.includes('oversizedOutputFrame'));
    assert.equal(result.job.sessionId, 'after-too-large');
    assert.equal(result.finalMessage, '完成');
    assert.ok(result.job.stdoutBytes > 16 * 1024 * 1024);
  });
}

test('queued instructions start a new headless turn at the boundary; hold parks and blocks admissions', async t => {
  const f = fixture(t), root = f.server(), job = await f.ask(root);
  const original = f.row(job.jobId), first = f.children[0];
  assert.ok(first.stdin.writableEnded);
  first.stdin.write = first.stdin.end = () => assert.fail('write to closed stdin');
  await cmd(root, 'append', original, 'queued', { text: 'inspect file B' });
  assert.deepEqual(await statuses(root, 'append'), ['received','owner_claimed','queued_for_boundary']);
  assert.equal(f.children.length, 1);
  f.finish(first);
  await until(() => statuses(root, 'append'), s => s.at(-1) === 'acknowledged');
  assert.deepEqual(await statuses(root, 'append'), ['received','owner_claimed','queued_for_boundary','dispatched','acknowledged']);
  assert.equal(f.children.length, 2);
  assert.ok(f.children[1].args.includes('--resume'));
  assert.match(f.children[1].prompt, /inspect file B/);
  const current = f.row(job.jobId);
  assert.notEqual(current.attempt_id, original.attempt_id);
  await assert.rejects(cmd(root, 'stale', original, 'hold'), { code: 'STALE_ATTEMPT', status: 409 });
  await cmd(root, 'hold', current, 'hold');
  await assert.rejects(cmd(root, 'hold', current, 'queued', { text: 'other' }), { code: 'IDEMPOTENCY_CONFLICT', status: 409 });
  const sub = f.server('claude-code', { target: job.target, chain: job.chain, rootTask: job.rootTask, jobId: current.attempt_id });
  await assert.rejects(f.ask(sub, 'antigravity', 'review'), { code: 'BOARD_HELD' });
  await assert.rejects(f.ask(root, 'claude-code', 'delegate', { sessionId }), { code: 'BOARD_HELD' });
  f.finish(f.children[1]);
  await until(() => f.row(job.jobId), w => w.state === 'parked');
  assert.equal(f.row(job.jobId).facts.parkedReason, 'hold');
  assert.equal(f.store.db.prepare("SELECT holder FROM session_pins WHERE reason='parked'").get().holder, job.jobId);
  for (let i = 0; i < 4; i++) await root.call('board_status');
  assert.equal(await root.wakeOnEvents({ workerId: job.jobId, events: [{ kind:'progress', seq:99, delta:'@wake' }] }), false);
  assert.equal(f.children.length, 2);
  await cmd(root, 'resume', f.row(job.jobId), 'wake');
  await until(() => statuses(root, 'resume'), s => s.at(-1) === 'acknowledged');
  assert.equal(f.children.length, 3);
});

test('trusted dependency batches coalesce, bind one in-flight delivery, and advance only confirmed watermarks', async t => {
  const f = fixture(t), root = f.server(), job = await f.ask(root, 'claude-code', 'review');
  await root.parkAtBoundary({ workerId: job.jobId, attemptId: job.jobId, reason: 'dependency', resumePoint: { dependencyIds: ['A','B'] } });
  f.finish(f.children[0]);
  const w = await until(() => f.row(job.jobId), row => row.state === 'parked');
  assert.equal(w.facts.capabilities.resumable, false);
  const events = ['A','B'].map((id,i) => ({ kind:'dependency', id, seq:i+1, delta:'finished ' + id, evidenceRef:'record/' + id }));
  assert.equal(await root.wakeOnEvents({ workerId: job.jobId, events: [{ ...events[0], kind:'mention' }, { ...events[0], id:'foreign' }] }), false);
  const both = await Promise.all([root.wakeOnEvents({ workerId: job.jobId, events }), root.wakeOnEvents({ workerId: job.jobId, events })]);
  assert.deepEqual(both.sort(), [false,true]);
  assert.equal(f.children.length, 2);
  const child = f.children[1];
  assert.ok(child.args.includes('--no-session-persistence') && !child.args.includes('--resume'));
  assert.match(child.prompt, /original bounded task/);
  const packet = JSON.parse(child.prompt.split('\n\n').at(-1));
  assert.deepEqual(packet.delta.map(e => e.evidenceRef), ['record/A','record/B']);
  assert.ok(packet.remainingBudget.milliseconds > 0);
  const running = f.row(job.jobId);
  assert.equal(running.facts.watermark, 2);
  await root.parkAtBoundary({ workerId: job.jobId, attemptId: running.attempt_id, reason: 'dependency', resumePoint: { dependencyIds: ['A','B'] } });
  f.finish(child);
  await until(() => f.row(job.jobId), row => row.state === 'parked');
  assert.equal(await root.wakeOnEvents({ workerId: job.jobId, events }), false);
  let dispatches = 0;
  const failed = await dispatchWake(f.store, { owner: w.owner, workerId: job.jobId,
    events: [{ ...events[1], seq:3 }], deliver: async r => { dispatches++; assert.deepEqual(r.packet.delta.map(e=>e.seq), [3]); throw new Error('no acknowledgement'); } });
  assert.equal(failed, false);
  assert.equal(dispatches, 1);
  assert.equal(f.row(job.jobId).state, 'unknown');
  assert.equal(f.row(job.jobId).facts.watermark, 2);
  assert.equal(f.store.db.prepare('SELECT holder FROM session_pins').get().holder, job.jobId);
});

test('same-principal root sessions isolate owner mailboxes and delegate commands target only direct children', async t => {
  const f = fixture(t), root = f.server(), other = f.server();
  const parent = await f.ask(root, 'antigravity'), sibling = await f.ask(root), foreign = await f.ask(other);
  const delegate = f.server('antigravity', { target: parent.target, chain: parent.chain, rootTask: parent.rootTask, jobId: parent.jobId });
  const child = await f.ask(delegate, 'claude-code', 'review');
  assert.equal(new Set([parent, foreign, child].map(j => f.row(j.jobId).owner)).size, 3);
  for (const job of [sibling, parent, foreign]) {
    await assert.rejects(cmd(delegate, 'denied-' + job.jobId, f.row(job.jobId), 'hold'), { code: 'BOARD_SCOPE_DENIED' });
  }
  await cmd(delegate, 'own', f.row(child.jobId), 'queued', { text:'child only' });
  await cmd(root, 'via-owner', f.row(child.jobId), 'hold');
  await until(() => statuses(root, 'via-owner'), s => s.includes('dispatched'));
  assert.equal(f.row(foreign.jobId).state, 'running');
  await assert.rejects(other.call('board_receipt', { commandId:'via-owner' }), { code: 'BOARD_COMMAND_NOT_FOUND' });
  const disabled = f.server('codex', null, { DSH_BRIDGE_DISABLED:'1' });
  await assert.rejects(cmd(disabled, 'off', f.row(foreign.jobId), 'hold'), { code:'BOARD_DISABLED' });
});

test('pinned raw session survives closeout and both sweep entry points until its last holder releases', async t => {
  const timeoutMs = 4 * 86_400_000;
  const f = fixture(t, { realClaude:true, limits:{ maxTimeoutMs:timeoutMs } }), root = f.server(), foreign = f.server();
  const job = await f.ask(root, 'claude-code', 'delegate', { timeoutMs }), row = f.row(job.jobId);
  const pin = { harness:'claude-code', sessionId, reason:'parked' };
  await cmd(root, 'hold', row, 'hold');
  f.finish(f.children[0]);
  await until(() => f.row(job.jobId), w => w.state === 'parked');
  const input = { title:'Checkpoint', outcome:'accepted', conclusion:'Collected', projectRoot:f.cwd, peerJobIds:[job.jobId] };
  await assert.rejects(foreign.call('record_closeout', input), { code:'BOARD_SCOPE_DENIED' });
  const dir = path.join(f.claudeProjectsDir, 'project');
  await mkdir(dir, { recursive:true });
  const raw = path.join(dir, sessionId + '.jsonl');
  await writeFile(raw, 'retained bytes');
  acquireSessionPin(f.store, { ...pin, holder:'other-holder' });
  const result = await root.call('record_closeout', input);
  f.setTime(result.eligibleAt + 1);
  assert.equal((await root.call('cleanup_run', { dryRun:false })).deferred[0].id, sessionId);
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM session_pins WHERE reason='parked'").get().n, 2);
  releaseSessionPin(f.store, { ...pin, holder:'other-holder' });
  assert.equal((await sweepRecords({ stateDir:f.stateDir, now:f.now, dryRun:false, bridge:f.bridge, claudeProjectsDir:f.claudeProjectsDir })).deferred[0].id, sessionId);
  assert.equal(await readFile(raw,'utf8'), 'retained bytes');
  await cmd(root, 'resume', f.row(job.jobId), 'wake');
  await until(() => statuses(root, 'resume'), s => s.at(-1) === 'acknowledged');
  const resumed = f.row(job.jobId);
  assert.equal(resumed.state, 'running');
  assert.notEqual(resumed.attempt_id, job.jobId);
  assert.ok(f.children[1].args.includes('--resume'));
  assert.equal(process.kill(f.children[1].pid, 0), true);
  const sweeping = await root.call('cleanup_run', { dryRun:false });
  assert.deepEqual(sweeping.actions, []);
  assert.match(sweeping.deferred.find(item => item.id === sessionId).note, /active_attempt/);
  assert.equal(await readFile(raw,'utf8'), 'retained bytes');
  f.finish(f.children[1]);
  await until(() => f.row(job.jobId), w => w.state === 'settled');
  assert.deepEqual((await root.call('cleanup_run', { dryRun:false })).actions.map(a => [a.id,a.state]), [[sessionId,'deleted']]);
  await assert.rejects(readFile(raw), { code:'ENOENT' });
  assert.equal(f.store.db.prepare('SELECT reason FROM session_pins WHERE session_id=?').get(sessionId).reason, 'cleaned');
});

test('standard peer reads and closeout apply Board visibility to roots, delegates and disabled callers', async t => {
  const f = fixture(t), root = f.server(), other = f.server();
  const left = await f.ask(root,'antigravity'), right = await f.ask(root,'antigravity');
  const delegate = job => f.server('antigravity', { target:job.target,chain:job.chain,rootTask:job.rootTask,jobId:job.jobId });
  const owner = delegate(left), sibling = delegate(right);
  const child = await f.ask(owner,'claude-code','review');
  f.finish(f.children[2]);
  await until(() => f.row(child.jobId), w => w.state === 'settled');
  const closeout = { title:'Child result',outcome:'accepted',conclusion:'Collected',projectRoot:f.cwd,peerJobIds:[child.jobId] };
  for (const allowed of [root,owner]) {
    assert.equal((await allowed.call('peer_check',{ jobId:child.jobId })).job.boardBinding.workerId,child.jobId);
    assert.equal((await allowed.call('peer_result',{ jobId:child.jobId })).finalMessage,'done');
  }
  assert.equal((await owner.call('peer_check',{ jobId:left.jobId })).job.jobId,left.jobId);
  const record = await owner.call('record_closeout',closeout);
  assert.match(await readFile(record.path,'utf8'),/original bounded task/);
  const ledger = path.join(f.stateDir,'jobs',child.jobId,'job.json');
  const orphan = JSON.stringify({ ...JSON.parse(await readFile(ledger,'utf8')),status:'running',ownerPid:0 });
  await writeFile(ledger,orphan);
  const disabled = f.server('codex', null, { DSH_BRIDGE_DISABLED:'1' });
  for (const [caller,code] of [[other,'BOARD_SCOPE_DENIED'],[sibling,'BOARD_SCOPE_DENIED'],[disabled,'BOARD_DISABLED']]) {
    for (const tool of ['peer_check','peer_result','peer_cancel']) {
      await assert.rejects(caller.call(tool,{ jobId:child.jobId }),{ code });
    }
    await assert.rejects(caller.call('record_closeout',closeout),{ code });
  }
  assert.equal(await readFile(ledger,'utf8'),orphan);
});

test('wake adapters preserve original CLI permissions, session provenance and DSH request shapes', t => {
  const f = fixture(t), point = { cwd:f.cwd, mode:'delegate', sessionId, sessionCwd:f.cwd, verified:true, addDirs:[f.cwd] };
  const config = normalizePeerConfig({ schemaVersion:1, stateDir:f.stateDir, peers:{
    codex:{executable:process.execPath}, antigravity:{executable:process.execPath}, 'claude-code':{executable:process.execPath} } });
  const build = (harness, extra = {}) => buildWakeInvocation({ harness, peer:config.peers[harness],
    resumePoint:{ ...point, ...extra }, lastMessageFile:path.join(f.cwd,'last'), packet:{ deliveryId:'wake-1',controlRev:5 } });
  const codex = build('codex').invocation;
  assert.deepEqual(codex.args.slice(0,2), ['exec','resume']);
  assert.ok(codex.args.includes(sessionId) && !codex.args.includes('--add-dir'));
  const claude = build('claude-code', { sessionCwd:path.dirname(f.cwd) });
  assert.equal(claude.resumable, false);
  assert.ok(!claude.invocation.args.includes('--resume'));
  const agy = build('antigravity', { initSessionId:'verified-init' }).invocation;
  assert.equal(agy.args[agy.args.indexOf('--conversation')+1], 'verified-init');
  for (const route of ['approve','clarify','followup','pause','resume']) {
    const dsh = build('dsh', { route, taskId:'task', attemptId:'a1', revision:3, understandingHash:'hash' });
    assert.equal(dsh.tool, 'bridge_' + route);
    assert.equal(dsh.args.taskId, 'task');
    if (route === 'followup') assert.equal(dsh.args.afterAttemptId, 'a1');
    if (route === 'resume') assert.match(dsh.args.reason, /controlRev 5/);
  }
});


test('approval evidence reaches a parked child through its delegate owner', async t => {
  const f = fixture(t), root = f.server(), parent = await f.ask(root, 'antigravity');
  const delegate = f.server('antigravity', { target:parent.target, chain:parent.chain, rootTask:parent.rootTask, jobId:parent.jobId });
  const child = await f.ask(delegate, 'claude-code', 'review');
  await root.parkAtBoundary({ workerId:child.jobId, attemptId:child.jobId, reason:'approval', resumePoint:{ approvalId:'review' } });
  f.finish(f.children[1]);
  await until(() => f.row(child.jobId), w => w.state === 'parked');
  const event = { kind:'approval', id:'review', seq:9, delta:'approved', evidenceRef:'record/9' };
  assert.equal(await root.wakeOnEvents({ workerId:child.jobId, events:[{ ...event, id:'other' }] }), false);
  assert.equal(await root.wakeOnEvents({ workerId:child.jobId, events:[event] }), true);
  await until(() => f.row(child.jobId), w => w.state === 'running' && w.facts.watermark === 9);
  assert.equal(f.children.length, 3);
  assert.match(f.children.at(-1).prompt, /record\/9/);
});

test('an unreadable Board or missing Board session identity defers without consuming retention', async t => {
  const stateDir = makeTestDir('board-cleanup');
  t.after(() => rm(stateDir, { recursive:true, force:true }));
  const file = path.join(stateDir, 'record.md');
  await writeFile(file, 'record');
  const indexPath = path.join(stateDir, 'records-index.jsonl');
  const sessions = [{ harness:'codex', id:sessionId }, { harness:'codex', id:null }];
  const index = JSON.stringify({ kind:'record', recordId:'record', path:file, eligibleAt:1, sessions }) + '\n';
  await writeFile(indexPath, index);
  const boardPath = path.join(stateDir, 'board.sqlite');
  await writeFile(boardPath, 'unreadable database');
  const options = { stateDir, dryRun:false, codexThreads:{ archive:assert.fail, remove:assert.fail } };
  const unavailable = await sweepRecords(options);
  assert.equal(unavailable.deferred.length, 2);
  assert.equal(await readFile(indexPath, 'utf8'), index);
  await rm(boardPath);
  const store = new BoardStore({ stateDir });
  acquireSessionPin(store, { harness:'codex', sessionId, holder:'parked-worker', reason:'parked' });
  store.close();
  const blocked = await sweepRecords(options);
  assert.equal(blocked.deferred.length, 2);
  assert.ok(blocked.deferred.some(entry => entry.note.includes('session ID')));
  assert.equal(await readFile(indexPath, 'utf8'), index);
});

test('DSH retention claims the session actually attached to the archived task', async t => {
  const f = fixture(t);
  const file = path.join(f.cwd, 'record.md');
  await writeFile(file, 'record');
  await writeFile(path.join(f.stateDir, 'records-index.jsonl'), JSON.stringify({
    kind:'record', recordId:'r', path:file, eligibleAt:1, owner:'alice',
    sessions:[{ harness:'dsh', id:sessionId, source:'task', revision:1, submittedBy:'alice' }],
  }) + '\n');
  const calls = [];
  let currentSession = 'replacement';
  const bridge = { ...f.bridge, dossier:async () => ({ sessionId:currentSession }),
    archive:async id => { calls.push(id); return { archived:true }; }, cleanup:async () => ({ cleaned:true }) };
  const sweep = () => sweepRecords({ stateDir:f.stateDir, dryRun:false, bridge });
  assert.equal((await sweep()).actions[0].state, 'deferred');
  assert.deepEqual(calls, []);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM session_pins').get().n, 0);
  currentSession = sessionId;
  assert.equal((await sweep()).actions[0].state, 'archived');
  assert.deepEqual(calls, ['task']);
  assert.equal(f.store.db.prepare('SELECT reason FROM session_pins WHERE session_id=?').get(sessionId).reason, 'cleaned');
});

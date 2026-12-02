import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BoardStore } from '../src/board/store.mjs';
import { acquireSessionPin, releaseSessionPin } from '../src/board/commands.mjs';
import { buildWakeInvocation, dispatchWake } from '../src/board/wake.mjs';
import { normalizePeerConfig } from '../src/peer/config.mjs';
import { createPeerJobs } from '../src/peer/jobs.mjs';
import { applyLineage } from '../src/peer/lineage.mjs';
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

function fixture(t) {
  const cwd = makeTestDir('board-wait'), stateDir = path.join(cwd, 'state'), claudeProjectsDir = path.join(cwd, 'claude');
  const config = normalizePeerConfig({ schemaVersion: 1, stateDir, records: { claudeProjectsDir }, peers: {
    'claude-code': { executable: process.execPath }, codex: { executable: process.execPath, threadSection: null },
    antigravity: { executable: process.execPath } } });
  const servers = [], children = [];
  const bridge = { controllerIdentity: async () => ({ self: 'alice' }),
    prepareDelegateCredential: async () => ({ principal: { id: 'alice' }, token: 'fixture' }), dossier() {}, resultText() {} };
  let clock = Date.now();
  const store = new BoardStore({ stateDir });
  const server = (self = 'codex', ancestor = null, extraEnv = {}, fetchImpl) => {
    const env = { AGENT_BRIDGE_SELF: self, ...extraEnv };
    const srv = createPeerServer({ config:fetchImpl ? { ...config, bridge:{ url:'http://localhost:3080/mcp' } } : config, env, fetchImpl, resolveLineage: async () => applyLineage(env, ancestor),
      now: () => clock, startSweepTimer: false, bridgeClient: bridge,
      jobsFactory: spec => createPeerJobs({ ...spec, lineage: false, processStartTime: async () => null,
        ownerStartedAt: 1000 + servers.length,
        spawnImpl(_cmd, args) {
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
    c.stdout.end(c.args.includes('--output-format') && c.args.includes('stream-json')
      ? JSON.stringify({ event: 'init', conversation_id: sessionId }) + '\n' + JSON.stringify({ event: 'result', result: { response: 'done', status: 'SUCCESS' } }) + '\n'
      : JSON.stringify({ type: 'result', subtype: 'success', result: 'done', session_id: sessionId }));
    c.stderr.end(); c.emit('close', 0, null);
  };
  t.after(async () => {
    children.forEach(finish);
    for (const srv of servers.reverse()) await srv.close();
    store.close();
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
  const f = fixture(t), root = f.server(), foreign = f.server();
  const job = await f.ask(root), row = f.row(job.jobId);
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
  releaseSessionPin(f.store, { ...pin, holder:job.jobId });
  assert.deepEqual((await root.call('cleanup_run', { dryRun:false })).actions.map(a => [a.id,a.state]), [[sessionId,'deleted']]);
  await assert.rejects(readFile(raw), { code:'ENOENT' });
  assert.equal(f.store.db.prepare('SELECT reason FROM session_pins WHERE session_id=?').get(sessionId).reason, 'cleaned');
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

test('DSH hold and wake use the owned task and the persisted control revision', async t => {
  const f = fixture(t), calls = [];
  let task = { id:'dsh-task', submittedBy:'alice', sessionId, attemptId:'first', activeJobs:1, stopConfirmed:false };
  const root = f.server('codex', null, { DSH_MCP_TOKEN:'fixture' }, async (_url, options) => {
    const { name, arguments: args } = JSON.parse(options.body).params;
    calls.push({ name, args });
    if (name === 'bridge_check') return Response.json({ result:{ structuredContent:{ task, events:[] } } });
    if (name === 'bridge_pause') task = { ...task, activeJobs:0, stopConfirmed:true, project:{ status:'paused' } };
    const result = name === 'bridge_pause' ? { ...task, pause:{ accepted:true } } :
      { ...task, attemptId:'second', resume:{ accepted:true } };
    return Response.json({ result:{ structuredContent:result } });
  });
  const { treeId } = await root.call('board_status');
  f.store.upsertWorker({ workerId:'supervisor', treeId, rootTask:treeId, owner:treeId, principal:'alice', harness:'dsh',
    state:'running', controlRev:0, attemptId:'first', facts:{ taskId:task.id, sessionId, parkedReason:null,
      lastVerifiableStep:null, workspace:null, pendingCommands:[], missingEvidence:[],
      capabilities:{ supportedActions:['hold','wake'] }, resumePoint:{ route:'resume', taskId:task.id } } });
  await cmd(root, 'pause', f.row('supervisor'), 'hold');
  await until(() => statuses(root, 'pause'), receipts => receipts.at(-1) === 'acknowledged');
  assert.equal(f.row('supervisor').state, 'parked');
  await cmd(root, 'resume', f.row('supervisor'), 'wake');
  await until(() => statuses(root, 'resume'), receipts => receipts.at(-1) === 'acknowledged');
  assert.deepEqual(calls.filter(c=>c.name !== 'bridge_check'), [
    { name:'bridge_pause', args:{ taskId:task.id, requestId:'pause', reason:'Board controlRev 1' } },
    { name:'bridge_resume', args:{ taskId:task.id, requestId:'resume', reason:'Board controlRev 2' } },
  ]);
  assert.equal(f.row('supervisor').attempt_id, 'second');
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

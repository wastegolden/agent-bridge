import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { carrierSubmissionTicket, serveSubmissionBinding, submissionSocket } from '../src/board/dsh-binding.mjs';
import { BoardStore } from '../src/board/store.mjs';
import { createCarrier } from '../src/bridge-carrier.mjs';
import { loadControllerRegistry } from '../src/controller-auth.mjs';
import { normalizeProjectConfig, SupervisorProjectRuntime } from '../src/long-task.mjs';
import { createMcpHandler } from '../src/mcp.mjs';
import { normalizePeerConfig } from '../src/peer/config.mjs';
import { applyLineage } from '../src/peer/lineage.mjs';
import { createPeerServer } from '../src/peer/server.mjs';
import { BridgeService } from '../src/service.mjs';
import { TaskStore } from '../src/store.mjs';
import { BridgeSupervisor, HostReservationLedger } from '../src/supervisor.mjs';
import { makeTestDir } from './helpers/test-root.mjs';
import { lacksProcessTableAccess } from './helpers/windows-process-table.mjs';

async function until(read, predicate, timeoutMs = 6000) {
  const end = Date.now() + timeoutMs;
  let value;
  do {
    value = await read();
    if (predicate(value)) return value;
    await delay(10);
  } while (Date.now() < end);
  assert.fail('Timed out waiting for DSH state: ' + JSON.stringify(value));
}

// Real carrier, local HTTP handler, scheduler and SQLite stores. The adapter controls
// when a DSH round returns its dispatch receipt and when its model turn finishes.
async function fixture(t, { waitForInitialReceipt = false, loseResumeResponse = false, boardSubmissionMode = 'sibling' } = {}) {
  const cwd = makeTestDir('board-dsh-flow'), stateDir = path.join(cwd, 'peer');
  const store = new TaskStore({ directory: path.join(cwd, 'dsh'), ownerId: 'test-host' });
  const ledger = new HostReservationLedger({ limit: 4, id: 'board-flow' });
  const supervisor = new BridgeSupervisor({ ledger, ownerId: 'test-host' });
  const projects = new SupervisorProjectRuntime({ store, supervisor,
    config: normalizeProjectConfig({ enabled: true, maxRounds: 3, pause: true }) });
  const rounds = [], receiptGate = Promise.withResolvers();
  async function dispatch(task, callbacks, continuation) {
    rounds.push({ task, callbacks });
    const receipt = continuation || waitForInitialReceipt ? await receiptGate.promise : {};
    return { sessionId: 'session-' + task.id, attemptId: task.attemptId, requestId: 'request-' + task.attemptId,
      effectiveModel: task.effectiveModel, effectivePolicy: { enforced: true }, ...receipt };
  }
  const adapter = {
    models: async () => [{ provider: 'deepseek-official', models: [{ id: 'deepseek-flash' }] }],
    capabilities: async () => ({}), start: (task, cb) => dispatch(task, cb, false),
    continue: (task, _understanding, cb) => dispatch(task, cb, true),
    nextRound: (task, cb) => dispatch(task, cb, true),
  };
  const service = new BridgeService({ store, adapter, boardStateDir: stateDir, supervisor, projects });
  projects.attach({ service, supervisor });
  const token = 'board-dsh-flow-test-token-0123456789', tokenFile = path.join(cwd, 'test.token');
  await writeFile(tokenFile, token);
  const registry = loadControllerRegistry([{ id: 'alice', tokenFile, admin: false }]);
  const handler = createMcpHandler(service, { registry, boardSubmissionMode }), lostResponses = [];
  const httpServer = http.createServer((req, res) => {
    if (loseResumeResponse) {
      const end = res.end.bind(res);
      res.end = (body, ...args) => {
        const reply = body && JSON.parse(body);
        if (reply?.result?.structuredContent?.resume) {
          lostResponses.push(reply);
          return res.destroy();
        }
        return end(body, ...args);
      };
    }
    return handler(req, res);
  });
  httpServer.listen(0, '127.0.0.1');
  await once(httpServer, 'listening');
  const endpoint = 'http://127.0.0.1:' + httpServer.address().port + '/mcp';
  const env = { AGENT_BRIDGE_SELF: 'codex', DSH_MCP_TOKEN: token };
  const config = normalizePeerConfig({ schemaVersion: 1, stateDir, peers: {}, bridge: { url: endpoint } });
  const root = createPeerServer({ env, config, resolveLineage: async () => applyLineage(env, null), startSweepTimer: false });
  const address = submissionSocket(randomUUID());
  const closeBinding = await serveSubmissionBinding(address, stateDir, root.dshSubmissionBinding);
  let reader, reply;
  const carrier = createCarrier({ env, endpoint, watchdogEnabled: false,
    getSubmissionTicket: () => carrierSubmissionTicket(address), stdout: { write: text => { reply = JSON.parse(text); } } });
  t.after(async () => {
    receiptGate.resolve();
    await carrier.close();
    await closeBinding();
    await root.close();
    service.close();
    await projects.close();
    await new Promise(resolve => httpServer.close(resolve));
    reader?.close();
    store.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const packet = (extra, key = 'board-flow') => ({ schemaVersion: 1, idempotencyKey: key, revision: 1, projectId: 'board',
    title: 'Board flow', objective: 'Inspect the supplied directory', cwd, role: 'investigate', acceptance: ['report'],
    materials: [], contractVersion: '1', scope: { readRoots: [cwd], writeRoots: [], allowedTools: ['read'],
      allowNetwork: false, allowShell: false, allowDelegation: false }, ...extra });
  const submit = async (extra, key) => {
    await carrier.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'bridge_submit', arguments: { packet: packet(extra, key) } } }));
    assert.ok(reply.result?.structuredContent?.id, JSON.stringify(reply));
    reader ??= new BoardStore({ stateDir, readOnly: true });
    return reply.result.structuredContent.id;
  };
  // Observe the durable row directly: polling board_status must not advance a transition.
  const row = id => reader.db.prepare('SELECT state,attempt_id,control_rev FROM workers WHERE worker_id=?').get(id);
  async function command(id, commandId, action, payload = {}) {
    const r = row(id);
    return root.call('board_command', { targetWorkerId: id, expectedAttemptId: r.attempt_id,
      expectedControlRev: r.control_rev, commandId, action, payload });
  }
  const receipts = async commandId => (await root.call('board_receipt', { commandId })).receipts;
  const finish = round => round.callbacks.onResult({ text: 'finished', status: 'completed', stopConfirmed: true,
    activeJobs: 0, activeChildren: 0 });
  return { cwd, endpoint, stateDir, tokenFile, packet, store, projects, root, row, command, receipts,
    submit, rounds, receiptGate, lostResponses, finish };
}

test('sibling stdio entry points bind bridge_submit through verified process lineage', async t => {
  const f = await fixture(t);
  const configPath = path.join(f.cwd, 'peer.json');
  await writeFile(configPath, JSON.stringify({ schemaVersion: 1, stateDir: f.stateDir,
    bridge: { url: f.endpoint, credentialFile: f.tokenFile }, peers: {} }));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: f.cwd, TMP: f.cwd,
    DSH_BRIDGE_CREDENTIAL_FILE: f.tokenFile, DSH_BRIDGE_URL: f.endpoint, CODEX_THREAD_ID: randomUUID(),
    AGENT_BRIDGE_SELF: 'codex', AGENT_PEER_CONFIG: configPath };
  const processes = [];
  function stdio(script) {
    const child = spawn(process.execPath, [path.resolve(import.meta.dirname, '../bin', script), ...(script === 'bridge.mjs' ? ['--sibling-bound'] : [])], {
      env, cwd: f.cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const exited = once(child, 'close'), replies = new Map();
    processes.push({ child, exited });
    let diagnostic = '', next = 0;
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-2000); });
    createInterface({ input: child.stdout }).on('line', line => {
      const reply = JSON.parse(line);
      replies.set(reply.id, reply);
    });
    return async (method, params) => {
      const id = ++next;
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const reply = await until(() => replies.get(id), Boolean, 35000);
      if (reply.error) throw Object.assign(new Error(reply.error.message), { code: reply.error.code, data: reply.error.data });
      assert.ok(reply.result && !reply.result.isError, JSON.stringify({ reply, diagnostic }));
      return reply.result.structuredContent ?? reply.result;
    };
  }
  try {
    const carrier = stdio('bridge.mjs');
    const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } };
    await carrier('initialize', init);
    const submit = () => carrier('tools/call', { name: 'bridge_submit', arguments: { packet: f.packet({}, 'stdio') } });
    await assert.rejects(submit(), { code: -32000, data: { code: 'BOARD_TICKET_UNAVAILABLE', retryable: true } });
    assert.equal(f.store.list().length, 0);
    const peer = stdio('peer-mcp.mjs');
    await peer('initialize', init);
    assert.ok((await peer('tools/list', {})).tools.some(tool => tool.name === 'board_status'));
    assert.ok((await carrier('tools/list', {})).tools.some(tool => tool.name === 'bridge_submit'));
    const capabilities = await peer('tools/call', { name: 'peer_capabilities', arguments: {} });
    if (lacksProcessTableAccess()) {
      assert.equal(capabilities.contextError?.code, 'PEER_LINEAGE_UNAVAILABLE');
      await assert.rejects(submit(), { code: -32000, message: /Board owner did not issue a submission ticket/ });
      assert.equal(f.store.list().length, 0);
      t.diagnostic('Windows denied the CIM query. Verified carrier refusal and an empty task store.');
      return;
    }
    assert.equal(capabilities.contextError, null, JSON.stringify(capabilities.contextError));
    const submitted = await submit();
    const snapshot = await peer('tools/call', { name: 'board_status', arguments: { workerIds: [submitted.id] } });
    assert.deepEqual(snapshot.workers.map(w => [w.workerId, w.harness, w.attemptId]),
      [[submitted.id, 'dsh', submitted.attemptId]]);
  } finally {
    await Promise.all(processes.map(async ({ child, exited }) => {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 5000);
      try { assert.equal((await exited)[0], 0); }
      finally { clearTimeout(timer); }
    }));
  }
});

test('host deployment mode gates submissions without a sibling ticket', async t => {
  for (const boardSubmissionMode of ['sibling', 'standalone']) {
    const f = await fixture(t, { boardSubmissionMode });
    let reply;
    const standalone = createCarrier({ env: { DSH_BRIDGE_CREDENTIAL_FILE: f.tokenFile }, endpoint: f.endpoint,
      watchdogEnabled: false, stdout: { write: text => { reply = JSON.parse(text); } } });
    await standalone.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'bridge_submit', arguments: { packet: f.packet({}, 'no-ticket') } } }));
    await standalone.close();
    if (boardSubmissionMode === 'sibling') {
      const error = JSON.parse(reply.result.content[0].text);
      assert.equal(error.code, 'BOARD_TICKET_UNAVAILABLE');
      assert.equal(error.retryable, true);
      assert.equal(f.store.list().length, 0);
    } else {
      const task = f.store.get(reply.result.structuredContent.id);
      assert.match(task.boardBinding.treeId, /^dsh-/);
      assert.equal(task.boardBinding.parentWorkerId, null);
    }
  }
});

test('DSH needs explicit zero children and a completed dispatch before parking', async t => {
  const f = await fixture(t, { waitForInitialReceipt: true });
  const id = await f.submit({ understandingRequired: true });
  const round = await until(() => f.rounds[0], Boolean);
  f.finish(round);
  await until(() => f.store.get(id), task => task.status === 'awaiting_approval' && task.dispatchPending === true);
  await until(() => f.row(id), row => row?.state === 'parking');
  f.receiptGate.resolve();
  await until(() => f.row(id), row => row.state === 'parked');

  const unproven = await f.submit({ understandingRequired: true }, 'live-child');
  await until(() => f.store.get(unproven), task => task.status === 'running');
  f.rounds[1].callbacks.onResult({ text: 'still has a child', status: 'completed', stopConfirmed: true,
    activeJobs: 0, activeChildren: 1 });
  await until(() => f.row(unproven), row => row?.state === 'unknown');
  assert.equal(f.store.get(unproven).activeChildren, 1);
});

test('a stale adapter receipt cannot acknowledge the Board delivery of an approved round', async t => {
  const f = await fixture(t);
  const id = await f.submit({ understandingRequired: true });
  await until(() => f.store.get(id), task => task.status === 'running');
  const first = f.rounds[0];
  await f.command(id, 'instruction', 'queued', { text: 'Verify the output file.' });
  f.finish(first);
  await until(() => f.row(id), row => row?.state === 'parked');
  await f.command(id, 'approve-round', 'wake');
  await until(() => f.rounds[1], Boolean);
  f.receiptGate.resolve({ attemptId: first.task.attemptId, requestId: 'stale-receipt' });
  await until(() => f.row(id), row => row.state === 'unknown');
  for (const commandId of ['instruction', 'approve-round']) {
    const receipts = await f.receipts(commandId);
    assert.equal(receipts.at(-1).status, 'unknown');
    assert.ok(receipts.every(r => r.status !== 'acknowledged'));
  }
  assert.equal(f.store.get(id).adoptedBoardDelivery ?? null, null);
});

for (const route of ['resume', 'approve']) {
  test('real bridge_submit carries Board instructions through ' + route + ' to a verified new attempt', async t => {
    const f = await fixture(t, { loseResumeResponse: route === 'resume' });
    const project = { maxWorkers: 1, maxConcurrentWorkers: 1, maxRepairAttempts: 0, maxTotalRetries: 0,
      maxWorkerStarts: 1, maxTotalToolCalls: 50, maxRounds: 3, timeoutMs: 60000, reserveSlots: 1,
      workerScope: { readRoots: [f.cwd], writeRoots: [], allowedTools: ['read'], allowNetwork: false,
        budgets: { timeoutMs: 30000, maxToolCalls: 2, maxOutputChars: 8192 } } };
    const id = await f.submit(route === 'resume' ? { project } : { understandingRequired: true });
    const first = await until(() => f.row(id), row => row?.state === 'running');
    await until(() => f.store.get(id), task => task.status === 'running' && task.dispatchPending === false);
    f.rounds[0].callbacks.onEvent({ type: 'tool/end', name: 'read' });
    const hostEvent = f.store.events(id).find(event => event.type === 'tool/end');
    await until(async () => (await f.root.call('board_events', { workerIds: [id] })).events, events =>
      events.some(event => event.sourceKey === 'dsh-step/' + hostEvent.seq && event.attemptId === first.attempt_id));
    const visible = (await f.root.call('board_status', { workerIds: [id] })).workers;
    assert.deepEqual(visible.map(w => [w.workerId, w.harness, w.attemptId]), [[id, 'dsh', first.attempt_id]]);
    assert.equal(visible[0].facts.lastVerifiableStep.event, 'tool/end');
    const instruction = 'Inspect the second file before delivering the report.';
    await f.command(id, 'add-context', 'queued', { text: instruction });
    if (route === 'resume') {
      f.projects.workerCreate({ taskId: id, attemptId: first.attempt_id,
        args: { workerKey: 'reader', objective: 'Read one file', role: 'review', tools: ['read'] } });
      f.projects.planFinalize({ taskId: id, attemptId: first.attempt_id });
      await f.command(id, 'pause', 'hold');
      await until(() => f.store.get(id), task => task.project.status === 'pausing');
      assert.equal(f.row(id).state, 'parking');
    }
    f.finish(f.rounds[0]);
    await until(() => f.row(id), row => row.state === 'parked');
    const stopped = f.store.get(id);
    assert.deepEqual([stopped.stopConfirmed, stopped.activeJobs, stopped.activeChildren, stopped.dispatchPending],
      [true, 0, 0, false]);
    assert.equal(stopped.status, route === 'resume' ? 'paused' : 'awaiting_approval');
    assert.equal((await f.receipts('add-context')).at(-1).status, 'queued_for_boundary');

    const deliveryId = 'wake-' + route;
    await f.command(id, deliveryId, 'wake');
    if (route === 'resume') {
      const worker = await until(() => f.rounds.find(r => r.task.id !== id), Boolean);
      const lost = await until(() => f.lostResponses[0], Boolean);
      assert.equal(lost.result.structuredContent.resume.accepted, true);
      assert.deepEqual([f.store.get(id).status, f.store.get(id).attemptId], ['supervising', first.attempt_id]);
      assert.deepEqual([f.row(id).state, f.row(id).attempt_id], ['wake_pending', first.attempt_id]);
      const pending = (await f.receipts(deliveryId)).at(-1);
      assert.equal(pending.status, 'dispatched', JSON.stringify(pending));
      f.finish(worker);
    }
    const turn = await until(() => f.rounds.find(r => r.task.id === id && r.task.attemptId !== first.attempt_id), Boolean);
    assert.equal(turn.task.sessionId, stopped.sessionId);
    const waiting = f.row(id);
    assert.deepEqual([waiting.state, waiting.attempt_id], ['wake_pending', first.attempt_id]);
    assert.equal(f.store.get(id).dispatchPending, true);
    const delivery = f.store.get(id).boardDelivery;
    assert.deepEqual([delivery.deliveryId, delivery.controlRev, delivery.queued],
      [deliveryId, waiting.control_rev, [instruction]]);
    for (const token of [instruction, deliveryId, 'controlRev']) assert.ok(turn.task.prompt.includes(token), token);
    assert.equal((await f.receipts('add-context')).at(-1).status, 'dispatched');
    f.receiptGate.resolve();
    const adopted = await until(() => f.row(id), row => row.state === 'running' && row.attempt_id === turn.task.attemptId);
    assert.deepEqual((await f.receipts('add-context')).map(r => r.status),
      ['received', 'owner_claimed', 'queued_for_boundary', 'dispatched', 'acknowledged']);
    const ack = (await f.receipts(deliveryId)).at(-1);
    assert.deepEqual([ack.status, ack.evidenceRef], ['acknowledged', adopted.attempt_id]);
    assert.equal(f.store.get(id).adoptedBoardDelivery.attemptId, adopted.attempt_id);
    assert.equal(f.store.get(id).adoptedBoardDelivery.deliveryId, deliveryId);
  });
}

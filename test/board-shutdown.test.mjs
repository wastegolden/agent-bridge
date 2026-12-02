import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BoardStore } from '../src/board/store.mjs';
import { createBoardWriter } from '../src/board/observe.mjs';
import { createAttemptWriter } from '../src/board/wake.mjs';
import { normalizePeerConfig } from '../src/peer/config.mjs';
import { createPeerJobs } from '../src/peer/jobs.mjs';
import { applyLineage } from '../src/peer/lineage.mjs';
import { createPeerServer } from '../src/peer/server.mjs';
import { makeTestDir, testDir } from './helpers/test-root.mjs';

for (const route of ['peer_ask', 'wake', 'late_exit']) {
  test('shutdown drains an admitted start and records its outcome: ' + route, { timeout: 60000 }, async t => {
    const cwd = makeTestDir('board-shutdown'), stateDir = path.join(cwd, 'state');
    const env = { AGENT_BRIDGE_SELF: 'codex' };
    const config = normalizePeerConfig({ schemaVersion: 1, stateDir,
      peers: { 'claude-code': { executable: process.execPath } } });
    const children = new Map(), killed = [], entered = Promise.withResolvers(), release = Promise.withResolvers();
    let gate = route !== 'wake';
    const server = createPeerServer({ config, env, resolveLineage: async () => applyLineage(env, null),
      startSweepTimer: false, bridgeClient: { controllerIdentity: async () => ({ self: 'alice' }) },
      jobsFactory: spec => {
        const jobs = createPeerJobs({ ...spec, lineage: false, shutdownGraceMs: route === 'late_exit' ? 20 : 10000,
          spawnImpl(_command, _args, options) {
          const child = spawn(process.execPath, ['-e', `process.stdin.resume();
            process.on('message', () => {
              console.log(JSON.stringify({ type:'result', subtype:'success', result:'ok' }));
              process.disconnect();
            });`], { ...options, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
          children.set(child.pid, child);
          return child;
        }, async killTree(pid) {
          killed.push(pid);
          if (route === 'late_exit') return { ok: false, code: 'STILL_ALIVE' };
          return { ok: children.get(pid).kill() };
        } });
        return { ...jobs, async start(args) {
          if (gate) { entered.resolve(); await release.promise; }
          return jobs.start(args);
        } };
      } });
    t.after(async () => {
      release.resolve();
      for (const child of children.values()) if (child.exitCode === null && !child.signalCode) child.kill();
      await server.close();
      await rm(cwd, { recursive: true, force: true });
    });
    const ask = () => server.call('peer_ask', { target: 'claude-code', mode: 'review', cwd, prompt: 'inspect', waitMs: 0 });
    let started;
    if (route !== 'wake') started = ask();
    else {
      const { job } = await ask();
      await server.call('board_command', { commandId: 'hold', targetWorkerId: job.jobId,
        expectedControlRev: 0, expectedAttemptId: job.jobId, action: 'hold', payload: {} });
      children.get(job.pid).send('finish');
      let row;
      const deadline = Date.now() + 5000;
      do {
        [row] = (await server.call('board_status')).workers;
        if (row.state === 'parked') break;
        await delay(10);
      } while (Date.now() < deadline);
      assert.equal(row.state, 'parked');
      gate = true;
      started = server.call('board_command', { commandId: 'wake', targetWorkerId: job.jobId,
        expectedControlRev: row.controlRev, expectedAttemptId: job.jobId, action: 'wake', payload: {} });
    }
    await entered.promise;
    const closing = server.close();
    await assert.rejects(ask(), { code: 'PEER_SERVER_CLOSING' });
    await assert.rejects(server.wakeOnEvents({ workerId: 'late', events: [] }), { code: 'PEER_SERVER_CLOSING' });
    assert.equal(killed.length, 0);
    release.resolve();
    const [, response] = await Promise.all([closing, started]);
    const child = [...children.values()].at(-1);
    assert.deepEqual(killed, [child.pid]);
    if (route === 'late_exit') {
      child.send('finish');
      const file = path.join(stateDir, 'jobs', response.job.jobId, 'job.json');
      const deadline = Date.now() + 10000;
      let terminal;
      do {
        terminal = JSON.parse(await readFile(file, 'utf8'));
        if (terminal.endedAt) break;
        await delay(10);
      } while (Date.now() < deadline);
      assert.equal(terminal.status, 'cancelled');
      assert.ok(terminal.boardProjectionPending);
      return;
    }
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    const reader = new BoardStore({ stateDir, readOnly: true });
    try {
      const facts = JSON.parse(reader.db.prepare('SELECT facts FROM workers').get().facts);
      assert.equal(facts.pid, child.pid);
      assert.equal(facts.status, 'cancelled');
    } finally { reader.close(); }
  });
}

test('both SQLite writers drain accepted projections and close before returning', async t => {
  for (const create of [createBoardWriter, createAttemptWriter]) {
    const stateDir = testDir(t, 'writer-shutdown');
    const writer = create(stateDir);
    const record = { boardBinding: { principal: 'alice', treeId: 'tree', rootTask: 'root', owner: 'server',
      workerId: 'job', resumePoint: {} }, jobId: 'job', root: 'codex', target: 'claude-code', cwd: stateDir,
      mode: 'review', startedAt: 1, endedAt: null, lastHostEventAt: 1, stdoutBytes: 0,
      stderrBytes: 0, status: 'running', workspace: null, liveSteps: false, lastVerifiableStep: null };
    const writes = Array.from({ length: 16 }, (_, i) => writer.project({ ...record, stdoutBytes: i }));
    const closed = writer.close();
    await assert.rejects(writer.project(record), /closing/);
    await Promise.all([closed, ...writes]);
    const reader = new BoardStore({ stateDir, readOnly: true });
    try {
      const [worker] = reader.getSnapshot({ principal: 'alice', treeId: 'tree' }).workers;
      assert.equal(worker.facts.stdoutBytes, 15);
    } finally { reader.close(); }
  }
});

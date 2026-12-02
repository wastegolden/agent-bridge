import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { createPeerServer } from '../../src/peer/server.mjs';
import { createPeerJobs, defaultProcessStartTime } from '../../src/peer/jobs.mjs';
import { applyLineage } from '../../src/peer/lineage.mjs';
import { normalizePeerConfig } from '../../src/peer/config.mjs';

// Independent peer server with a controllable CLI. The test kills this process
// while it owns both claimed and unclaimed work in a shared Board.
if (process.argv.length === 2) process.exit(0); // node --test discovers this fixture without a parent request.
const { stateDir, cwd, ancestor, parentTimeOrigin } = JSON.parse(process.argv[2]);
const env = { AGENT_BRIDGE_SELF: 'antigravity' };
const children = [];
const server = createPeerServer({
  config: normalizePeerConfig({ schemaVersion: 1, stateDir, peers: { 'claude-code': { executable: process.execPath } } }),
  env, resolveLineage: async () => applyLineage(env, ancestor), startSweepTimer: false,
  bridgeClient: { controllerIdentity: async () => ({ self: 'alice' }) },
  jobsFactory(options) {
    const lookupStartTime = defaultProcessStartTime();
    const manager = createPeerJobs({ ...options, lineage: false,
      // Exercise PID reuse detection even when the OS hides the process table.
      processStartTime: pid => lookupStartTime(pid) ?? (pid === process.ppid ? parentTimeOrigin : null),
      spawnImpl() {
        const child = new EventEmitter();
        child.pid = process.pid;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new Writable({ write(_data, _encoding, cb) { cb(); } });
        children.push(child);
        return child;
      },
    });
    return { ...manager, start(spec) {
      if (spec.boardBinding.previous) {
        // Wake is reserved durably. Stop handling mailbox events before a
        // replacement CLI is started, until the test kills this owner.
        process.send('wake-reserved', () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0));
        return new Promise(() => {});
      }
      return manager.start(spec);
    } };
  },
});
const ids = [];
for (let i = 0; i < 3; i++) {
  const { job } = await server.call('peer_ask', { target: 'claude-code', mode: 'review', cwd, prompt: 'inspect', waitMs: 0 });
  ids.push(job.jobId);
}
process.on('message', () => {
  const child = children[2];
  child.stdout.end(JSON.stringify({ type: 'result', subtype: 'success', result: 'done' }));
  child.stderr.end();
  child.emit('close', 0, null);
});
process.send(ids);

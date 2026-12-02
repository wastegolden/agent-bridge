// src/peer/jobs.mjs
//
// Process management for peer CLI runs (contract agent-peer-v1). One job = one
// headless peer CLI process. Every job has a directory under <stateDir>/jobs/<jobId>/
// holding job.json (state), prompt.txt, stdout.log, stderr.log and result.json, so a
// result outlives the MCP server process that started it.
//
// States: running -> completed | failed, or running -> cancelling -> cancelled, or
// running -> timing_out -> timed_out. A stop request is NOT a stop: `cancelled` and
// `timed_out` are only recorded once the process has actually exited. A job whose
// owning server died while it was active is `lost` (outcome unknown, never re-run);
// a job owned by another LIVE server sharing the state directory is left alone. An
// unknown pid is never killed (pids are reused).
//
// Each started child is also recorded in the lineage ledger (src/peer/lineage.mjs) so
// an agent-peer server inside it can prove its delegation chain.

import { spawn as nodeSpawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

import { stripBridgeCredentials } from '../bridge-credentials.mjs';
import { acquireSessionPin, releaseSessionPin } from '../board/commands.mjs';
import { BoardStore } from '../board/store.mjs';
import { observePeerLine, sampleWorkspace } from '../board/observe.mjs';
import { PeerPolicyError } from './chain.mjs';
import { createAntigravityOutputParser, createCodexOutputParser, formatAntigravityInput, parseClaudeOutput } from './cli.mjs';
import { clearActive, readProcessTable, recordActive } from './lineage.mjs';

export const ACTIVE_JOB_STATES = Object.freeze(['running', 'cancelling', 'timing_out']);
export const TERMINAL_JOB_STATES = Object.freeze(['completed', 'failed', 'cancelled', 'timed_out', 'lost']);
export const JOB_STATES = Object.freeze([...ACTIVE_JOB_STATES, ...TERMINAL_JOB_STATES]);
const MAX_PARSE_BYTES = 16 * 1024 * 1024;
const MAX_STDERR_TAIL = 4000;
const MAX_TIMER_MS = 2_147_483_647;
const JOB_ID_RE = /^peer-\d{13}-[0-9a-f]{8}$/;

// Split NDJSON before decoding. A frame can span arbitrary pipe chunks, including
// a split UTF-8 character. Discard an over-limit frame through its next newline.
function byteFrames(acceptLine, onDiscard) {
  let buffer, used = 0, discarding = false;
  return {
    write(chunk) {
      for (let start = 0; start < chunk.length;) {
        const newline = chunk.indexOf(10, start);
        const end = newline < 0 ? chunk.length : newline;
        const size = used + end - start;
        if (!discarding && size > MAX_PARSE_BYTES) {
          onDiscard();
          discarding = true;
          buffer = undefined;
          used = 0;
        }
        if (!discarding) {
          if (!used && newline >= 0) {
            acceptLine(chunk.toString('utf8', start, end));
          } else if (end > start) {
            if (size > (buffer?.length ?? 0)) {
              const capacity = Math.min(MAX_PARSE_BYTES, Math.max(size, (buffer?.length ?? 512) * 2));
              const next = Buffer.allocUnsafe(capacity);
              if (used) buffer.copy(next, 0, 0, used);
              buffer = next;
            }
            chunk.copy(buffer, used, start, end);
            used = size;
          }
        }
        if (newline < 0) break;
        if (used) acceptLine(buffer.toString('utf8', 0, used));
        buffer = undefined;
        used = 0;
        discarding = false;
        start = newline + 1;
      }
    },
    end() {
      if (used) acceptLine(buffer.toString('utf8', 0, used));
      used = 0;
      buffer = undefined;
    },
  };
}

export function isBoardJobVisible(scope, job) {
  const binding = job?.boardBinding;
  return Boolean(scope?.principal && scope.treeId && binding?.principal === scope.principal &&
    binding.treeId === scope.treeId && (scope.workerIds === null || scope.workerIds?.includes(binding.workerId ?? job.jobId)));
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Kill a process tree and report whether that is known to have worked.
 * Windows: taskkill /T /F (exit 128 = no such process, i.e. already gone).
 * POSIX: the child was started detached as its own process group; signal the group.
 */
export function defaultKillTree(pid, { spawnImpl = nodeSpawn, platform = process.platform } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve({ ok: false, code: 'NO_PID' });
  if (platform === 'win32') {
    return new Promise((resolve) => {
      let killer;
      try {
        killer = spawnImpl('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', shell: false, env: stripBridgeCredentials(process.env) });
      } catch (error) {
        resolve({ ok: false, code: error?.code ?? 'E_SPAWN' });
        return;
      }
      killer.on('error', (error) => resolve({ ok: false, code: error?.code ?? 'E_SPAWN' }));
      killer.on('close', (code) => resolve(code === 0 || code === 128 ? { ok: true, code } : { ok: false, code }));
    });
  }
  return new Promise((resolve) => {
    const groupAlive = () => {
      try {
        process.kill(-pid, 0);
        return true;
      } catch (error) {
        return error?.code === 'EPERM';
      }
    };
    const signal = (sig) => {
      try {
        process.kill(-pid, sig);
        return true;
      } catch {
        try {
          process.kill(pid, sig);
          return true;
        } catch {
          return false;
        }
      }
    };
    if (!signal('SIGTERM') && !isProcessAlive(pid) && !groupAlive()) {
      resolve({ ok: true, code: 'ALREADY_GONE' });
      return;
    }
    setTimeout(() => {
      // Escalate on the whole group: a grandchild may have ignored SIGTERM.
      if (groupAlive() || isProcessAlive(pid)) signal('SIGKILL');
      setTimeout(() => {
        const gone = !groupAlive() && !isProcessAlive(pid);
        resolve(gone ? { ok: true, code: 'SIGNALLED' } : { ok: false, code: 'STILL_ALIVE' });
      }, 500).unref?.();
    }, 3000).unref?.();
  });
}

/** Owner start time and the OS process creation time may differ by this much (ms). */
export const OWNER_MATCH_WINDOW_MS = 120_000;

/**
 * Process creation time (ms) by pid from a cached OS process-table snapshot, or null
 * when unknown. The snapshot is only taken when a stale record names a live pid.
 */
export function defaultProcessStartTime() {
  let cache = null;
  return (pid) => {
    if (!cache || Date.now() - cache.at > 30_000) {
      try {
        cache = { at: Date.now(), table: readProcessTable() };
      } catch {
        cache = { at: Date.now(), table: new Map() };
      }
    }
    return cache.table.get(pid)?.createdAt ?? null;
  };
}

async function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 1)}\n`, 'utf8');
  await rename(tmp, file);
}

export function createPeerJobs({
  stateDir,
  spawnImpl = nodeSpawn,
  killTree = (pid) => defaultKillTree(pid),
  isAlive = isProcessAlive,
  now = () => Date.now(),
  maxConcurrent = 3,
  ownerPid = process.pid,
  ownerStartedAt = Math.round(Date.now() - process.uptime() * 1000),
  processStartTime = defaultProcessStartTime(),
  shutdownGraceMs = 10_000,
  lineage = true,
  logger = () => {},
  onSettled = null,
  onProgress = null,
} = {}) {
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw new PeerPolicyError('PEER_CONFIG_INVALID', 'stateDir must be absolute', { field: 'stateDir' });
  const jobsDir = path.join(stateDir, 'jobs');
  const localJobIds = new Set();
  const live = new Map(); // jobId -> entry
  let pendingStarts = 0;
  let recovered = null;
  let closingProjections = false;
  let rebuilding = null;
  let projectionRetryTimer;
  let scannedProjections = false;
  const retryFromDisk = new Set();
  const projections = new Map();

  const dirOf = (jobId) => path.join(jobsDir, jobId);
  const snapshot = (record) => JSON.parse(JSON.stringify(record));
  // Unbound jobs retain the legacy peer API, including reads of old disk records.
  const peerSnapshot = record => {
    if (record.boardBinding) return snapshot(record);
    const { boardBinding, workspace, lastVerifiableStep, initSessionId, workerClaim, stepSequence, liveSteps,
      lastHostEventAt, ...job } = record;
    return snapshot(job);
  };

  function project(record) {
    if (!onProgress || !record.boardBinding) return Promise.resolve('complete');
    const latest = snapshot(record);
    const existing = projections.get(record.jobId);
    if (existing) {
      existing.latest = latest;
      return existing.done;
    }
    const slot = { latest };
    projections.set(record.jobId, slot);
    // One write and one replacement snapshot per attempt. A retry always picks up
    // the newest bytes/state, even when settlement arrived behind a blocked write.
    slot.done = (async () => {
      let failures = 0;
      try {
        for (;;) {
          const current = slot.latest;
          try {
            await onProgress(current);
            if (slot.latest === current) return 'complete';
            failures = 0;
          } catch (error) {
            const code = error.code ?? 'BOARD_UNAVAILABLE';
            logger({ phase: 'board-progress', jobId: record.jobId, code });
            if (slot.latest !== current) failures = 0;
            // The low byte is the SQLite primary result code (BUSY=5, LOCKED=6).
            if (!['BOARD_UNAVAILABLE', 'SQLITE_BUSY', 'SQLITE_LOCKED'].includes(code) &&
                ![5, 6].includes(error.errcode & 255)) return 'refused';
            if (closingProjections || ++failures === 3) return 'retry';
            await delay(failures * 100);
          }
        }
      } finally { projections.delete(record.jobId); }
    })();
    return slot.done;
  }

  function rebuildProjections({ principal, root, owner }, discover = true) {
    if (rebuilding) return rebuilding;
    if ((!discover || scannedProjections) && !retryFromDisk.size) return;
    // Only the authenticated owner's write path replays a terminal observation.
    // A marker is persisted with the frozen snapshot before delivery, so a crash
    // after the SQL commit can only replay the same idempotent projection.
    rebuilding = (async () => {
      const ids = discover && !scannedProjections ? await listIds() : [...retryFromDisk];
      if (discover) scannedProjections = true;
      for (const jobId of ids) {
        let record;
        try { record = await readDisk(jobId); } catch (error) {
          if (error.code === 'PEER_JOB_UNKNOWN') retryFromDisk.delete(jobId);
          continue;
        }
        if (record.boardProjectionPending !== hostname() || record.endedAt == null ||
            record.root !== root || record.boardBinding?.principal !== principal ||
            (record.boardBinding.owner !== owner && await ownerStillRunning(record))) {
          retryFromDisk.delete(jobId);
          continue;
        }
        if (live.has(jobId)) continue;
        const projected = await project(record);
        if (projected === 'complete') {
          delete record.boardProjectionPending;
          await writeJsonAtomic(path.join(dirOf(jobId), 'job.json'), record);
          retryFromDisk.delete(jobId);
          if (record.boardBinding.owner === owner) void notifySettled(record);
        } else if (projected === 'retry') queueProjectionRetry(jobId, { principal, root, owner });
        else retryFromDisk.delete(jobId);
      }
    })().finally(() => { rebuilding = null; });
    return rebuilding;
  }

  function queueProjectionRetry(jobId, scope) {
    retryFromDisk.add(jobId);
    if (closingProjections || projectionRetryTimer) return;
    // An idle owner still repairs its own pending journal after a prolonged
    // lock. Readers never need to trigger writes to obtain eventual progress.
    projectionRetryTimer = setTimeout(async () => {
      projectionRetryTimer = null;
      try { await rebuildProjections(scope, false); }
      catch (error) { logger({ phase: 'board-rebuild', jobId, code: error.code ?? 'BOARD_UNAVAILABLE' }); }
      if (retryFromDisk.size) queueProjectionRetry(retryFromDisk.values().next().value, scope);
    }, 2000);
    projectionRetryTimer.unref();
  }

  // At most one timer and one in-flight progress write per job. Byte handlers only
  // update memory. A slow disk catches up to the newest snapshot on the next flush.
  function scheduleProgress(entry) {
    if (entry.ownerClosed) return;
    entry.progressDirty = true;
    if (entry.progressTimer || entry.progressBusy || entry.settled) return;
    entry.progressTimer = setTimeout(async () => {
      entry.progressTimer = null;
      entry.progressBusy = true;
      entry.progressDirty = false;
      await Promise.all([project(entry.record), persist(entry)]);
      entry.progressBusy = false;
      if (entry.progressDirty) scheduleProgress(entry);
    }, 100);
    entry.progressTimer.unref?.();
  }

  function assertJobId(jobId) {
    if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) throw new PeerPolicyError('PEER_ARGS_INVALID', 'unknown jobId format', { field: 'jobId' });
  }

  /** Serialized per live job: a later state can never be overwritten by an earlier write. */
  function persist(entry) {
    const record = snapshot(entry.record);
    entry.persistChain = entry.persistChain
      .then(() => writeJsonAtomic(path.join(dirOf(record.jobId), 'job.json'), record))
      .catch((error) => logger({ phase: 'persist', jobId: record.jobId, code: error?.code ?? 'E_PERSIST' }));
    return entry.persistChain;
  }

  async function readDisk(jobId) {
    try {
      return JSON.parse(await readFile(path.join(dirOf(jobId), 'job.json'), 'utf8'));
    } catch (error) {
      if (error?.code === 'ENOENT') throw new PeerPolicyError('PEER_JOB_UNKNOWN', `no peer job ${jobId}`, { field: 'jobId' });
      throw error;
    }
  }

  async function ownerStillRunning(record) {
    if (!isAlive(record.ownerPid)) return false;
    const started = await processStartTime(record.ownerPid);
    return started === null || !Number.isFinite(record.ownerStartedAt) ||
      Math.abs(started - record.ownerStartedAt) <= OWNER_MATCH_WINDOW_MS;
  }

  /**
   * An active record that this server does not own is `lost` only when its owner is
   * provably gone; a job of another live server sharing the state dir is left alone.
   */
  async function reconcile(record) {
    if (!ACTIVE_JOB_STATES.includes(record.status) || live.has(record.jobId)) return record;
    const ownedHere = record.ownerPid === ownerPid && record.ownerStartedAt === ownerStartedAt;
    if (!ownedHere && await ownerStillRunning(record)) return record;
    record.status = 'lost';
    record.endedAt = now();
    record.lastHostEventAt = record.endedAt;
    record.errors = [...(record.errors ?? []), 'the peer server that owned this job stopped before its outcome was recorded; the outcome is unknown and it was not re-run'];
    if (record.boardBinding) record.boardProjectionPending = hostname();
    const journal = path.join(dirOf(record.jobId), 'job.json');
    await writeJsonAtomic(journal, record);
    if (record.boardProjectionPending && await project(record) === 'complete') {
      delete record.boardProjectionPending;
      await writeJsonAtomic(journal, record);
    } else if (record.boardProjectionPending) retryFromDisk.add(record.jobId);
    return record;
  }

  async function readRecord(jobId, reconcileLost = true) {
    assertJobId(jobId);
    if (live.has(jobId)) return live.get(jobId).record;
    const record = await readDisk(jobId);
    return reconcileLost ? reconcile(record) : record;
  }

  async function listIds() {
    try {
      return (await readdir(jobsDir)).filter((name) => JOB_ID_RE.test(name)).sort().reverse();
    } catch {
      return [];
    }
  }

  /** Reconcile every stale active record once per process. */
  function recover() {
    if (!recovered) {
      recovered = (async () => {
        await mkdir(jobsDir, { recursive: true });
        let lost = 0;
        for (const jobId of await listIds()) {
          try {
            const before = await readDisk(jobId);
            const wasActive = ACTIVE_JOB_STATES.includes(before.status);
            const after = await reconcile(before);
            if (wasActive && after.status === 'lost') lost += 1;
          } catch {
            // unreadable job directories are skipped
          }
        }
        return { lost };
      })();
    }
    return recovered;
  }

  function activeCount() {
    let count = 0;
    for (const entry of live.values()) if (ACTIVE_JOB_STATES.includes(entry.record.status)) count += 1;
    return count;
  }

  async function requestKill(entry, reason) {
    const outcome = await killTree(entry.record.pid);
    if (!outcome?.ok) {
      entry.record.errors.push(`${reason}: process tree kill was not confirmed (${outcome?.code ?? 'unknown'})`);
      await persist(entry);
    }
    return outcome;
  }

  async function notifySettled(record) {
    try { await onSettled?.(snapshot(record)); }
    catch (error) { logger({ phase: 'onSettled', jobId: record.jobId, code: error?.code ?? 'E_ON_SETTLED' }); }
  }

  async function settle(entry, patch) {
    if (entry.settled) return;
    entry.settled = true;
    clearTimeout(entry.timer);
    clearTimeout(entry.progressTimer);
    const record = entry.record;
    record.lastHostEventAt = now();
    const endedAt = record.lastHostEventAt;
    let lastMessage = null;
    if (record.target === 'codex') {
      try {
        lastMessage = await readFile(path.join(dirOf(record.jobId), 'last-message.txt'), 'utf8');
      } catch {
        lastMessage = null;
      }
    }
    entry.frames?.end();
    const parsed = entry.outputParser?.finish(lastMessage)
      ?? parseClaudeOutput(Buffer.concat(entry.stdoutChunks).toString('utf8'));
    const stderrText = Buffer.concat(entry.stderrChunks).toString('utf8');
    Object.assign(record, {
      endedAt,
      sessionId: parsed.sessionId ?? record.sessionId,
      usage: parsed.usage ?? null,
      costUsd: parsed.costUsd ?? null,
      errors: [...record.errors, ...parsed.errors],
      finalMessageChars: parsed.finalMessage?.length ?? 0,
      stderrTail: stderrText.slice(-MAX_STDERR_TAIL),
      ...patch,
    });
    let terminalStatus = record.status;
    if (record.status === 'cancelling') terminalStatus = 'cancelled';
    else if (record.status === 'timing_out') terminalStatus = 'timed_out';
    else if (record.status === 'running') {
      const lostFrame = record.missingEvidence?.includes('oversizedOutputFrame');
      if (lostFrame && record.exitCode === 0 && !entry.terminalEvent) {
        record.missingEvidence.push('terminalOutcome');
        record.errors.push('No terminal outcome was observed after an oversized output frame');
      }
      terminalStatus = record.exitCode === 0 && parsed.ok && (!lostFrame || entry.terminalEvent === 'success')
        ? 'completed' : 'failed';
    }
    if (record.boardBinding) {
      record.workspace = await sampleWorkspace(record.cwd, record.workspace);
      record.boardProjectionPending = hostname();
    }
    try {
      await writeJsonAtomic(path.join(dirOf(record.jobId), 'result.json'), {
        jobId: record.jobId,
        sessionId: record.sessionId,
        finalMessage: parsed.finalMessage,
        errors: record.errors,
        usage: record.usage,
        costUsd: record.costUsd,
        eventCounts: parsed.eventCounts ?? null,
        ...(record.missingEvidence && { missingEvidence: record.missingEvidence }),
      });
    } catch (error) {
      logger({ phase: 'result', jobId: record.jobId, code: error?.code ?? 'E_PERSIST' });
    }
    record.status = terminalStatus;
    // Board terminal visibility is also a promise that peer_result on another
    // server can read this attempt's result and frozen job record.
    await persist(entry);
    // A child outliving the shutdown grace period may exit after SQLite is closed.
    // Its frozen job.json already carries the pending marker for the next owner.
    const projected = entry.ownerClosed ? 'closed' : await project(record);
    if (projected === 'complete' && record.boardProjectionPending) {
      delete record.boardProjectionPending;
      await persist(entry);
    } else if (projected === 'retry') queueProjectionRetry(record.jobId, {
      principal: record.boardBinding.principal, root: record.root, owner: record.boardBinding.owner,
    });
    if (lineage) {
      await entry.ledgerWrite;
      await clearActive(stateDir, record.pid).catch(() => undefined);
    }
    await Promise.all([entry.stdoutFile, entry.stderrFile].map((stream) => new Promise((resolve) => {
      if (!stream || stream.destroyed || stream.writableFinished) resolve();
      else stream.end(resolve);
    })));
    live.delete(record.jobId);
    for (const wake of entry.waiters) wake();
    entry.waiters.clear();
    entry.resolveSettled();
    // Observed after the job is settled and persisted. It is never awaited: a slow or
    // failing observer must not delay the terminal state or change it in any way.
    if (projected === 'complete') void notifySettled(record);
  }

  /** Reserve a job id and its directory paths before the invocation is built. */
  function allocate() {
    const jobId = `peer-${String(now()).padStart(13, '0')}-${randomBytes(4).toString('hex')}`;
    const dir = dirOf(jobId);
    return { jobId, dir, lastMessageFile: path.join(dir, 'last-message.txt') };
  }

  function logStream(file, entry, label) {
    const stream = createWriteStream(file);
    stream.on('error', (error) => {
      entry.record.errors.push(`${label} log unavailable (${error?.code ?? 'E_IO'}); output is still parsed in memory`);
    });
    return stream;
  }

  /**
   * Start one peer process. `invocation` comes from buildInvocation, `plan` from
   * planPeerCall, `env` is the already-shaped child environment. The model/effort
   * fields default to whatever the invocation actually passed to the CLI, so a caller
   * that only has an invocation cannot lose them.
   */
  async function start({
    jobId,
    invocation,
    plan,
    prompt,
    env,
    bridge = null,
    boardBinding = null,
    workspace = null,
    timeoutMs,
    title = null,
    cwd,
    sessionIdRequested = null,
    model = invocation?.model ?? null,
    modelSource = invocation?.modelSource ?? 'cli-default',
    reasoningEffort = invocation?.reasoningEffort ?? null,
    effortSource = invocation?.effortSource ?? 'cli-default',
    webSearch = invocation?.webSearch ?? null,
  }) {
    assertJobId(jobId);
    // Reserve synchronously: no await may run between the capacity check and the reservation.
    if (activeCount() + pendingStarts >= maxConcurrent) {
      throw new PeerPolicyError('PEER_BUSY', `${maxConcurrent} peer job(s) already active; wait for one to finish`, { field: 'maxConcurrentJobs' });
    }
    pendingStarts += 1;
    let entry;
    const sessionRef = { harness: plan.target, sessionId: sessionIdRequested, holder: jobId, reason: 'active_attempt' };
    let retentionStore;
    const releaseSession = () => {
      if (!retentionStore) return;
      try { releaseSessionPin(retentionStore, sessionRef); }
      catch (error) { logger({ phase: 'session-pin-release', jobId, code: error.code ?? 'BOARD_UNAVAILABLE' }); }
      finally { retentionStore.close(); retentionStore = null; }
    };
    try {
      if (sessionIdRequested !== null) {
        // Both explicit resume and Board wake reach this entry, including peer-only
        // runs. The claim and the reference contend in the same SQLite transaction.
        retentionStore = new BoardStore({ stateDir });
        acquireSessionPin(retentionStore, sessionRef);
      }
      await recover();
      const dir = dirOf(jobId);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, 'prompt.txt'), prompt, 'utf8');
      const startedAt = now();
      const record = {
        jobId,
        target: plan.target,
        mode: plan.mode,
        title,
        chain: plan.chain,
        root: plan.root,
        depth: plan.depth,
        rootTask: plan.rootTask,
        cwd,
        ...(boardBinding ? { boardBinding, workspace } : {}),
        stdoutBytes: 0,
        stderrBytes: 0,
        liveSteps: plan.target !== 'claude-code',
        lastHostEventAt: startedAt,
        lastVerifiableStep: null,
        stepSequence: 0,
        workerClaim: null,
        readOnly: invocation.readOnly,
        ...(typeof webSearch === 'boolean' ? { webSearch } : {}),
        // Public bridge status only; the credential stays exclusively in child env.
        ...(bridge === null ? {} : { bridge: { state: bridge.state, ...(bridge.reason ? { reason: bridge.reason } : {}) } }),
        // What was PASSED to the CLI. null + 'cli-default' means nothing was passed.
        model: model ?? null,
        modelSource: modelSource ?? 'cli-default',
        reasoningEffort: reasoningEffort ?? null,
        effortSource: effortSource ?? 'cli-default',
        sessionIdRequested,
        sessionId: sessionIdRequested,
        status: 'running',
        ownerPid,
        ownerStartedAt,
        pid: null,
        startedAt,
        deadlineAt: startedAt + timeoutMs,
        endedAt: null,
        exitCode: null,
        signal: null,
        errors: [],
        promptChars: prompt.length,
      };
      let resolveSettled;
      const settledPromise = new Promise((resolve) => { resolveSettled = resolve; });
      entry = {
        record,
        child: null,
        waiters: new Set(),
        stdoutChunks: [],
        outputParser: plan.target === 'antigravity' ? createAntigravityOutputParser() :
          plan.target === 'codex' ? createCodexOutputParser() : null,
        stderrChunks: [],
        settled: false,
        timer: null,
        persistChain: Promise.resolve(),
        ledgerWrite: Promise.resolve(),
        settledPromise,
        resolveSettled,
      };
      entry.stdoutFile = logStream(path.join(dir, 'stdout.log'), entry, 'stdout');
      entry.stderrFile = logStream(path.join(dir, 'stderr.log'), entry, 'stderr');
      live.set(jobId, entry);
      localJobIds.add(jobId);
    } finally {
      pendingStarts -= 1;
      if (!live.has(jobId)) releaseSession();
    }

    const record = entry.record;
    let child;
    try {
      child = spawnImpl(invocation.command, invocation.args, {
        cwd: invocation.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      releaseSession();
      record.errors.push(`spawn failed: ${error?.code ?? error?.message ?? 'E_SPAWN'}`);
      await settle(entry, { status: 'failed', exitCode: null });
      return peerSnapshot(record);
    }
    entry.child = child;
    record.pid = child.pid ?? null;
    // Every listener is attached synchronously after spawn, before any await, so an
    // early exit or error can never be emitted with nobody listening.
    if (entry.outputParser) {
      entry.frames = byteFrames(line => {
        const terminal = entry.outputParser.acceptLine(line);
        if (terminal) entry.terminalEvent = terminal;
        const frame = observePeerLine(record.target, line, now());
        if (frame) Object.assign(record, frame);
        if (frame?.lastVerifiableStep) record.stepSequence++;
        if (record.target === 'antigravity' && frame?.lastVerifiableStep?.event === 'init' && frame.sessionId && !record.initSessionId) {
          record.initSessionId = frame.sessionId;
          void persist(entry);
        }
      }, () => {
        record.missingEvidence = ['oversizedOutputFrame'];
        entry.terminalEvent = null;
      });
    }
    child.stdout?.on('data', (chunk) => {
      if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk);
      record.stdoutBytes = Math.min(Number.MAX_SAFE_INTEGER, record.stdoutBytes + Buffer.byteLength(chunk));
      record.lastHostEventAt = now();
      scheduleProgress(entry);
      if (entry.frames) entry.frames.write(chunk);
      else if (record.stdoutBytes <= MAX_PARSE_BYTES) entry.stdoutChunks.push(chunk);
    });
    child.stdout?.pipe(entry.stdoutFile, { end: false });
    entry.stdoutFile.on('error', () => child.stdout?.resume());
    child.stderr?.on('data', (chunk) => {
      record.stderrBytes = Math.min(Number.MAX_SAFE_INTEGER, record.stderrBytes + Buffer.byteLength(chunk));
      record.lastHostEventAt = now();
      scheduleProgress(entry);
      if (!entry.stderrFile.destroyed) entry.stderrFile.write(chunk);
      entry.stderrChunks.push(chunk);
      let total = entry.stderrChunks.reduce((sum, item) => sum + item.length, 0);
      while (total > MAX_STDERR_TAIL * 4 && entry.stderrChunks.length > 1) total -= entry.stderrChunks.shift().length;
    });
    child.on('error', (error) => {
      record.errors.push(`process error: ${error?.code ?? error?.message ?? 'E_PROCESS'}`);
      if (record.status === 'running') record.status = 'failed';
      void settle(entry, {});
    });
    child.on('close', (code, signal) => {
      releaseSession();
      void settle(entry, { exitCode: code, signal: signal ?? null });
    });
    child.stdin?.on('error', () => undefined);
    const initialProjection = project(record);
    const stdinPayload = invocation.inputFormat === 'stream-json' ? formatAntigravityInput(prompt) : prompt;
    child.stdin?.end(stdinPayload, 'utf8');
    if (lineage && record.pid) {
      // settle() waits for this write before clearing the entry, so a fast exit can
      // never leave a stale ledger entry behind.
      entry.ledgerWrite = recordActive(stateDir, { pid: record.pid, jobId, chain: plan.chain, target: plan.target, startedAt: record.startedAt, rootTask: plan.rootTask ?? null })
        .catch((error) => record.errors.push(`lineage ledger write failed (${error?.code ?? 'E_IO'})`));
    }
    entry.timer = setTimeout(() => {
      if (entry.settled || record.status !== 'running') return;
      record.status = 'timing_out';
      record.errors.push(`timed out after ${timeoutMs} ms`);
      void persist(entry);
      void requestKill(entry, 'timeout');
    }, Math.min(timeoutMs, MAX_TIMER_MS));
    entry.timer.unref?.();
    const [, initialProjected] = await Promise.all([entry.ledgerWrite, initialProjection]);
    if (initialProjected === 'retry' && record.boardBinding) {
      queueProjectionRetry(record.jobId, {
        principal: record.boardBinding.principal, root: record.root, owner: record.boardBinding.owner,
      });
    }
    await persist(entry);
    logger({ phase: 'start', jobId, target: plan.target, mode: plan.mode });
    return peerSnapshot(record);
  }

  async function wait(jobId, waitMs = 0, { reconcileLost = true } = {}) {
    assertJobId(jobId);
    const entry = live.get(jobId);
    if (entry && waitMs > 0 && !entry.settled) {
      await new Promise((resolve) => {
        const timer = setTimeout(done, waitMs);
        function done() {
          clearTimeout(timer);
          entry.waiters.delete(done);
          resolve();
        }
        entry.waiters.add(done);
      });
    } else if (entry && waitMs > 0) {
      // settle() has started but not finished (result, persistence and the lineage-ledger
      // clear are still being awaited): wait for it, so a caller never observes the
      // terminal status of a job whose ledger entry still exists.
      let timer;
      await Promise.race([entry.settledPromise, new Promise((resolve) => { timer = setTimeout(resolve, waitMs); })]);
      clearTimeout(timer);
    }
    return peerSnapshot(await readRecord(jobId, reconcileLost));
  }

  async function result(jobId, { offset = 0, limit = 20_000 } = {}) {
    const record = await readRecord(jobId);
    if (!TERMINAL_JOB_STATES.includes(record.status)) return { job: peerSnapshot(record), finalMessage: null, complete: false };
    let stored = null;
    try {
      stored = JSON.parse(await readFile(path.join(dirOf(jobId), 'result.json'), 'utf8'));
    } catch {
      stored = null;
    }
    if (record.status === 'lost' || stored === null) {
      return { job: peerSnapshot(record), finalMessage: null, complete: true, outcomeUnknown: true, totalChars: 0, offset: 0, nextOffset: null };
    }
    const text = typeof stored.finalMessage === 'string' ? stored.finalMessage : '';
    const start = Math.max(0, Math.min(offset, text.length));
    const slice = text.slice(start, start + limit);
    return {
      job: peerSnapshot(record),
      finalMessage: slice,
      offset: start,
      nextOffset: start + slice.length < text.length ? start + slice.length : null,
      totalChars: text.length,
      complete: true,
      outcomeUnknown: record.missingEvidence?.includes('terminalOutcome') ?? false,
    };
  }

  async function cancel(jobId) {
    assertJobId(jobId);
    const entry = live.get(jobId);
    if (!entry) {
      const record = await readRecord(jobId);
      const reason = ACTIVE_JOB_STATES.includes(record.status) ? 'owned by another live peer server' : `already ${record.status}`;
      return { job: peerSnapshot(record), cancelRequested: false, reason };
    }
    if (entry.record.status !== 'running') {
      return { job: peerSnapshot(entry.record), cancelRequested: false, reason: `already ${entry.record.status}` };
    }
    entry.record.status = 'cancelling';
    entry.record.errors.push('cancelled by the caller');
    await persist(entry);
    const kill = await requestKill(entry, 'cancel');
    // `cancelled` is recorded only when the process actually exits (see settle).
    return { job: peerSnapshot(entry.record), cancelRequested: true, killConfirmed: kill?.ok === true, stopped: entry.settled };
  }

  /** The newest job that produced `sessionId` for `target`, or null. */
  async function findSession(target, sessionId) {
    for (const entry of live.values()) {
      if (entry.record.target === target && entry.record.sessionId === sessionId) return snapshot(entry.record);
    }
    for (const jobId of await listIds()) {
      try {
        const record = await readDisk(jobId);
        if (record.target === target && record.sessionId === sessionId) return record;
      } catch {
        // skip unreadable
      }
    }
    return null;
  }

  async function list({ limit = 20, reconcileLost = true, jobIds, scope } = {}) {
    // A scoped listing only opens attempts identified by Board or started locally.
    const ids = jobIds ? [...new Set([...jobIds, ...localJobIds])].sort().reverse() : await listIds();
    const jobs = [];
    for (const jobId of ids) {
      try {
        let record = await readRecord(jobId, false);
        if (jobIds && (record.boardBinding ? !isBoardJobVisible(scope, record) : !localJobIds.has(jobId))) continue;
        if (reconcileLost) record = await reconcile(record);
        jobs.push({
          jobId: record.jobId,
          target: record.target,
          mode: record.mode,
          status: record.status,
          title: record.title,
          startedAt: record.startedAt,
          endedAt: record.endedAt,
          sessionId: record.sessionId,
          model: record.model ?? null,
          modelSource: record.modelSource ?? 'cli-default',
          reasoningEffort: record.reasoningEffort ?? null,
          effortSource: record.effortSource ?? 'cli-default',
          chain: record.chain,
          ...(record.bridge ? { bridge: record.bridge } : {}),
        });
        if (jobs.length >= Math.max(1, Math.min(limit, 200))) break;
      } catch {
        // skip unreadable job directories
      }
    }
    return jobs;
  }

  /** Stop every active job of this server and wait (bounded) for the processes to exit. */
  async function close() {
    closingProjections = true;
    clearTimeout(projectionRetryTimer);
    const entries = [...live.values()];
    for (const entry of entries) {
      if (entry.settled) continue;
      if (entry.record.status === 'running') {
        entry.record.status = 'cancelling';
        entry.record.errors.push('the peer server shut down');
      }
      void persist(entry);
      void requestKill(entry, 'shutdown');
    }
    let timer;
    await Promise.race([
      Promise.all(entries.map((entry) => entry.settledPromise)),
      new Promise((resolve) => { timer = setTimeout(resolve, shutdownGraceMs); }),
    ]);
    clearTimeout(timer);
    await Promise.all(entries.map(entry => {
      if (entry.settled) return entry.settledPromise;
      entry.ownerClosed = true;
      clearTimeout(entry.progressTimer);
      clearTimeout(entry.timer);
      entry.record.errors.push('the peer server exited before the stop was confirmed');
      return persist(entry);
    }));
    await Promise.allSettled([...projections.values()].map(slot => slot.done));
    await rebuilding;
  }

  return Object.freeze({ allocate, start, wait, result, cancel, list, recover, rebuildProjections, findSession, close, activeCount, jobsDir });
}

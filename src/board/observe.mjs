import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { BoardStore } from './store.mjs';
import { stripBridgeCredentials } from '../bridge-credentials.mjs';
import { SESSION_ID_RE } from '../peer/cli.mjs';

const run = promisify(execFile);
const excerpt = value => typeof value === 'string' ? value.slice(0, 512) : null;
const toolItems = new Set(['command_execution', 'mcp_tool_call', 'web_search', 'dynamic_tool_call']);

/** A stream frame can attest to a CLI event. Only workerClaim carries generated prose. */
export function observePeerLine(target, line, at) {
  let frame;
  try { frame = JSON.parse(line); } catch { return null; }
  if (!frame || typeof frame !== 'object') return null;
  const patch = {};
  let step;
  let session;
  if (target === 'codex') {
    const { type, item } = frame;
    if (type === 'thread.started') {
      session = frame.thread_id;
      step = { kind: 'checkpoint', event: type };
    } else if (item && (type === 'item.started' || type === 'item.completed')) {
      if (item.type === 'agent_message') {
        if (type !== 'item.completed' || typeof item.text !== 'string') return null;
        patch.workerClaim = { text: excerpt(item.text), at };
      } else if (toolItems.has(item.type)) {
        step = { kind: type === 'item.started' ? 'tool_started' : 'tool_finished',
          tool: excerpt(item.tool ?? item.type), id: excerpt(item.id),
          command: excerpt(item.command), exitCode: Number.isInteger(item.exit_code) ? item.exit_code : null };
      } else if (type === 'item.completed') {
        step = { kind: 'checkpoint', event: type, itemType: excerpt(item.type), id: excerpt(item.id) };
      }
    }
  } else if (target === 'antigravity') {
    const { event } = frame;
    if (!['init', 'step_update', 'result'].includes(event)) return null;
    session = frame.conversation_id ?? frame[event]?.conversation_id;
    step = { kind: 'checkpoint', event };
    if (event === 'step_update') {
      const update = frame.step_update;
      step.stepIndex = Number.isSafeInteger(update?.step_index) ? update.step_index : null;
      step.stepType = excerpt(update?.step_type);
      step.state = excerpt(update?.state);
    }
    if (event === 'result' && typeof frame.result?.response === 'string') {
      patch.workerClaim = { text: excerpt(frame.result.response), at };
    }
  }
  if (typeof session === 'string' && SESSION_ID_RE.test(session)) patch.sessionId = session;
  if (step) patch.lastVerifiableStep = { ...step, at };
  return Object.keys(patch).length ? patch : null;
}

/** Advance over all rows, including ignored host events, without contacting a worker. */
export function observeDshEvents(store, taskId, { after = 0, limit = 100 } = {}) {
  return summarizeDshEvents(store.events(taskId, { after, limit }), after);
}

export function summarizeDshEvents(rows, after) {
  const steps = [];
  for (const row of rows) {
    const kind = { 'attempt/claimed': 'checkpoint', 'tool/start': 'tool_started',
      'tool/end': 'tool_finished', 'task/settled': 'checkpoint' }[row.type];
    if (typeof kind !== 'string') continue;
    steps.push({ kind, event: row.type, seq: row.seq, at: row.timestamp, attemptId: row.attemptId ?? null,
      tool: excerpt(row.name), exitCode: Number.isInteger(row.exitCode) ? row.exitCode : null,
      ...(row.type === 'tool/end' ? { isError: row.isError ?? null } : {}),
      ...(row.type === 'task/settled' ? { status: row.status, stopConfirmed: row.stopConfirmed } : {}) });
  }
  return { steps, nextAfter: rows.at(-1)?.seq ?? after };
}

/** A null count means the Git command failed or a comparison base was unavailable. */
export async function sampleWorkspace(cwd, baseline = undefined, shared = false) {
  const env = stripBridgeCredentials(process.env);
  const git = async args => {
    try {
      const { stdout } = await run('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false',
        '-c', 'core.untrackedCache=false', ...args], { cwd, env, timeout: 2000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
      return stdout;
    } catch { return null; }
  };
  const [head, status] = await Promise.all([git(['rev-parse', '--verify', 'HEAD']),
    git(['status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all'])]);
  const headCommit = head?.trim() || null;
  const baseCommit = baseline === undefined ? headCommit : baseline?.baseCommit ?? null;
  let committedCount = null;
  if (baseCommit && headCommit && /^[a-f0-9]{40,64}$/.test(baseCommit)) {
    if (baseCommit === headCommit) committedCount = 0;
    else {
      const diff = await git(['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseCommit + '..' + headCommit, '--']);
      if (diff !== null) committedCount = diff.split('\0').length - 1;
    }
  }
  let stagedCount = 0, unstagedCount = 0, untrackedCount = 0;
  for (const entry of status?.split('\0') ?? []) {
    if (!entry) continue;
    if (entry.startsWith('??')) untrackedCount++;
    else {
      if (entry[0] !== ' ') stagedCount++;
      if (entry[1] !== ' ') unstagedCount++;
    }
  }
  const sharedCwdUnknownAuthor = shared || (baseline === undefined
    ? status === null || stagedCount + unstagedCount + untrackedCount > 0
    : baseline?.sharedCwdUnknownAuthor !== false);
  return { cwd, baseCommit, headCommit, committedCount, stagedCount: status === null ? null : stagedCount,
    unstagedCount: status === null ? null : unstagedCount, untrackedCount: status === null ? null : untrackedCount,
    sharedCwdUnknownAuthor };
}

export function workspaceEvidence(workspace) {
  return [...(workspace?.committedCount == null || workspace?.stagedCount == null ? ['workspace'] : []),
    ...(workspace?.sharedCwdUnknownAuthor ? ['authorship'] : [])];
}

// Private host lookups. The overlap check returns one boolean, including when
// the other occupant belongs to a different tree or controller.
export class BoardObservationIndex {
  constructor(stateDir) {
    this.db = new DatabaseSync(path.join(stateDir, 'board.sqlite'), { readOnly: true });
    this.db.exec('PRAGMA query_only=ON');
    this.delegate = this.db.prepare(`SELECT tree_id AS treeId, root_task AS rootTask FROM workers
      WHERE principal=? AND worker_id=? AND harness=? AND state='running'
      AND json_extract(facts,'$.mode')='delegate' AND json_extract(facts,'$.bridgeState')='enabled'`);
    this.visible = this.db.prepare(`SELECT worker_id AS id FROM workers WHERE principal=? AND tree_id=?
      AND (worker_id=? OR parent_worker_id=?)`);
    const scopedWorkers = `SELECT worker_id,attempt_id,facts FROM workers WHERE principal=? AND tree_id=?
      AND (? IS NULL OR worker_id=? OR parent_worker_id=?)`;
    this.peerAttempts = this.db.prepare(`WITH visible AS (${scopedWorkers} AND harness<>'dsh')
      SELECT worker_id AS id FROM visible UNION SELECT attempt_id FROM visible WHERE attempt_id IS NOT NULL
      UNION SELECT e.attempt_id FROM board_events e JOIN visible v ON v.worker_id=e.worker_id WHERE e.attempt_id IS NOT NULL`);
    this.dshTasks = this.db.prepare(`SELECT json_extract(facts,'$.taskId') AS id FROM
      (${scopedWorkers} AND harness='dsh') WHERE json_extract(facts,'$.taskId') IS NOT NULL`);
    const collation = process.platform === 'win32' ? 'COLLATE NOCASE' : '';
    this.overlap = this.db.prepare(`SELECT 1 FROM workers WHERE worker_id<>?
      AND json_extract(facts,'$.cwd') = ? ${collation}
      AND coalesce(json_extract(facts,'$.startedAt'),as_of) <= ?
      AND (json_extract(facts,'$.endedAt') >= ? OR
        (json_extract(facts,'$.endedAt') IS NULL AND state <> 'settled'))
      LIMIT 1`);
  }

  shared(worker) {
    return Boolean(this.overlap.get(worker.workerId, worker.facts.cwd,
      worker.facts.endedAt ?? Number.MAX_SAFE_INTEGER, worker.facts.startedAt ?? worker.asOf));
  }

  close() { this.db.close(); }
}

/** The synchronous SQLite writer has its own event loop, separate from CLI pipes. */
export function createBoardWriter(stateDir) {
  return createProjectionWriter(new URL(import.meta.url), { boardWriter: true, stateDir });
}

export function createProjectionWriter(url, data) {
  const pending = new Map();
  const writer = new Worker(url, { workerData: data });
  let seq = 0;
  let failure = null;
  let closing;
  let drained = false;
  writer.on('message', ({ id, code, errcode, closed }) => {
    if (closed) { drained = true; return; }
    const request = pending.get(id);
    if (code) request.reject(Object.assign(new Error('Board projection failed'), { code, errcode }));
    else request.resolve();
    pending.delete(id);
    if (!pending.size && !closing) writer.unref();
  });
  const failed = error => {
    failure = error;
    for (const request of pending.values()) request.reject(error);
    pending.clear();
  };
  writer.on('error', failed);
  writer.on('exit', code => {
    if (!drained || pending.size || code) failed(failure ?? new Error('Board writer exited before draining'));
  });
  writer.unref();
  return {
    project(record) {
      if (failure) return Promise.reject(failure);
      if (closing) return Promise.reject(new Error('Board writer is closing'));
      const id = ++seq;
      writer.ref();
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        writer.postMessage({ id, record });
      });
    },
    close() {
      if (closing) return closing;
      if (failure) return Promise.reject(failure);
      // MessagePort FIFO orders this after every previously accepted projection.
      writer.ref();
      closing = new Promise((resolve, reject) => {
        writer.once('exit', () => failure ? reject(failure) : resolve());
        writer.postMessage({ close: true });
      });
      return closing;
    },
  };
}

if (!isMainThread && workerData?.boardWriter === true) {
  let store, index;
  parentPort.on('message', ({ id, record, close }) => {
    if (close) {
      index?.close();
      store?.close();
      parentPort.postMessage({ closed: true });
      parentPort.close();
      return;
    }
    try {
      store ??= new BoardStore({ stateDir: workerData.stateDir });
      index ??= new BoardObservationIndex(workerData.stateDir);
      const state = record.status === 'lost' ? 'unknown' : record.endedAt == null ? 'running' : 'settled';
      const workspace = record.workspace;
      const worker = { ...record.boardBinding, workerId: record.jobId, owner: record.root,
        harness: record.target, attemptId: record.jobId, controlRev: 0, state, asOf: Date.now(),
        lastHostEventAt: record.lastHostEventAt, facts: { cwd: path.resolve(record.cwd),
          startedAt: record.startedAt, endedAt: record.endedAt, pid: record.pid, ownerPid: record.ownerPid, mode: record.mode,
          bridgeState: record.bridge?.state ?? null, peerRootTask: record.rootTask,
          status: record.status, sessionId: record.sessionId, parkedReason: null, pendingCommands: [],
          liveSteps: record.liveSteps, capabilities: { observe: true, liveSteps: record.liveSteps },
          stdoutBytes: record.stdoutBytes, stderrBytes: record.stderrBytes, workerClaim: record.workerClaim,
          lastVerifiableStep: record.lastVerifiableStep, workspace, missingEvidence: [] } };
      if (workspace && (state !== 'running' || record.stdoutBytes + record.stderrBytes === 0)) {
        workspace.sharedCwdUnknownAuthor ||= index.shared(worker);
      }
      worker.facts.missingEvidence = [...(record.missingEvidence ?? []), ...(state === 'unknown' ? ['owner'] : []), ...workspaceEvidence(workspace)];
      store.upsertWorker(worker);
      if (record.stepSequence) {
        store.appendEvent({ ...worker, kind: 'step', at: record.lastVerifiableStep.at,
          sourceKey: 'frame/' + record.stepSequence });
      }
      store.appendEvent({ ...worker, kind: 'worker',
        sourceKey: [record.status, record.stdoutBytes, record.stderrBytes].join('/') });
      parentPort.postMessage({ id });
    } catch (error) { parentPort.postMessage({ id, code: error.code ?? 'BOARD_UNAVAILABLE', errcode: error.errcode }); }
  });
}

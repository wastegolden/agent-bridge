import path from 'node:path';
import { hostname } from 'node:os';
import { parentPort, workerData } from 'node:worker_threads';
import { BoardStore } from './store.mjs';
import { BoardObservationIndex, createProjectionWriter, workspaceEvidence } from './observe.mjs';
import { assertWorkspaceAvailable, pinPreempt, preemptAdapter } from './preempt.mjs';
import { acquireSessionPin, releaseSessionPin, claimCommandsForOwner, appendCommandReceipt } from './commands.mjs';
import { buildInvocation, SESSION_ID_RE } from '../peer/cli.mjs';

const refusal = (code, message) => Object.assign(new Error(message), { code, status: 409 });

// All control mutations and their receipts share one BEGIN IMMEDIATE with the P3-A primitives.
function transaction(store, action) {
  return store.writeTransaction((db, at) => action({ db, at, writeTransaction: fn => fn(db, at) }));
}

function worker(tx, id) {
  const row = tx.db.prepare('SELECT * FROM workers WHERE worker_id=?').get(id);
  if (!row) throw refusal('BOARD_WORKER_NOT_FOUND', 'Worker not found');
  row.facts = JSON.parse(row.facts);
  return row;
}

function transition(tx, w, state, source) {
  tx.db.prepare('UPDATE workers SET state=?,attempt_id=?,as_of=?,facts=? WHERE worker_id=?')
    .run(state, w.attempt_id, tx.at, JSON.stringify(w.facts), w.worker_id);
  tx.db.prepare(`INSERT OR IGNORE INTO board_events(tree_id,worker_id,attempt_id,control_rev,at,kind,source_key)
    VALUES(?,?,?,?,?,'worker',?)`).run(w.tree_id, w.worker_id, w.attempt_id, w.control_rev, tx.at, source);
  w.state = state;
}

function receipt(tx, commandId, status, code = null, evidenceRef = null) {
  appendCommandReceipt(tx, { commandId, status, code, evidenceRef,
    removePending: ['acknowledged', 'unknown', 'unsupported'].includes(status) });
}

// Only the host supplies this boundary and its root-authorized dependency/approval identities.
export function requestParking(store, { workerId, attemptId, reason, resumePoint = {} }) {
  if (!['dependency', 'approval', 'instruction'].includes(reason)) throw refusal('INVALID_STATE', 'Invalid park boundary');
  transaction(store, tx => {
    const w = worker(tx, workerId);
    if (w.attempt_id !== attemptId) throw refusal('STALE_ATTEMPT', 'Worker attempt changed');
    if (w.state !== 'running') throw refusal('INVALID_STATE', 'Expected a running worker');
    const { dependencyIds = [], approvalId = null, taskPacket } = resumePoint;
    if (!Array.isArray(dependencyIds) || dependencyIds.some(id => typeof id !== 'string' || !id) ||
        (approvalId !== null && (typeof approvalId !== 'string' || !approvalId)) ||
        (taskPacket !== undefined && typeof taskPacket !== 'string')) throw refusal('BOARD_ARGS_INVALID', 'Invalid root boundary');
    w.facts.resumePoint = { ...w.facts.resumePoint, dependencyIds, approvalId, ...(taskPacket ? { taskPacket } : {}) };
    w.facts.parkedReason = reason;
    transition(tx, w, 'parking', 'parking/' + attemptId);
  });
}

function park(tx, w) {
  const f = w.facts;
  // A Claude turn without a verified session can still cold-start from its local checkpoint.
  const pinId = w.harness === 'antigravity' ? f.resumePoint.initSessionId :
    f.sessionId || (w.harness === 'claude-code' ? w.attempt_id : w.harness === 'dsh' ? f.taskId : null);
  if (!pinId) throw refusal('SESSION_UNVERIFIED', 'Missing session identity at park boundary');
  acquireSessionPin(tx, { harness: w.harness, sessionId: pinId, holder: w.worker_id, reason: 'parked' });
  f.resumePoint = { ...f.resumePoint, pinId, sessionId: f.sessionId, attemptId: w.attempt_id };
  if (w.harness === 'claude-code') f.capabilities.resumable = f.mode === 'delegate' &&
    f.resumePoint.verified === true && typeof f.sessionId === 'string' && SESSION_ID_RE.test(f.sessionId);
  transition(tx, w, 'parked', 'parked/' + w.attempt_id);
  for (const id of f.holds ?? []) receipt(tx, id, 'acknowledged', null, w.attempt_id);
}

// DSH owns the task record. Every state below is derived from a committed host
// snapshot. The Board mailbox and its attempt CAS stay under the same write lock.
export function projectDshTask(store, task) {
  const b = task.boardBinding;
  const id = task.id;
  if (!b || !store) return;
  const cwd = task.workspace?.path ?? task.packet?.cwd ?? task.cwd;
  const route = task.project?.grant?.pause ? 'resume' :
    task.packet?.understandingRequired && !task.executionApproved ? 'approve' :
    ['review','investigate'].includes(task.packet?.role ?? task.role) && !task.project ? 'followup' : null;
  if (!store.db.prepare('SELECT 1 FROM workers WHERE worker_id=?').get(id)) {
    store.upsertWorker({ ...b, workerId:id, harness:'dsh', controlRev:0, attemptId:task.attemptId, state:'ready',
      facts:{ taskId:id, ownerPid:b.ownerPid, ownerHost:b.ownerHost, ownerStartedAt:b.ownerStartedAt, cwd,
        parkedReason:null, pendingCommands:[], lastVerifiableStep:null, workspace:null, missingEvidence:[],
        capabilities:{ observe:true, supportedActions:[] }, resumePoint:{} } });
  }
  return transaction(store, tx => {
    const w = worker(tx,id), f = w.facts;
    if (w.principal !== task.submittedBy || w.owner !== b.owner || w.tree_id !== b.treeId) return;
    if (f.preempt) {
      if (!f.preempt.handoff || f.preempt.attemptId === task.attemptId) return;
      delete f.preempt;
    }
    const accepted = Number.isFinite(task.dispatchReceiptAt) && task.dispatchPending === false;
    const stopped = task.stopConfirmed === true && task.activeJobs === 0 && task.activeChildren === 0 && task.dispatchPending === false;
    const terminal = ['completed','failed','cancelled'].includes(task.status);
    const pending = f.pendingDelivery;
    if (w.state === 'wake_pending') {
      if (!pending) return;
      const adoption = task.adoptedBoardDelivery;
      const adopted = adoption?.deliveryId === pending.deliveryId && adoption.controlRev === pending.controlRev && adoption.attemptId === task.attemptId;
      const continued = [...(task.followups ?? []), ...(task.clarifications ?? [])].some(entry =>
        entry.attemptId === task.attemptId && (entry.followupId ?? entry.clarificationId) === pending.deliveryId);
      if (accepted && (adopted || continued) && (task.attemptId !== pending.previous || f.resumePoint.neverDispatched)) {
        releaseSessionPin(tx,{ harness:'dsh', sessionId:f.resumePoint.pinId, holder:id, reason:'parked' });
        w.attempt_id = task.attemptId;
        Object.assign(f, { watermark:pending.watermark, deliveredId:pending.deliveryId, pendingDelivery:null,
          pendingCommands:(f.pendingCommands ?? []).filter(id=>!pending.ids.includes(id)),
          parkedReason:null, holds:[], queue:[], wakeEvents:[] });
        transition(tx,w,'running','adopted/' + pending.deliveryId);
        for (const commandId of pending.ids) receipt(tx,commandId,'acknowledged',null,task.attemptId);
      } else {
        const isCurrentAttempt = task.attemptId !== pending.previous || f.resumePoint.neverDispatched;
        if ((isCurrentAttempt && ((terminal && task.dispatchPending === false) || task.status === 'unknown')) ||
            (task.project?.control?.resume?.requestId === pending.deliveryId &&
            task.project.control.resume.outcome === 'refused')) {
          transition(tx,w,'unknown','undelivered/' + pending.deliveryId);
          for (const commandId of pending.ids) receipt(tx,commandId,'unknown','WAKE_UNCONFIRMED');
        }
        return;
      }
    }
    const continuedDirectly = w.attempt_id !== task.attemptId && accepted;
    const endedDirectly = terminal && stopped && f.status !== task.status;
    if (w.state === 'parked' && (continuedDirectly || endedDirectly)) {
      // Direct bridge lifecycle tools can also continue or cancel this task.
      releaseSessionPin(tx,{ harness:'dsh', sessionId:f.resumePoint.pinId, holder:id, reason:'parked' });
      for (const commandId of f.queue ?? []) receipt(tx,commandId,'unknown','STALE_ATTEMPT');
      Object.assign(f,{ pendingCommands:(f.pendingCommands ?? []).filter(id=>!f.queue?.includes(id)),
        holds:[], queue:[], parkedReason:null });
      w.state='running';
    }
    if (w.state === 'parked') return;
    w.attempt_id = task.attemptId;
    Object.assign(f, { sessionId:task.sessionId ?? null, cwd, status:task.status, hostStopped:stopped,
      startedAt:task.startedAt ?? null, endedAt:task.endedAt ?? null, workspace:task.workspace ?? null });
    f.capabilities = { observe:true, liveSteps:true, supportedActions:route ? ['queued','hold','wake','preempt'] : ['preempt'] };
    Object.assign(f.resumePoint, { taskId:id, cwd, route, revision:task.revision,
      understandingHash:task.understandingHash ?? null, attemptId:task.attemptId, sessionId:f.sessionId,
      neverDispatched:!task.dispatchStarted && !f.sessionId });
    const isPaused = task.status === 'paused' && task.project?.status === 'paused';
    const waitingApproval = task.status === 'awaiting_approval';
    const unclaimed = tx.db.prepare('SELECT 1 FROM commands WHERE target=? AND expected_attempt_id=? AND consumed=0 LIMIT 1')
      .get(id, task.attemptId);
    if (stopped && !unclaimed && w.state !== 'parked' && (isPaused || waitingApproval ||
        (terminal && route === 'followup' && (f.queue?.length || f.holds?.length)))) {
      f.parkedReason ??= waitingApproval ? 'approval' : isPaused ? 'hold' : 'instruction';
      park(tx,w);
    } else {
      const state = isPaused || task.status === 'pausing' || waitingApproval || w.state === 'parking' ? 'parking' :
        task.status === 'unknown' || (terminal && !stopped) ? 'unknown' :
        terminal && !unclaimed ? 'settled' : accepted && task.status !== 'supervising' ? 'running' : 'ready';
      transition(tx,w,state,'dsh/' + task.attemptId + '/' + task.status + '/' + task.updatedAt);
    }
    tx.db.prepare('UPDATE workers SET last_host_event_at=max(coalesce(last_host_event_at,0),?) WHERE worker_id=?').run(task.updatedAt,id);
  });
}

// Called at the natural end of the headless turn. It never writes to that turn's stdin.
export function settleBoundary(store, { workerId, attemptId, completed = true, stopped = false }) {
  return transaction(store, tx => {
    const w = worker(tx, workerId);
    if (w.attempt_id !== attemptId || w.facts.preempt?.attemptId === attemptId || !['running', 'parking', 'ready'].includes(w.state)) return false;
    if (!completed) {
      transition(tx, w, stopped ? 'settled' : 'unknown', (stopped ? 'settled/' : 'unconfirmed/') + attemptId);
      for (const id of [...(w.facts.queue ?? []), ...(w.facts.holds ?? [])]) receipt(tx, id, 'unknown');
      return false;
    }
    if (w.facts.parkedReason || w.facts.queue?.length) {
      w.facts.parkedReason ??= 'instruction';
      try { park(tx, w); }
      catch (error) {
        if (!['SESSION_UNVERIFIED', 'SESSION_CLEANUP_CLAIMED'].includes(error.code)) throw error;
        transition(tx, w, 'unknown', 'park-failed/' + attemptId);
        for (const id of [...(w.facts.queue ?? []), ...(w.facts.holds ?? [])]) receipt(tx, id, 'unknown', error.code);
        return false;
      }
      return !w.facts.holds?.length && w.facts.parkedReason === 'instruction' && Boolean(w.facts.queue?.length);
    }
    transition(tx, w, 'settled', 'settled/' + attemptId);
    return false;
  });
}

export function consumeOwnerCommands(store, owner) {
  const wakes = [];
  if (!store.db.prepare('SELECT 1 FROM commands WHERE owner=? AND consumed=0 LIMIT 1').get(owner)) return wakes;
  return transaction(store, tx => {
    const commands = claimCommandsForOwner(tx, { owner });
    for (const cmd of commands) {
      const w = worker(tx, cmd.targetWorkerId);
      if (w.attempt_id !== cmd.expectedAttemptId) {
        receipt(tx, cmd.commandId, 'unknown', 'STALE_ATTEMPT');
      } else if (cmd.action === 'preempt') {
        if (preemptAdapter(w.harness, w.facts) === 'unsupported') {
          receipt(tx, cmd.commandId, 'unsupported', 'ACTION_UNSUPPORTED');
          continue;
        }
        const directory = pinPreempt(tx, w, w.facts);
        w.facts.preempt = { attemptId: w.attempt_id, commandId: cmd.commandId, directory,
          previousState: w.facts.preempt?.previousState ?? w.state,
          stopConfirmed: false, status: 'owner_claimed', ownerPid: process.pid, ownerHost: hostname() };
        transition(tx, w, 'unknown', 'preempt/' + cmd.commandId);
        wakes.push({ ...cmd, preempt: true });
      } else if (w.facts.preempt?.attemptId === w.attempt_id) {
        receipt(tx, cmd.commandId, 'unknown', 'WORKSPACE_PINNED');
      } else if (cmd.action === 'queued') {
        (w.facts.queue ??= []).push(cmd.commandId); // immutable text lives in commands.payload
        transition(tx, w, w.state, 'queued/' + cmd.commandId);
        receipt(tx, cmd.commandId, 'queued_for_boundary');
        if (w.harness === 'dsh' && w.facts.hostStopped === true && !w.facts.parkedReason &&
            ['completed','failed','cancelled','awaiting_approval'].includes(w.facts.status)) {
          w.facts.parkedReason = w.facts.status === 'awaiting_approval' ? 'approval' : 'instruction';
          park(tx,w);
        }
      } else if (cmd.action === 'hold') {
        const wasReady = w.state === 'ready';
        (w.facts.holds ??= []).push(cmd.commandId);
        w.facts.parkedReason = 'hold';
        transition(tx, w, 'parking', 'hold/' + cmd.commandId);
        receipt(tx, cmd.commandId, 'dispatched');
        if (w.harness === 'dsh') {
          wakes.push({ workerId: w.worker_id, commandId: cmd.commandId, refreshDsh:true,
            pause:w.facts.resumePoint?.route === 'resume' });
        } else if (wasReady && !w.facts.pid) {
          settleBoundary(tx, { workerId: w.worker_id, attemptId: w.attempt_id });
        }
      } else if (cmd.action === 'wake') {
        wakes.push({ workerId: w.worker_id, commandId: cmd.commandId });
      } else receipt(tx, cmd.commandId, 'unsupported', 'ACTION_UNSUPPORTED');
    }
    return wakes;
  });
}

export function assertAdmission(store, workerId, cwd) {
  const controls = store.db.prepare('PRAGMA user_version').get().user_version >= 2;
  assertWorkspaceAvailable(store, cwd, 'restart', { hasSessionPins: controls });
  if (workerId && store.db.prepare(`SELECT 1 FROM workers w WHERE worker_id=? AND
    (state IN ('parking','parked','wake_pending','unknown') ${controls ? `OR EXISTS
     (SELECT 1 FROM commands WHERE target=w.worker_id AND expected_attempt_id=w.attempt_id AND action='hold' AND consumed=0)` : ''})`).get(workerId)) {
    throw refusal('BOARD_HELD', 'Worker admission is blocked');
  }
}

export function buildWakeInvocation({ harness, resumePoint: point, peer, packet, lastMessageFile }) {
  if (harness === 'dsh') {
    const { taskId, revision, understandingHash, route } = point;
    const text = JSON.stringify(packet);
    const requestId = packet.deliveryId;
    const boardDelivery = { deliveryId:requestId, controlRev:packet.controlRev, queued:packet.queued ?? [] };
    switch (route) {
      case 'approve': return { tool: 'bridge_approve', args: { taskId, revision, understandingHash, boardDelivery } };
      case 'clarify': return { tool: 'bridge_clarify', args: { taskId, revision, understandingHash, clarificationId: requestId, text } };
      case 'followup': return { tool: 'bridge_followup', args: { taskId, revision, afterAttemptId: point.attemptId, followupId: requestId, text } };
      case 'pause':
      case 'resume': return { tool: 'bridge_' + route, args: { taskId, requestId, reason: 'Board controlRev ' + packet.controlRev,
        ...(route === 'resume' ? { boardDelivery } : {}) } };
      default: throw refusal('ACTION_UNSUPPORTED', 'Missing DSH wake route');
    }
  }
  const claude = harness === 'claude-code';
  const resumable = !claude || (point.mode === 'delegate' && point.verified === true &&
    typeof point.sessionId === 'string' && SESSION_ID_RE.test(point.sessionId) &&
    typeof point.sessionCwd === 'string' && path.relative(point.cwd, point.sessionCwd) === '');
  const sessionId = resumable ? (harness === 'antigravity' ? point.initSessionId : point.sessionId) : null;
  if (!claude && !sessionId) throw refusal('SESSION_UNVERIFIED', 'Missing verified resume session');
  const invocation = buildInvocation({ ...point, target: harness, sessionId, lastMessageFile,
    addDirs: harness === 'codex' ? [] : point.addDirs ?? [] }, peer);
  return { invocation, sessionId, resumable: Boolean(sessionId), prompt: JSON.stringify({
    ...(!sessionId ? { task: point.taskPacket } : {}), ...packet }) };
}

function acceptedEvents(f, events) {
  const point = f.resumePoint;
  const bySequence = new Map();
  for (const e of events) {
    if (!Number.isSafeInteger(e?.seq) || e.seq <= (f.watermark ?? 0) || !e.evidenceRef || typeof e.evidenceRef !== 'string') continue;
    const dependency = e.kind === 'dependency' && f.parkedReason === 'dependency' && point.dependencyIds?.includes(e.id);
    const approval = e.kind === 'approval' && f.parkedReason === 'approval' && point.approvalId && point.approvalId === e.id;
    if (dependency || approval) bySequence.set(e.seq, { kind:e.kind, seq:e.seq, id:e.id, delta:e.delta, evidenceRef:e.evidenceRef });
  }
  return [...bySequence.values()].sort((a,b) => a.seq-b.seq);
}

export function routeWakeEvents(store, { principal, treeId, workerId, events }) {
  return transaction(store, tx => {
    const w = worker(tx, workerId);
    if (w.principal !== principal || w.tree_id !== treeId) throw refusal('BOARD_SCOPE_DENIED', 'Worker outside root scope');
    if (w.state !== 'parked') return null;
    const incoming = acceptedEvents(w.facts, events);
    if (!incoming.length) return null;
    w.facts.wakeEvents = acceptedEvents(w.facts, [...(w.facts.wakeEvents ?? []), ...incoming]);
    transition(tx, w, 'parked', 'evidence/' + w.attempt_id + '/' + incoming.at(-1).seq);
    return w.owner;
  });
}

// A delivery is reserved durably before crossing the process boundary. Ambiguous launches stay unknown.
export async function dispatchWake(store, { workerId, owner, commandId, boundary = false, events = [], deliver }) {
  const reservation = transaction(store, tx => {
    const w = worker(tx, workerId), f = w.facts;
    if (w.owner !== owner) throw refusal('BOARD_SCOPE_DENIED', 'Wake belongs to another owner');
    const explicit = commandId && tx.db.prepare(`SELECT 1 FROM commands c WHERE c.command_id=? AND c.target=?
      AND c.action='wake' AND c.consumed=1 AND expected_attempt_id=? AND
      (SELECT status FROM command_receipts WHERE command_id=c.command_id ORDER BY n DESC LIMIT 1)='owner_claimed'`)
      .get(commandId, workerId, w.attempt_id);
    if (w.state !== 'parked') {
      if (explicit) receipt(tx, commandId, 'unknown', 'INVALID_STATE');
      return null;
    }
    try { assertWorkspaceAvailable(tx, f.cwd ?? f.workspace?.path ?? f.resumePoint?.cwd, 'wake'); }
    catch (e) {
      if (e.code !== 'WORKSPACE_PINNED') throw e;
      if (explicit) receipt(tx, commandId, 'unknown', e.code);
      return null;
    }
    const point = f.resumePoint;
    const delta = acceptedEvents(f, [...(f.wakeEvents ?? []), ...events]);
    const queuedIds = f.queue ?? [];
    if (!explicit && (f.holds?.length || !(delta.length || (boundary && queuedIds.length && f.parkedReason === 'instruction')))) return null;
    const queued = queuedIds.map(id => JSON.parse(tx.db.prepare('SELECT payload FROM commands WHERE command_id=?').get(id).payload).text);
    const ids = explicit ? [...queuedIds, commandId] : queuedIds;
    const watermark = delta.at(-1)?.seq ?? f.watermark ?? 0;
    const deliveryId = commandId ?? ('wake-' + w.attempt_id + '-' + w.control_rev + '-' + watermark);
    const remainingBudget = point.deadlineAt == null ? point.remainingBudget ?? null : { ...point.remainingBudget,
      milliseconds: Math.max(0, point.deadlineAt - tx.at) };
    const packet = { deliveryId, controlRev: w.control_rev, delta, queued, remainingBudget };
    if (w.harness === 'dsh') f.pendingDelivery = { deliveryId, controlRev:w.control_rev, ids, watermark, previous:w.attempt_id };
    transition(tx, w, 'wake_pending', 'dispatch/' + deliveryId);
    for (const id of ids) receipt(tx, id, 'dispatched');
    return { workerId, harness: w.harness, resumePoint: point, packet, watermark, ids, previous: w.attempt_id };
  });
  if (!reservation) return false;
  let attemptId, errorCode;
  try {
    const delivery = await deliver(reservation);
    if (reservation.harness === 'dsh' && delivery.pending) return true;
    ({ attemptId } = delivery);
    if (typeof attemptId !== 'string' || !attemptId) throw refusal('WAKE_UNCONFIRMED', 'Missing dispatch evidence');
  } catch (error) { errorCode = error.code ?? 'WAKE_UNCONFIRMED'; }
  transaction(store, tx => {
    const w = worker(tx, workerId);
    if (reservation.harness === 'dsh' && w.facts.deliveredId === reservation.packet.deliveryId) return;
    if (w.state !== 'wake_pending' || w.attempt_id !== reservation.previous) throw refusal('STALE_ATTEMPT', 'Wake reservation changed');
    if (errorCode) {
      transition(tx, w, 'unknown', 'unknown/' + reservation.packet.deliveryId);
      for (const id of reservation.ids) receipt(tx, id, 'unknown', errorCode);
      return;
    }
    releaseSessionPin(tx, { harness: w.harness, sessionId: reservation.resumePoint.pinId, holder: workerId, reason: 'parked' });
    w.attempt_id = attemptId;
    Object.assign(w.facts, { watermark: reservation.watermark, parkedReason: null, holds: [], queue: [], wakeEvents: [] });
    transition(tx, w, 'running', 'running/' + attemptId);
    for (const id of reservation.ids) receipt(tx, id, 'acknowledged', null, attemptId);
  });
  return !errorCode;
}

// Project host observations off the CLI pipe thread. The logical worker survives new physical job IDs.
function projectAttempt(store, index, record) {
  const { boardBinding: b } = record;
  const id = b.workerId;
  const workspace = record.workspace;
  const sample = { cwd: path.resolve(record.cwd), startedAt: record.startedAt, endedAt: record.endedAt,
    pid: record.pid, ownerPid: record.ownerPid, ownerStartedAt: record.ownerStartedAt, ownerHost: hostname(), mode: record.mode, bridgeState: record.bridge?.state ?? null,
    peerRootTask: record.rootTask, status: record.status, sessionId: record.sessionId, liveSteps: record.liveSteps,
    stdoutBytes: record.stdoutBytes, stderrBytes: record.stderrBytes, workerClaim: record.workerClaim,
    lastVerifiableStep: record.lastVerifiableStep, workspace };
  if (workspace && (record.endedAt != null || !record.stdoutBytes)) {
    workspace.sharedCwdUnknownAuthor ||= index.shared({ workerId: id, facts: sample });
  }
  sample.missingEvidence = [...(record.missingEvidence ?? []), ...(record.status === 'lost' ? ['owner'] : []), ...workspaceEvidence(workspace)];
  if (!store.db.prepare('SELECT 1 FROM workers WHERE worker_id=?').get(id)) {
    store.upsertWorker({ ...b, workerId: id, harness: record.target, attemptId: record.jobId, controlRev: 0,
      state: 'ready', facts: { ...sample, parkedReason: null, pendingCommands: [], resumePoint: b.resumePoint,
        capabilities: { observe: true, liveSteps: record.liveSteps, supportedActions: ['queued','hold','wake','preempt'],
          preempt: preemptAdapter(record.target, sample),
          resumable: record.target !== 'claude-code' || record.mode === 'delegate' } } });
  }
  transaction(store, tx => {
    const w = worker(tx, id);
    if (w.owner !== b.owner || w.principal !== b.principal || w.tree_id !== b.treeId) return;
    if (w.attempt_id !== record.jobId && !(w.state === 'wake_pending' && b.previous === w.attempt_id)) return;
    if (w.facts.preempt?.attemptId === record.jobId) {
      if (w.facts.preempt.handoff) return;
      const newPin = (record.sessionId && record.sessionId !== w.facts.sessionId) ||
        (record.initSessionId && !w.facts.resumePoint?.initSessionId);
      if (newPin) {
        if (record.sessionId) w.facts.sessionId = record.sessionId;
        if (record.initSessionId) (w.facts.resumePoint ??= {}).initSessionId ??= record.initSessionId;
        pinPreempt(tx, w, w.facts);
      }
      if (record.endedAt != null) Object.assign(w.facts, sample);
      if (newPin || record.endedAt != null) transition(tx, w, w.state, 'preempt/' + record.jobId + '/' + record.status);
      return;
    }
    if (['settled','parked','unknown'].includes(w.state)) return;
    Object.assign(w.facts, sample);
    const point = w.facts.resumePoint;
    if (record.target === 'antigravity') point.initSessionId = record.initSessionId ?? null;
    if (record.target === 'claude-code' && record.status === 'completed' && record.sessionId) {
      point.verified = true;
      point.sessionCwd = record.cwd;
    }
    let state = record.status === 'lost' ? 'unknown' : w.state === 'ready' ? 'running' : w.state;
    if (record.endedAt != null && state === 'running' && !w.facts.queue?.length && !w.facts.parkedReason &&
        !tx.db.prepare('SELECT 1 FROM commands WHERE target=? AND expected_attempt_id=? AND consumed=0').get(id, record.jobId)) {
      state = record.exitCode != null || record.signal != null ? 'settled' : 'unknown';
    }
    const prefix = record.jobId === id ? '' : record.jobId + '/';
    transition(tx, w, state, prefix + [record.status, record.stdoutBytes, record.stderrBytes].join('/'));
    tx.db.prepare('UPDATE workers SET last_host_event_at=max(coalesce(last_host_event_at,0),?) WHERE worker_id=?')
      .run(record.lastHostEventAt, id);
    if (record.stepSequence) store.appendEvent({ treeId: w.tree_id, workerId: id, attemptId: record.jobId,
      controlRev: w.control_rev, kind: 'step', at: record.lastVerifiableStep.at, sourceKey: prefix + 'frame/' + record.stepSequence });
  });
}

export function createAttemptWriter(stateDir) {
  return createProjectionWriter(new URL(import.meta.url), { attemptWriter: stateDir });
}

if (workerData?.attemptWriter && parentPort) {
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
      store ??= new BoardStore({ stateDir: workerData.attemptWriter });
      index ??= new BoardObservationIndex(workerData.attemptWriter);
      projectAttempt(store, index, record);
      parentPort.postMessage({ id });
    }
    catch (error) { parentPort.postMessage({ id, code: error.code ?? 'BOARD_UNAVAILABLE', errcode: error.errcode }); }
  });
}

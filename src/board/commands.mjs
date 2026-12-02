const allowedStates = new Map([
  ['queued', ['ready', 'running']], ['hold', ['ready', 'running']],
  ['preempt', ['running', 'parking']], ['wake', ['parked']],
]);
const text = value => typeof value === 'string' && value.length > 0;
const pinReasons = ['parked', 'dirty_workspace', 'active_attempt'];
export const COMMAND_CLAIM_LIMIT = 20;

function reject(code, status, message) {
  throw Object.assign(new Error(message), { code, status });
}

function encodePayload(action, payload) {
  if (!allowedStates.has(action) || !payload ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(payload))) return null;
  const keys = Reflect.ownKeys(payload);
  if (action !== 'queued') return keys.length === 0 ? '{}' : null;
  if (keys.length !== 1 || keys[0] !== 'text') return null;
  const value = payload.text;
  return text(value) && Buffer.byteLength(value) <= 8192 ? JSON.stringify({ text: value }) : null;
}

const commandSelect = `SELECT c.command_id AS commandId, c.target AS targetWorkerId,
  c.expected_attempt_id AS expectedAttemptId, c.expected_control_rev AS expectedControlRev,
  c.issuer, c.caller_worker_id AS callerWorkerId, c.owner, c.root_task AS rootTask, c.action,
  c.payload, c.created_at AS createdAt, w.tree_id AS treeId, w.principal, w.control_rev AS controlRev
  FROM commands c JOIN workers w ON w.worker_id=c.target`;

function receiptView(db, { commandId, targetWorkerId, expectedAttemptId }) {
  const receipts = db.prepare(`SELECT n, at, status, code, evidence_ref AS evidenceRef
    FROM command_receipts WHERE command_id=? ORDER BY n`).all(commandId).map(row => ({ ...row }));
  return { commandId, targetWorkerId, expectedAttemptId, receipts };
}

function recordReceipt(db, command, at, status, code = null, evidenceRef = null, removePending = false) {
  const { commandId, targetWorkerId, expectedAttemptId, treeId, controlRev } = command;
  const { n } = db.prepare(`INSERT INTO command_receipts (command_id,n,at,status,code,evidence_ref)
    SELECT ?,coalesce(max(n),0)+1,?,?,?,? FROM command_receipts WHERE command_id=? RETURNING n`)
    .get(commandId, at, status, code, evidenceRef, commandId);
  if (removePending) {
    db.prepare(`UPDATE workers SET facts=coalesce(json_remove(facts, (
      SELECT fullkey FROM json_each(workers.facts,'$.pendingCommands') WHERE value=?)), facts)
      WHERE worker_id=?`).run(commandId, targetWorkerId);
  }
  const kind = n === 1 ? 'command' : 'receipt';
  db.prepare(`INSERT INTO board_events (tree_id,worker_id,attempt_id,control_rev,at,kind,source_key)
    VALUES (?,?,?,?,?,?,?)`).run(treeId, targetWorkerId, expectedAttemptId, controlRev, at, kind,
    kind === 'command' ? 'command/' + commandId : 'receipt/' + commandId + '/' + n);
}

export function submitCommand(store, { commandId, issuer, callerWorkerId = null, principal, treeId,
  targetWorkerId, expectedControlRev, expectedAttemptId, action, payload }) {
  if (![commandId, issuer].every(text)) reject('BOARD_ARGS_INVALID', 400, 'Expected commandId and issuer');
  return store.writeTransaction((db, at) => {
    const existing = db.prepare(commandSelect + ' WHERE c.command_id=?').get(commandId);
    if (existing && existing.issuer !== issuer) reject('BOARD_COMMAND_NOT_FOUND', 404, 'Command not found');
    const json = encodePayload(action, payload);
    if (existing) {
      if (existing.callerWorkerId !== callerWorkerId || existing.principal !== principal ||
          existing.treeId !== treeId || existing.targetWorkerId !== targetWorkerId ||
          existing.expectedControlRev !== expectedControlRev || existing.expectedAttemptId !== expectedAttemptId ||
          existing.action !== action || existing.payload !== json) {
        reject('IDEMPOTENCY_CONFLICT', 409, 'Command ID already used with different fields');
      }
      return receiptView(db, existing);
    }
    if (!json || ![principal, treeId, targetWorkerId, expectedAttemptId].every(text) ||
        (callerWorkerId !== null && !text(callerWorkerId)) ||
        !Number.isSafeInteger(expectedControlRev) || expectedControlRev < 0) {
      reject('BOARD_ARGS_INVALID', 400, 'Invalid Board command fields or payload');
    }
    const worker = db.prepare(`SELECT owner,root_task,attempt_id,control_rev,state,facts FROM workers
      WHERE principal=? AND tree_id=? AND worker_id=?`).get(principal, treeId, targetWorkerId);
    if (!worker) reject('BOARD_WORKER_NOT_FOUND', 404, 'Worker not found in scope');
    if (worker.attempt_id !== expectedAttemptId) reject('STALE_ATTEMPT', 409, 'Worker attempt has changed');
    if (worker.control_rev !== expectedControlRev) reject('STALE_CONTROL_REV', 409, 'Worker revision has changed');
    const facts = JSON.parse(worker.facts);
    const supported = facts.capabilities.supportedActions;
    if (!Array.isArray(supported) || !supported.includes(action)) reject('ACTION_UNSUPPORTED', 409, 'Unsupported action');
    if (!allowedStates.get(action).includes(worker.state)) reject('INVALID_STATE', 409, 'Action unavailable in worker state');
    db.prepare(`INSERT INTO commands (command_id,issuer,caller_worker_id,owner,root_task,target,expected_control_rev,
      expected_attempt_id,action,payload,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(commandId, issuer, callerWorkerId, worker.owner, worker.root_task, targetWorkerId, expectedControlRev,
        expectedAttemptId, action, json, at);
    // Older observations require the pendingCommands fact but may carry null for unknown.
    const pending = Array.isArray(facts.pendingCommands) ? facts.pendingCommands : [];
    pending.push(commandId);
    const { controlRev } = db.prepare(`UPDATE workers SET control_rev=control_rev+1,
      facts=json_set(facts,'$.pendingCommands',json(?)) WHERE worker_id=? RETURNING control_rev AS controlRev`)
      .get(JSON.stringify(pending), targetWorkerId);
    const command = { commandId, targetWorkerId, expectedAttemptId, treeId, controlRev };
    recordReceipt(db, command, at, 'received');
    return receiptView(db, command);
  });
}

export function getCommandReceipt(store, { commandId, issuer, principal, treeId }) {
  const command = store.db.prepare(commandSelect + ' WHERE c.command_id=? AND c.issuer=? AND w.principal=? AND w.tree_id=?')
    .get(commandId, issuer, principal, treeId);
  if (!command) reject('BOARD_COMMAND_NOT_FOUND', 404, 'Command not found in scope');
  return receiptView(store.db, command);
}

export function claimCommandsForOwner(store, { owner, rootTask = null, limit = COMMAND_CLAIM_LIMIT }) {
  if (!text(owner) || (rootTask !== null && !text(rootTask)) || !Number.isSafeInteger(limit) || limit < 1) {
    reject('BOARD_ARGS_INVALID', 400, 'Expected owner, optional root task and positive limit');
  }
  return store.writeTransaction((db, at) => {
    const filter = rootTask === null ? '' : ' AND c.root_task=?';
    limit = Math.min(limit, COMMAND_CLAIM_LIMIT);
    const params = rootTask === null ? [owner, limit] : [owner, rootTask, limit];
    const commands = db.prepare(commandSelect + ' WHERE c.owner=? AND c.consumed=0' + filter +
      ' ORDER BY c.rowid LIMIT ?').all(...params);
    const consume = db.prepare('UPDATE commands SET consumed=1 WHERE command_id=?');
    return commands.map(({ payload, ...command }) => {
      consume.run(command.commandId);
      recordReceipt(db, command, at, 'owner_claimed');
      return { ...command, payload: JSON.parse(payload) };
    });
  });
}

export function appendCommandReceipt(store, { commandId, status, code = null, evidenceRef = null, removePending = false }) {
  return store.writeTransaction((db, at) => {
    const command = db.prepare(commandSelect + ' WHERE c.command_id=?').get(commandId);
    if (!command) reject('BOARD_COMMAND_NOT_FOUND', 404, 'Command not found');
    recordReceipt(db, command, at, status, code, evidenceRef, removePending);
    return receiptView(db, command);
  });
}

export function markOwnerOffline(store, { commandId, expectedOwner }) {
  return store.writeTransaction((db, at) => {
    const command = db.prepare(commandSelect + ' WHERE c.command_id=? AND c.owner=? AND c.consumed=0')
      .get(commandId, expectedOwner);
    if (!command) return false;
    db.prepare('UPDATE commands SET consumed=1 WHERE command_id=?').run(commandId);
    recordReceipt(db, command, at, 'owner_offline', null, null, true);
    return true;
  });
}

// Recover only outstanding commands of the recorded owner. A consumed command may
// already have reached the host; recording that uncertainty must never enqueue it again.
export function recoverOwnerCommands(store, { principal, treeId, parentWorkerId, currentOwner, exitedOwner, ownerIsGone }) {
  const scope = exitedOwner ? 'w.owner=?' : `w.principal=? AND w.owner<>?${treeId ? ' AND w.tree_id=?' : ''}
    ${parentWorkerId ? ' AND w.parent_worker_id=?' : ''}`;
  const params = exitedOwner ? [exitedOwner] : [principal, currentOwner, ...(treeId ? [treeId] : []), ...(parentWorkerId ? [parentWorkerId] : [])];
  const pending = store.db.prepare(`SELECT c.command_id AS id, w.owner, w.worker_id AS workerId,
    json_extract(w.facts,'$.ownerExited') AS ownerExited, json_extract(w.facts,'$.ownerHost') AS host,
    json_extract(w.facts,'$.ownerPid') AS pid, json_extract(w.facts,'$.ownerStartedAt') AS startedAt,
    CASE WHEN json_extract(w.facts,'$.preempt.commandId')=c.command_id THEN json_extract(w.facts,'$.preempt') END AS preempt,
    c.expected_attempt_id AS attemptId FROM workers w JOIN json_each(w.facts,'$.pendingCommands') p
    JOIN commands c ON c.command_id=p.value AND c.owner=w.owner AND c.target=w.worker_id WHERE ${scope}`).all(...params);
  for (const row of pending) {
    const stop = row.preempt && JSON.parse(row.preempt);
    if (!exitedOwner && !row.ownerExited) {
      const gone = ownerIsGone(stop?.ownerHost ?? row.host, stop?.ownerPid ?? row.pid, stop?.ownerStartedAt ?? row.startedAt);
      if (!gone) continue;
    }
    store.writeTransaction((db, at) => {
      const command = db.prepare(commandSelect + ' WHERE c.command_id=? AND c.owner=? AND w.owner=c.owner').get(row.id, row.owner);
      if (!command) return;
      const { status } = db.prepare('SELECT status FROM command_receipts WHERE command_id=? ORDER BY n DESC LIMIT 1').get(row.id);
      if (!['received','owner_claimed','queued_for_boundary','dispatched'].includes(status) &&
          !(command.action === 'preempt' && ['acknowledged','stop_confirmed'].includes(status))) return;
      db.prepare('UPDATE commands SET consumed=1 WHERE command_id=?').run(row.id);
      const terminal = status === 'received' || command.action === 'preempt' ? 'owner_offline' : 'unknown';
      if (stop) db.prepare(`UPDATE workers SET facts=json_set(facts,'$.preempt.status',?)
        WHERE worker_id=? AND attempt_id=? AND json_extract(facts,'$.preempt.commandId')=?`).run(terminal, row.workerId, row.attemptId, row.id);
      db.prepare(`UPDATE workers SET state='unknown', as_of=? WHERE worker_id=? AND attempt_id=? AND owner=?
        AND state<>'settled'`).run(at, row.workerId, row.attemptId, row.owner);
      recordReceipt(db, command, at, terminal, 'OWNER_OFFLINE', row.owner, true);
    });
  }
}

function checkHolder(holder, reason) {
  if (!text(holder) || !pinReasons.includes(reason)) reject('BOARD_ARGS_INVALID', 400, 'Invalid retention holder or reason');
}

export function acquireSessionPin(store, { harness, sessionId, holder, reason }) {
  checkHolder(holder, reason);
  return store.writeTransaction((db, at) => {
    if (db.prepare("SELECT 1 FROM session_pins WHERE harness=? AND session_id=? AND holder=''").get(harness, sessionId)) {
      reject('SESSION_CLEANUP_CLAIMED', 409, 'Session cleanup already claimed');
    }
    db.prepare(`INSERT INTO session_pins (harness,session_id,holder,reason,at) VALUES (?,?,?,?,?)
      ON CONFLICT DO NOTHING`).run(harness, sessionId, holder, reason, at);
  });
}

export function releaseSessionPin(store, { harness, sessionId, holder, reason }) {
  checkHolder(holder, reason);
  store.db.prepare('DELETE FROM session_pins WHERE harness=? AND session_id=? AND holder=? AND reason=?')
    .run(harness, sessionId, holder, reason);
}

export function isSessionPinned(store, { harness, sessionId }) {
  return Boolean(store.db.prepare("SELECT 1 FROM session_pins WHERE harness=? AND session_id=? AND holder<>'' LIMIT 1")
    .get(harness, sessionId));
}

// A wake publishes the new worker state in the transaction that releases its
// parked pin. The resumed raw session remains referenced until a confirmed stop.
export function sessionCleanupReasons(db, { harness, sessionId }) {
  return db.prepare(`SELECT reason FROM session_pins WHERE harness=? AND session_id=?
    UNION SELECT 'active_attempt' FROM workers WHERE harness=? AND harness<>'dsh'
      AND state IN ('wake_pending','running','parking','unknown')
      AND ? IN (json_extract(facts,'$.resumePoint.pinId'),json_extract(facts,'$.sessionId'))
    ORDER BY reason`).all(harness, sessionId, harness, sessionId).map(row => row.reason);
}

export function tryClaimSessionCleanup(store, { harness, sessionId, claim = null }) {
  return store.writeTransaction((db, at) => {
    const reasons = sessionCleanupReasons(db, { harness, sessionId });
    if (reasons.length) return { claimed: false, reasons };
    db.prepare("INSERT INTO session_pins (harness,session_id,holder,reason,at,claim) VALUES (?,?,'','cleanup_claim',?,?)")
      .run(harness, sessionId, at, claim && JSON.stringify(claim));
    return { claimed: true, reasons };
  });
}

const matchingClaim = " WHERE harness=? AND session_id=? AND holder='' AND reason='cleanup_claim' AND claim IS ?";

export function advanceSessionCleanup(store, { harness, sessionId, claim, next }) {
  return store.db.prepare('UPDATE session_pins SET claim=?' + matchingClaim)
    .run(JSON.stringify(next), harness, sessionId, JSON.stringify(claim)).changes === 1;
}

export function finishSessionCleanup(store, { harness, sessionId, cleaned, claim = null }) {
  if (typeof cleaned !== 'boolean') reject('BOARD_ARGS_INVALID', 400, 'Expected boolean cleanup result');
  return store.writeTransaction((db, at) => {
    const args = [harness, sessionId, claim && JSON.stringify(claim)];
    const result = cleaned
      ? db.prepare("UPDATE session_pins SET reason='cleaned', at=?, claim=NULL" + matchingClaim).run(at, ...args)
      : db.prepare('DELETE FROM session_pins' + matchingClaim).run(...args);
    return result.changes === 1;
  });
}

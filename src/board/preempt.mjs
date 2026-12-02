import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, realpathSync, statSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { acquireSessionPin, appendCommandReceipt, getCommandReceipt, isSessionPinned } from './commands.mjs';
import { BoardStore } from './store.mjs';
import { stripBridgeCredentials } from '../bridge-credentials.mjs';

const exec = promisify(execFile);
const error = (code, message) => Object.assign(new Error(message), { code, status: 409 });
const git = async (cwd, ...args) => (await exec('git', ['--no-optional-locks','-c','core.fsmonitor=false', ...args], {
  cwd, windowsHide: true, encoding: 'buffer',
  env: { ...stripBridgeCredentials(process.env), GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1' },
  maxBuffer: 64 * 1024 * 1024,
})).stdout;

function directoryKey(cwd) {
  if (!cwd || !path.isAbsolute(cwd)) return null;
  let directory;
  try { directory = realpathSync.native(cwd); }
  catch (e) { if (e.code !== 'ENOENT') throw e; directory = path.resolve(cwd); }
  return process.platform === 'win32' ? directory.toLowerCase() : directory;
}

export function preemptAdapter(harness, facts) {
  const adapter = facts.adapter ?? facts.resumePoint?.adapter;
  if ((adapter && !['headless','peer_cancel','dsh'].includes(adapter)) || ['queue','agentapi'].includes(facts.mode)) return 'unsupported';
  if (harness === 'dsh') return facts.taskId ? 'dsh' : 'unsupported';
  return ['codex','antigravity','claude-code'].includes(harness) && ['delegate','consult','review'].includes(facts.mode)
    ? 'peer_cancel' : 'unsupported';
}

// A host job count cannot account for processes detached by an operator command profile.
export function confirmedDshStop(task) {
  const policy = task?.effectivePolicy;
  return task?.stopConfirmed === true && task.activeJobs === 0 && task.activeChildren === 0 &&
    task.dispatchPending === false && ['cancelled','failed','completed'].includes(task.status) &&
    policy?.enforced === true && policy.requested?.allowShell === false && policy.requested.allowDelegation === false &&
    policy.enforcement?.backgroundJobs === 'denied (no backgroundJobs grant)' &&
    policy.enforcement.childSessions === 'denied (no childSessions grant)' && !task.project;
}

// Also called at ingress, before an owner has to be alive to claim the command.
export function pinPreempt(tx, w, facts) {
  const directory = directoryKey(facts.workspace?.path ?? facts.cwd ?? facts.workspace?.cwd ?? facts.resumePoint?.cwd);
  if (directory) {
    const operations = tx.db.prepare("SELECT substr(session_id,11) AS directory FROM session_pins WHERE holder GLOB 'git-operation/*' AND session_id LIKE 'workspace:%'").all();
    if (operations.some(row => overlaps(row.directory, directory) || overlaps(directory, row.directory))) {
      throw error('WORKSPACE_PINNED', 'Preemption blocked by a running Git operation');
    }
  }
  for (const sessionId of new Set([directory && 'workspace:' + directory, facts.sessionId, facts.resumePoint?.initSessionId].filter(Boolean))) {
    acquireSessionPin(tx, { harness: w.harness, sessionId, holder: w.worker_id, reason: 'dirty_workspace' });
  }
  return directory;
}

function overlaps(a, b) {
  const rel = path.relative(a, b);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export function assertWorkspaceAvailable(store, cwd, operation, { includeActivePeers = false, hasSessionPins = true } = {}) {
  const directory = directoryKey(cwd);
  if (!directory) return;
  const pins = hasSessionPins ? `SELECT substr(session_id,11) AS directory FROM session_pins
    WHERE reason='dirty_workspace' AND session_id LIKE 'workspace:%' UNION ` : '';
  const held = store.db.prepare(pins + `SELECT json_extract(facts,'$.preempt.directory') AS directory FROM workers
    WHERE json_extract(facts,'$.preempt.stopConfirmed')=0`).all();
  if (includeActivePeers) {
    const peers = store.db.prepare(`SELECT coalesce(json_extract(facts,'$.workspace.path'),json_extract(facts,'$.cwd'),
      json_extract(facts,'$.workspace.cwd'),json_extract(facts,'$.resumePoint.cwd')) AS directory
      FROM workers WHERE harness<>'dsh' AND state IN ('ready','running','parking','wake_pending','unknown')`).all();
    for (const peer of peers) held.push({ directory: directoryKey(peer.directory) });
  }
  if (held.some(row => row.directory && (overlaps(row.directory, directory) || overlaps(directory, row.directory)))) {
    throw error('WORKSPACE_PINNED', operation + ' blocked by an overlapping Board workspace');
  }
}

// Runs in the DSH host, which shares the peer Board but has its own TaskStore.
export function assertTaskWorkspaceAvailable(stateDir, task, operation, targetRepository) {
  const writeRoots = operation === 'dispatch' ? task.effectivePacket.scope.writeRoots : null;
  if (writeRoots?.length === 0) return;
  if (!stateDir || !statSync(path.join(stateDir, 'board.sqlite'), { throwIfNoEntry: false })) return;
  const board = new BoardStore({ stateDir, readOnly: true });
  try {
    // A v1 reader has worker observations; v2 introduced session_pins.
    const hasSessionPins = board.db.prepare('PRAGMA user_version').get().user_version >= 2;
    if (!writeRoots && hasSessionPins && task.sessionId && isSessionPinned(board, { harness: 'dsh', sessionId: task.sessionId })) {
      throw error('WORKSPACE_PINNED', operation + ' blocked by a Board session pin');
    }
    for (const cwd of writeRoots ?? [task.workspace?.path ?? task.packet?.cwd, targetRepository].filter(Boolean)) {
      assertWorkspaceAvailable(board, cwd, operation, { includeActivePeers: true, hasSessionPins });
    }
  } finally { board.close(); }
}

// A committed workspace pin covers the entire child-process lifetime without
// holding SQLite's write lock while Git runs. Preemption competes in its own
// BEGIN IMMEDIATE transaction and can retry after this holder releases.
export function claimGitWorkspaces(stateDir, task, operation, directories) {
  const board = new BoardStore({ stateDir });
  const holder = 'git-operation/' + randomUUID();
  try {
    board.writeTransaction((db, at) => {
      if (task.sessionId && isSessionPinned(board, { harness:'dsh', sessionId:task.sessionId })) {
        throw error('WORKSPACE_PINNED', operation + ' blocked by a Board session pin');
      }
      const tx = { db, writeTransaction: fn => fn(db, at) };
      const roots = new Set(directories.map(directoryKey));
      for (const root of roots) assertWorkspaceAvailable(board, root, operation, { includeActivePeers:true });
      for (const root of roots) acquireSessionPin(tx, { harness:'dsh', sessionId:'workspace:' + root, holder, reason:'dirty_workspace' });
    });
  } catch (err) { board.close(); throw err; }
  return () => {
    try { board.db.prepare("DELETE FROM session_pins WHERE harness='dsh' AND holder=? AND reason='dirty_workspace'").run(holder); }
    finally { board.close(); }
  };
}

// Git emits NUL-separated paths, including newlines and tabs within names.
function paths(bytes) {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes).split('\0').filter(Boolean);
}

async function hashFile(file) {
  const hash = createHash('sha256');
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest('hex');
}

const diffArgs = ['--binary','--full-index','--no-ext-diff','--no-textconv','--no-renames','--relative'];

// The default handoff retains the original worktree and index in place. If a host
// requests a backup, publish its manifest only after replaying both layers.
export async function preserveWorkspace(cwd, { backupRoot } = {}) {
  const directory = await realpath(cwd);
  const head = (await git(directory, 'rev-parse','--verify','HEAD')).toString().trim();
  const staged = paths(await git(directory, 'diff','--cached','--no-renames','--name-only','-z','--relative','--','.'));
  const unstaged = paths(await git(directory, 'diff','--no-renames','--name-only','-z','--relative','--','.'));
  const names = paths(await git(directory, 'ls-files','--others','--exclude-standard','-z','--','.'));
  const untracked = [];
  let backup;
  if (backupRoot) {
    const root = await realpath(backupRoot);
    if (overlaps(directory, root)) throw error('PRESERVATION_SCOPE', 'Backup must be outside the original directory');
    if ((await git(directory, 'rev-parse','--show-prefix')).toString().trim())
      throw error('PRESERVATION_SCOPE', 'A separate Git backup requires the authorized worktree root');
    backup = await mkdtemp(path.join(root, 'preempt-'));
  }
  for (const name of names) {
    const source = path.resolve(directory, name);
    if (!overlaps(directory, source) || !(await lstat(source)).isFile() ||
        path.relative(source, await realpath(source)) !== '') throw error('PRESERVATION_SCOPE', 'Untracked entry is not an in-scope regular file');
    const sha256 = await hashFile(source);
    if (backup) {
      const destination = path.join(backup, 'untracked', name);
      await mkdir(path.dirname(destination), { recursive: true });
      await copyFile(source, destination);
      if (await hashFile(destination) !== sha256) throw error('PRESERVATION_CHANGED', 'Untracked file changed during backup');
    }
    untracked.push({ path: name, sha256 });
  }
  const manifest = { directory, head, staged, unstaged, untracked };
  if (!backup) return manifest;
  const replay = path.join(backup, 'reconstructed');
  await git(backup, 'clone','--no-local','--no-checkout','--',directory,replay);
  for (const [key, fallback] of [['core.autocrlf','false'],['core.eol','native']]) {
    const value = await git(directory,'config','--default',fallback,'--get',key);
    await git(replay,'config',key,value.toString().trim());
  }
  await git(replay, '-c','core.hooksPath=' + path.join(backup,'no-hooks'),'checkout','--detach',head);
  for (const layer of ['staged','unstaged']) {
    const options = layer === 'staged' ? ['--cached'] : [];
    const patch = await git(directory, 'diff', ...options, ...diffArgs,'--','.');
    const patchFile = path.join(backup, layer + '.patch');
    await writeFile(patchFile, patch, { flag: 'wx' });
    if (patch.length) await git(replay, 'apply', ...(layer === 'staged' ? ['--index'] : []), '--binary','--whitespace=nowarn',patchFile);
    const restored = await git(replay, 'diff', ...options, ...diffArgs,'--','.');
    if (!restored.equals(await readFile(patchFile))) throw error('PRESERVATION_CHANGED', 'Reconstructed Git layer differs from source');
  }
  for (const file of untracked) {
    const destination = path.join(replay, file.path);
    await mkdir(path.dirname(destination), { recursive: true });
    await copyFile(path.join(backup,'untracked',file.path), destination);
    if (await hashFile(destination) !== file.sha256) throw error('PRESERVATION_CHANGED','Reconstructed untracked file differs');
  }
  // Git can normalize line endings or apply filters. Compare actual working
  // bytes as well as the index and both patches before reporting success.
  for (const name of new Set([...staged,...unstaged])) {
    const original = path.join(directory,name), restored = path.join(replay,name);
    const stat = await lstat(original).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (stat && (!overlaps(directory,await realpath(path.dirname(original))) ||
        !overlaps(replay,await realpath(path.dirname(restored))))) throw error('PRESERVATION_SCOPE','Tracked entry leaves the worktree');
    if (!stat) {
      if (await lstat(restored).catch(e => { if (e.code !== 'ENOENT') throw e; })) throw error('PRESERVATION_CHANGED','Expected a deletion');
    } else if (stat.isSymbolicLink()) {
      if (await readlink(original) !== await readlink(restored)) throw error('PRESERVATION_CHANGED','Restored link differs');
    } else if (!stat.isFile() || await hashFile(original) !== await hashFile(restored)) {
      throw error('PRESERVATION_CHANGED','Restored working bytes differ');
    }
  }
  await writeFile(path.join(backup,'manifest.json'), JSON.stringify(manifest), { flag: 'wx' });
  return { ...manifest, backup };
}

// All asynchronous completions compare both the physical attempt and the last
// durable receipt. A retry is a read, even if an owner died after dispatch.
function advancePreempt(store, input, from, status, { code = null, proof = null, artifact = null } = {}) {
  const { commandId, expectedAttemptId, targetWorkerId, owner } = input;
  return store.writeTransaction((db, at) => {
    const row = db.prepare(`SELECT w.*, (SELECT status FROM command_receipts WHERE command_id=c.command_id
      ORDER BY n DESC LIMIT 1) AS receipt FROM commands c JOIN workers w ON w.worker_id=c.target
      WHERE c.command_id=? AND c.action='preempt' AND c.target=? AND c.owner=w.owner AND c.owner=?
      AND c.consumed=1 AND c.expected_attempt_id=w.attempt_id AND w.attempt_id=?`)
      .get(commandId, targetWorkerId, owner, expectedAttemptId);
    if (!row || row.receipt !== from) return null;
    const facts = JSON.parse(row.facts);
    if (facts.preempt?.commandId !== commandId) return null;
    if (proof) facts.preempt.stopConfirmed = true;
    if (artifact) facts.preempt.artifact = artifact;
    facts.preempt.status = code === 'STOP_UNCONFIRMED' ? 'stop_unconfirmed' : status;
    let state = facts.preempt.stopConfirmed ? 'settled' : 'unknown';
    if (status === 'unsupported') {
      state = facts.preempt.previousState ?? (facts.parkedReason ? 'parking' : 'running');
      delete facts.preempt;
      db.prepare("DELETE FROM session_pins WHERE harness=? AND holder=? AND reason='dirty_workspace'").run(row.harness, targetWorkerId);
    }
    db.prepare('UPDATE workers SET facts=?,state=?,as_of=? WHERE worker_id=?').run(JSON.stringify(facts),state,at,targetWorkerId);
    appendCommandReceipt({ writeTransaction: fn => fn(db, at) }, { commandId, status, code,
      evidenceRef: artifact?.backup ?? artifact?.directory ?? proof, removePending: !['dispatched','acknowledged','stop_confirmed'].includes(status) });
    return { harness: row.harness, principal: row.principal, facts, ...input };
  });
}

export async function dispatchPreempt(store, input, { stop, backupRoot } = {}) {
  const advance = (...args) => advancePreempt(store, input, ...args);
  const target = advance('owner_claimed','dispatched');
  if (!target) return;
  let outcome;
  try { outcome = await stop(target); }
  catch (e) {
    advance('dispatched', e.code === 'OWNER_OFFLINE' ? 'owner_offline' : e.code === 'ACTION_UNSUPPORTED' ? 'unsupported' : 'unknown', { code: e.code ?? 'STOP_UNKNOWN' });
    return;
  }
  if (!outcome.acknowledged) { advance('dispatched','unknown',{ code:'STOP_UNCONFIRMED' }); return; }
  if (!advance('dispatched','acknowledged')) return;
  if (outcome.stopConfirmed !== true || !outcome.evidenceRef || target.harness !== 'dsh') {
    advance('acknowledged','unknown',{ code:'STOP_UNCONFIRMED' });
    return;
  }
  const confirmed = advance('acknowledged','stop_confirmed',{ proof:outcome.evidenceRef });
  if (!confirmed) return;
  try {
    const artifact = await preserveWorkspace(confirmed.facts.preempt.directory, { backupRoot });
    advance('stop_confirmed','artifact_preserved',{ artifact });
  } catch (e) { advance('stop_confirmed','unknown',{ code:e.code ?? 'PRESERVATION_UNVERIFIED' }); }
}

export async function handoffPreempt(store, lookup, artifactRef, { readTask, backupRoot }) {
  const view = getCommandReceipt(store, lookup);
  const { commandId, targetWorkerId, expectedAttemptId } = view;
  const last = view.receipts.at(-1);
  if (last.code === 'ARTIFACT_HANDED_OFF') {
    if (last.evidenceRef !== artifactRef) throw error('ARTIFACT_MISMATCH','This handoff already accepted a different artifact');
    return { commandId, attemptId:expectedAttemptId, artifactRef, at:last.at };
  }
  const row = store.db.prepare('SELECT harness,owner,facts FROM workers WHERE worker_id=? AND attempt_id=?')
    .get(targetWorkerId, expectedAttemptId);
  const facts = row && JSON.parse(row.facts);
  const p = facts?.preempt;
  if (p?.commandId !== commandId || p.attemptId !== expectedAttemptId) throw error('STALE_ATTEMPT','Preemption no longer owns this attempt');
  const input = { ...view, owner: row.owner };
  let status = last.status;
  if (!p.stopConfirmed && row.harness === 'dsh' && ['unknown','owner_offline'].includes(status) &&
      view.receipts.some(r => r.status === 'dispatched')) {
    const task = await readTask(facts.taskId);
    if (task?.id !== facts.taskId || task.attemptId !== expectedAttemptId || task.submittedBy !== lookup.principal ||
        !confirmedDshStop(task)) throw error('STOP_UNCONFIRMED','Host has not confirmed this attempt stopped');
    if (!advancePreempt(store,input,status,'stop_confirmed',{ proof:JSON.stringify([task.id,task.attemptId]) })) {
      throw error('STALE_ATTEMPT','Preemption changed while verifying the host');
    }
    status = 'stop_confirmed';
  } else if (!p.stopConfirmed) {
    throw error('STOP_UNCONFIRMED','Missing verified settlement');
  }
  if (!p.artifact) {
    const artifact = await preserveWorkspace(p.directory, { backupRoot });
    if (!advancePreempt(store,input,status,'artifact_preserved',{ artifact })) throw error('STALE_ATTEMPT','Artifact reservation changed');
  }
  return store.writeTransaction((db, at) => {
    const current = db.prepare('SELECT tree_id,control_rev,facts FROM workers WHERE worker_id=? AND attempt_id=? AND owner=?')
      .get(targetWorkerId, expectedAttemptId, row.owner);
    const preempt = current && JSON.parse(current.facts).preempt;
    if (preempt?.commandId !== commandId || preempt.stopConfirmed !== true || preempt.status !== 'artifact_preserved') {
      throw error('STALE_ATTEMPT','Settlement or artifact reservation changed');
    }
    if (![preempt.artifact.directory, preempt.artifact.backup].includes(artifactRef) ||
        (preempt.handoff && preempt.handoff.artifactRef !== artifactRef)) throw error('ARTIFACT_MISMATCH','Expected the preserved artifact for this command');
    if (preempt.handoff) return preempt.handoff;
    const handoff = { commandId, attemptId:expectedAttemptId, artifactRef, at };
    db.prepare("UPDATE workers SET facts=json_set(facts,'$.preempt.handoff',json(?)),as_of=? WHERE worker_id=?")
      .run(JSON.stringify(handoff), at, targetWorkerId);
    db.prepare("DELETE FROM session_pins WHERE harness=? AND holder=? AND reason='dirty_workspace'").run(row.harness, targetWorkerId);
    appendCommandReceipt({writeTransaction: fn => fn(db,at)}, {commandId,status:'artifact_preserved',code:'ARTIFACT_HANDED_OFF',evidenceRef:artifactRef});
    db.prepare("INSERT INTO board_events(tree_id,worker_id,attempt_id,control_rev,at,kind,source_key) VALUES(?,?,?,?,?,'pin',?)")
      .run(current.tree_id, targetWorkerId, expectedAttemptId, current.control_rev, at, 'handoff/' + commandId);
    return handoff;
  });
}

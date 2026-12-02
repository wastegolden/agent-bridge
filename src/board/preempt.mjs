import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createReadStream, realpathSync } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { acquireSessionPin, appendCommandReceipt } from './commands.mjs';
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

// Also called at ingress, before an owner has to be alive to claim the command.
export function pinPreempt(tx, w, facts) {
  const directory = directoryKey(facts.workspace?.path ?? facts.cwd ?? facts.workspace?.cwd ?? facts.resumePoint?.cwd);
  for (const sessionId of new Set([directory && 'workspace:' + directory, facts.sessionId, facts.resumePoint?.initSessionId].filter(Boolean))) {
    acquireSessionPin(tx, { harness: w.harness, sessionId, holder: w.worker_id, reason: 'dirty_workspace' });
  }
  return directory;
}

function overlaps(a, b) {
  const rel = path.relative(a, b);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export function assertWorkspaceAvailable(store, cwd, operation) {
  const directory = directoryKey(cwd);
  if (!directory) return;
  const held = store.db.prepare(`SELECT substr(session_id,11) AS directory FROM session_pins
    WHERE reason='dirty_workspace' AND session_id LIKE 'workspace:%'
    UNION SELECT json_extract(facts,'$.preempt.directory') FROM workers
    WHERE json_extract(facts,'$.preempt.stopConfirmed')=0`).all();
  if (held.some(row => row.directory && (overlaps(row.directory, directory) || overlaps(directory, row.directory)))) {
    throw error('WORKSPACE_PINNED', operation + ' blocked by workspace preemption');
  }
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
export async function dispatchPreempt(store, input, { stop, backupRoot } = {}) {
  const { commandId, expectedAttemptId, targetWorkerId, owner } = input;
  function advance(from, status, { code = null, proof = null, artifact = null } = {}) {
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
      db.prepare('UPDATE workers SET facts=?,state=?,as_of=? WHERE worker_id=?').run(JSON.stringify(facts),
        facts.preempt.stopConfirmed ? 'settled' : 'unknown', at, targetWorkerId);
      appendCommandReceipt({ writeTransaction: fn => fn(db, at) }, { commandId, status, code,
        evidenceRef: artifact?.backup ?? artifact?.directory ?? proof, removePending: !['dispatched','acknowledged','stop_confirmed'].includes(status) });
      return { harness: row.harness, principal: row.principal, facts, ...input };
    });
  }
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

// src/peer/sweeper.mjs
//
// Retention sweeper for accepted-result records (contract agent-bridge-1.5.0-w3b2).
//
// Every closed ROOT task owns:
//   * one durable Markdown record inside its project (the file at `record.path`), and
//   * one `record` event in `<stateDir>/records-index.jsonl` listing the raw harness
//     sessions of that task ({harness:'dsh'|'codex'|'claude-code'|'antigravity', id, source, revision?, submittedBy?})
//     together with the instant its raw sessions become eligible (`eligibleAt`; null means
//     "keep forever").
//
// This module deletes those raw sessions after `eligibleAt`. The index is the ONLY source
// of session ids: the sweeper never scans a filesystem for sessions and never guesses one.
// An id is touched only after it has been validated for its harness.
//
// Bounds:
//   * Owned records require their authenticated owner. In ownerless records, local peer
//     sessions need no bridge; DSH sessions require identity and dossier ownership.
//     Unavailable identity, foreign ownership and unavailable clients only produce reports.
//   * Deleted/archived sessions are final. Skipped sessions and failures exhausted after
//     `maxAttempts` events need an explicit, reasoned retry, recorded in the index.
//   * A session still referenced by another record that is kept (`keep: true`) or not yet
//     due (no finite eligibleAt, or one later than now) is never acted on for an older
//     record: it is reported 'skipped' with NOTE_SESSION_STILL_REFERENCED. Within one
//     sweep the same session is acted on at most once, even when several due records name
//     it. This applies to every harness, not only dsh.
//   * The record file is the evidence that the result was captured. When it is missing the
//     record's actionable sessions are NOT cleaned: they are reported (and, outside dryRun,
//     recorded) as 'skipped' with the note 'record file missing'.
//   * Validation runs before any side effect: codex and claude-code ids must be UUIDs and a
//     dsh `source` must be a nonblank string without path separators, otherwise the session
//     is reported 'failed' / 'invalid id' and neither a client nor the filesystem is used.
//
// Modes:
//   * dryRun (the default): no action API is called and nothing is written. Every action
//     first passes the read-only identity/legacy dossier ownership checks.
//     that would be attempted carries state 'planned'. Three determinations are local and
//     call-free, so they keep their real outcome even in dryRun: an invalid id
//     ('failed' / 'invalid id'), a session still referenced by a kept/not-yet-due record
//     ('skipped' / NOTE_SESSION_STILL_REFERENCED) and a due record whose record file is
//     missing ('skipped' / 'record file missing').
//   * dryRun === false: each finished action appends exactly ONE `{kind:'session'}` index
//     event immediately after it, except report-only deferred actions. An interrupted sweep cannot repeat a
//     deletion that already completed.
//
// Harness actions:
//   * codex       -> 'delete'  : codexThreads.archive(id) then codexThreads.remove(id).
//   * claude-code -> 'delete'  : remove `<claudeProjectsDir>/<project>/<id>.jsonl` and, when
//                                present, the sibling directory `<project>/<id>` (recursive).
//   * antigravity -> 'delete'  : remove `<antigravityDataDir>/brain/<id>` (recursive),
//                                `presence/<id>.lock`, `conversations/<id>.db-wal`/`-shm`,
//                                and `conversations/<id>.db` last.
//   * dsh         -> 'archive' : bridge.archive(source, revision), then bridge.cleanup(source,
//                                {dryRun:false}); a cleanup failure never fails the session.
//
// Codex clients are created (and closed) by the caller. Every filesystem touch goes through
// `fsImpl`, an optional bag of node:fs/promises overrides, so this module can be driven
// without a real Codex CLI, a real Claude Code install or a real index.
//
// Exported surface: sweepRecords (see SWEEPER_EXPORTS).

import { appendFile, mkdir, readdir, readFile, rm, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import path from 'node:path';
import { BoardStore } from '../board/store.mjs';
import { advanceSessionCleanup, tryClaimSessionCleanup, finishSessionCleanup, sessionCleanupReasons } from '../board/commands.mjs';

import { PeerPolicyError } from './chain.mjs';
import { isProcessAlive } from './jobs.mjs';
import { appendIndexEvent, INDEX_FILE, readIndex } from './records.mjs';

const ARGS_CODE = 'PEER_ARGS_INVALID';

const CODEX = 'codex';
const CLAUDE = 'claude-code';
const ANTIGRAVITY = 'antigravity';
const DSH = 'dsh';

/** The exact id shape shared by Codex thread ids, Claude Code session ids and Antigravity conversation ids. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Failures a session may accumulate before the sweeper stops retrying it. */
const DEFAULT_MAX_ATTEMPTS = 3;
/** Every note is bounded so one large error cannot bloat the index. */
const MAX_NOTE_CHARS = 300;

const NOTE_RECORD_FILE_MISSING = 'record file missing';
const NOTE_INVALID_ID = 'invalid id';
const NOTE_CODEX_UNAVAILABLE = 'codex client unavailable';
const NOTE_CLAUDE_DIR_UNAVAILABLE = 'claude projects dir unavailable';
const NOTE_ANTIGRAVITY_DIR_UNAVAILABLE = 'antigravity data dir unavailable';
const NOTE_CLAUDE_FILE_MISSING = 'session file not found';
const NOTE_CLAUDE_AMBIGUOUS = 'ambiguous';
const NOTE_BRIDGE_UNAVAILABLE = 'bridge unavailable';
const NOTE_UNSUPPORTED_HARNESS = 'unsupported harness';
/** A session named by a record that is still kept or not yet eligible must survive. */
const NOTE_SESSION_STILL_REFERENCED = 'session still referenced by another record';
const activeClaims = new Set();

/** The exported names of this module, so a caller can assert the surface. */
export const SWEEPER_EXPORTS = Object.freeze(['sweepRecords']);

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNotFound(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function boundNote(value) {
  const text = typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
  return text.length > MAX_NOTE_CHARS ? text.slice(0, MAX_NOTE_CHARS) : text;
}

/** `code: message`, bounded, for any thrown error. */
function errorNote(error) {
  const code = typeof error?.code === 'string' && error.code !== ''
    ? error.code
    : typeof error?.name === 'string' && error.name !== '' ? error.name : 'error';
  const message = typeof error?.message === 'string' ? error.message : String(error);
  return boundNote(`${code}: ${message}`);
}

/** The error CODE alone (message only as a fallback) for a tolerated cleanup failure. */
function errorCodeOf(error) {
  if (typeof error?.code === 'string' && error.code !== '') return boundNote(error.code);
  return boundNote(typeof error?.message === 'string' ? error.message : String(error));
}

/** Transport/auth/client availability does not consume a session's business retries. */
function isUnavailable(error) {
  const code = error?.code;
  const bridgeCode = error?.detail?.code;
  return code === 'PEER_BRIDGE_UNAVAILABLE'
    || (code === 'PEER_BRIDGE' && (bridgeCode == null || ['AUTH_UNAVAILABLE', 'TASK_NOT_OWNED', 'OVERRIDE_REASON_REQUIRED'].includes(bridgeCode)))
    || ['AUTH_UNAVAILABLE', 'TASK_NOT_OWNED', 'OVERRIDE_REASON_REQUIRED', 'PEER_CODEX_APP_SERVER_TIMEOUT',
      'EACCES', 'EPERM', 'EBUSY', 'ENOENT', 'ENOTDIR', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(code)
    || (code === 'PEER_CODEX_APP_SERVER' && error?.detail?.rpcCode == null);
}

/** True when an archive error means "this task is already archived", which is success here. */
function isAlreadyArchived(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  if (/archiv/i.test(code) && /already/i.test(code)) return true;
  const message = typeof error?.message === 'string' ? error.message : '';
  return /already (been )?archived/i.test(message);
}

function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

/** A dsh source is a bridge task id: nonblank and free of path separators. */
function isDshSource(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  return !/[/\\]/.test(value);
}

function actionForHarness(harness) {
  if (harness === CODEX || harness === CLAUDE || harness === ANTIGRAVITY) return 'delete';
  if (harness === DSH) return 'archive';
  return 'skip';
}

/** The failure-event key of one session: recordId + harness + id, exactly as folded. */
function sessionKeyOf(recordId, harness, id) {
  const recordPart = recordId === null || recordId === undefined ? '' : String(recordId);
  return `${recordPart}\u0000${harness}\u0000${id}`;
}

/**
 * The reference key of one session, deliberately WITHOUT the record: whether a session
 * may be acted on depends on every record that names it, not just the due one.
 */
function sessionRefKey(harness, id) {
  const harnessPart = typeof harness === 'string' ? harness : '';
  const idPart = typeof id === 'string' ? id : '';
  return `${harnessPart}\u0000${idPart}`;
}

async function entryExists(target, statImpl) {
  try {
    await statImpl(target);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

async function isDirectoryEntry(target, statImpl) {
  try {
    const info = await statImpl(target);
    return typeof info?.isDirectory === 'function' ? info.isDirectory() : false;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * Read the raw index once and count `failed` session events per session. The folded index
 * (readIndex) only remembers the LAST state of a session, so the retry limit needs the raw
 * event stream to know how many attempts have already failed.
 */
function countFailureEvents(raw) {
  const counts = new Map();
  for (const line of String(raw ?? '').split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isObject(event) || event.kind !== 'session') continue;
    const harness = typeof event.harness === 'string' ? event.harness : '';
    const id = typeof event.id === 'string' ? event.id : '';
    const key = sessionKeyOf(event.recordId, harness, id);
    if (event.state === 'pending' && event.retry?.source === 'cleanup_run') counts.set(key, 0);
    if (event.state === 'failed') counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * The immediate subdirectories of `claudeProjectsDir` that hold a FILE named `<id>.jsonl`.
 * Exactly one level below the root is inspected; nothing deeper is ever searched, and a
 * directory that merely has the file's name is not a session file. An unreadable root
 * propagates to the report-only availability handler.
 */
async function findClaudeSessionDirs(root, id, readdirImpl) {
  const projects = await readdirImpl(root, { withFileTypes: true });
  const matches = [];
  for (const project of projects) {
    const projectIsDirectory = typeof project?.isDirectory === 'function' ? project.isDirectory() : true;
    if (!projectIsDirectory) continue;
    const dir = path.join(root, project.name);
    let children;
    try {
      children = await readdirImpl(dir, { withFileTypes: true });
    } catch (error) {
      if (isNotFound(error)) continue;
      throw error;
    }
    for (const child of children) {
      if (child?.name !== `${id}.jsonl`) continue;
      const childIsFile = typeof child.isFile === 'function' ? child.isFile() : true;
      if (!childIsFile) continue;
      matches.push(dir);
    }
  }
  return matches;
}

/** A string for the (JSON-safe) outcome of bridge.cleanup. */
function describeOutcome(outcome) {
  if (outcome === undefined) return null;
  if (typeof outcome === 'string') return boundNote(outcome);
  if (typeof outcome === 'number' || typeof outcome === 'boolean') return String(outcome);
  try {
    const json = JSON.stringify(outcome);
    return json === undefined ? 'cleanup outcome is not serialisable' : boundNote(json);
  } catch {
    return 'cleanup outcome is not serialisable';
  }
}

function archiveFailureNote(outcome) {
  const reason = typeof outcome.reason === 'string' && outcome.reason !== ''
    ? outcome.reason
    : typeof outcome.error?.message === 'string' && outcome.error.message !== ''
      ? outcome.error.message
      : 'archive returned archived=false';
  return boundNote(reason);
}

async function deleteCodexThread(id, deps) {
  const action = 'delete';
  const client = deps.codexThreads;
  if (client === null || client === undefined) {
    return { action, state: 'deferred', note: NOTE_CODEX_UNAVAILABLE };
  }
  try {
    deps.advanceClaim?.('archive');
    try { await client.archive(id); }
    catch (error) { if (!isAlreadyArchived(error)) throw error; }
    deps.advanceClaim?.('delete');
    const removed = await client.remove(id);
    if (deps.boardClaim && removed !== true) return { action, state: 'deferred', uncertain: true, note: 'Thread deletion unconfirmed' };
    return { action, state: 'deleted', note: null };
  } catch (error) {
    return { action, state: isUnavailable(error) ? 'deferred' : 'failed', uncertain: true, note: errorNote(error) };
  }
}

async function deleteClaudeSession(id, deps) {
  const action = 'delete';
  const root = deps.claudeProjectsDir;
  if (root === null || root === undefined) {
    return { action, state: 'deferred', note: NOTE_CLAUDE_DIR_UNAVAILABLE };
  }
  try {
    if (!(await isDirectoryEntry(root, deps.stat))) {
      return { action, state: 'deferred', note: NOTE_CLAUDE_DIR_UNAVAILABLE };
    }
    const matches = await findClaudeSessionDirs(root, id, deps.readdir);
    if (matches.length === 0) return { action, state: 'skipped', note: NOTE_CLAUDE_FILE_MISSING };
    if (matches.length > 1) return { action, state: 'failed', note: NOTE_CLAUDE_AMBIGUOUS };
    const dir = matches[0];
    deps.advanceClaim?.('delete', { dir });
    // The .jsonl file is how the next sweep finds this session again, so it is removed
    // last: a sibling directory that cannot be removed yet (EBUSY, EPERM) leaves the
    // session findable and deferred instead of stranding the directory forever.
    const sibling = path.join(dir, id);
    if (await isDirectoryEntry(sibling, deps.stat)) {
      await deps.rm(sibling, { recursive: true, force: true });
    }
    await deps.rm(path.join(dir, `${id}.jsonl`));
    return { action, state: 'deleted', note: null };
  } catch (error) {
    return { action, state: isUnavailable(error) ? 'deferred' : 'failed', uncertain: deps.boardClaim?.stage === 'delete', note: errorNote(error) };
  }
}

async function deleteAntigravitySession(id, deps) {
  const action = 'delete';
  const root = deps.antigravityDataDir;
  if (root === null || root === undefined) {
    return { action, state: 'deferred', note: NOTE_ANTIGRAVITY_DIR_UNAVAILABLE };
  }
  try {
    if (!(await isDirectoryEntry(root, deps.stat))) {
      return { action, state: 'deferred', note: NOTE_ANTIGRAVITY_DIR_UNAVAILABLE };
    }
    const conversationsDir = path.join(root, 'conversations');
    if (!(await isDirectoryEntry(conversationsDir, deps.stat))) {
      return { action, state: 'deferred', note: NOTE_ANTIGRAVITY_DIR_UNAVAILABLE };
    }
    const dbFile = path.join(conversationsDir, `${id}.db`);
    let dbInfo;
    try {
      dbInfo = await deps.stat(dbFile);
    } catch (error) {
      if (isNotFound(error)) return { action, state: 'skipped', note: NOTE_CLAUDE_FILE_MISSING };
      throw error;
    }
    if (typeof dbInfo?.isFile === 'function' && !dbInfo.isFile()) {
      return { action, state: 'skipped', note: NOTE_CLAUDE_FILE_MISSING };
    }
    deps.advanceClaim?.('delete', { dir: root });
    // The .db file is how the next sweep finds this session again, so it is removed last:
    // a brain directory or sidecar that cannot be removed yet (EBUSY, EPERM) leaves the
    // session findable and deferred instead of stranding artifacts forever.
    const brainDir = path.join(root, 'brain', id);
    if (await isDirectoryEntry(brainDir, deps.stat)) {
      await deps.rm(brainDir, { recursive: true, force: true });
    }
    for (const sidecar of [
      path.join(root, 'presence', `${id}.lock`),
      path.join(conversationsDir, `${id}.db-wal`),
      path.join(conversationsDir, `${id}.db-shm`),
    ]) {
      if (await entryExists(sidecar, deps.stat)) {
        await deps.rm(sidecar, { force: true });
      }
    }
    await deps.rm(dbFile);
    return { action, state: 'deleted', note: null };
  } catch (error) {
    return { action, state: isUnavailable(error) ? 'deferred' : 'failed', uncertain: deps.boardClaim?.stage === 'delete', note: errorNote(error) };
  }
}

async function archiveDshTask(source, revision, deps) {
  const action = 'archive';
  const client = deps.bridge;
  if (client === null || client === undefined) {
    return { action, state: 'deferred', note: NOTE_BRIDGE_UNAVAILABLE };
  }
  // DSH archives by task ID. Verify that the claim covers the session this task would archive.
  if (deps.boardClaim) {
    let dossier;
    try { dossier = await client.dossier(source); }
    catch (error) { return { action, state: 'deferred', note: errorNote(error) }; }
    if (dossier?.sessionId !== deps.boardClaim.sessionId) return { action, state: 'deferred', note: 'DSH session binding changed' };
  }
  try {
    deps.advanceClaim?.('archive');
    const outcome = await client.archive(source, revision === undefined ? null : revision);
    if (isObject(outcome) && outcome.archived === false) {
      return { action, state: 'failed', uncertain: outcome.outcome === 'unknown', note: archiveFailureNote(outcome) };
    }
    if (deps.boardClaim && outcome?.archived !== true) return { action, state: 'deferred', uncertain: true, note: 'Archive unconfirmed' };
  } catch (error) {
    // "Already archived" is the outcome we wanted, not a failure.
    if (!isAlreadyArchived(error)) return { action, state: isUnavailable(error) ? 'deferred' : 'failed', uncertain: true, note: errorNote(error) };
  }
  // The physical cleanup is a separate, tolerated step: its outcome (or the error code) is
  // reported in the note, but a cleanup failure never turns an archived session into failed.
  let note = null;
  try {
    note = describeOutcome(await client.cleanup(source, { dryRun: false }));
  } catch (error) {
    note = errorCodeOf(error);
  }
  return { action, state: 'archived', note };
}

// Reconciliation only inspects the original target. true = completed, false = a
// later sweep may retry, null = insufficient evidence to change the claim.
async function verifyCleanupClaim({ harness, sessionId: id }, source, claim, deps) {
  if (claim) {
    if (claim.source !== source || claim.host !== hostname()) return null;
    if (!claim.uncertain && (claim.pid === process.pid ? activeClaims.has(claim.holder) : isProcessAlive(claim.pid))) return null;
    if (claim.stage === 'claimed' && harness !== DSH) return false; // no mutation passed its persistent dispatch fence
  }
  if (harness === CODEX && isUuid(id)) {
    const exists = await deps.codexThreads?.exists?.(id);
    if (exists === false) return true;
    return exists === true && claim ? false : null;
  }
  if (harness === DSH && isDshSource(source)) {
    const dossier = await deps.bridge?.dossier(source, { archiveStatusForSession: id });
    if (dossier?.taskId !== source || dossier.sessionId !== id || dossier.currentArchive?.sessionId !== id) return null;
    if (dossier.currentArchive.archived === true) return true;
    return claim && dossier.currentArchive.archived === false ? false : null;
  }
  if (!isUuid(id) || !claim?.dir) return null;
  let primary, companions;
  if (harness === CLAUDE && path.dirname(claim.dir) === deps.claudeProjectsDir
    && await isDirectoryEntry(deps.claudeProjectsDir, deps.stat)) {
    primary = path.join(claim.dir, id + '.jsonl');
    companions = [path.join(claim.dir, id)];
  } else if (harness === ANTIGRAVITY && claim.dir === deps.antigravityDataDir
    && await isDirectoryEntry(path.join(claim.dir, 'conversations'), deps.stat)) {
    primary = path.join(claim.dir, 'conversations', id + '.db');
    companions = [primary + '-shm', primary + '-wal', path.join(claim.dir, 'brain', id), path.join(claim.dir, 'presence', id + '.lock')];
  } else return null;
  if (await entryExists(primary, deps.stat)) return false;
  for (const companion of companions) {
    if (await entryExists(companion, deps.stat)) return null;
  }
  return true;
}

/**
 * Validate one session's id and, outside dryRun, perform its harness action.
 * Returns `{action, state, note}` without ever throwing.
 */
async function executeSession({ harness, id, source, revision, dryRun, deps }) {
  const action = actionForHarness(harness);
  if (harness === CODEX || harness === CLAUDE || harness === ANTIGRAVITY) {
    if (!isUuid(id)) return { action, state: 'failed', note: NOTE_INVALID_ID };
  } else if (harness === DSH) {
    if (!isDshSource(source)) return { action, state: 'failed', note: NOTE_INVALID_ID };
  } else {
    return { action: 'skip', state: dryRun ? 'planned' : 'skipped', note: NOTE_UNSUPPORTED_HARNESS };
  }
  if (dryRun) return { action, state: 'planned', note: null };
  if (harness === CODEX) return deleteCodexThread(id, deps);
  if (harness === CLAUDE) return deleteClaudeSession(id, deps);
  if (harness === ANTIGRAVITY) return deleteAntigravitySession(id, deps);
  return archiveDshTask(source, revision, deps);
}

/** A session is actionable while it is pending, or failed with attempts left. */
function isActionable(state, failures, recordId, harness, id, maxAttempts) {
  if (state === 'pending') return true;
  if (state !== 'failed') return false; // deleted, archived and skipped are final
  return (failures.get(sessionKeyOf(recordId, harness, id)) ?? 0) < maxAttempts;
}

/**
 * Clean the raw sessions of every record whose retention window has arrived.
 *
 * @param {object} input
 * @param {string} input.stateDir absolute directory holding records-index.jsonl
 * @param {Function} [input.now] returns epoch milliseconds (default Date.now)
 * @param {boolean} [input.dryRun] default true: read identity/ownership, plan actions, write nothing
 * @param {object|null} [input.codexThreads] createCodexThreadClient result (never closed here)
 * @param {object|null} [input.bridge] client with controllerIdentity/dossier/archive/cleanup
 * @param {object|null} [input.retry] explicit {recordIds: string[], reason: string} recovery
 *   of exhausted failures or historical skipped entries; dryRun only previews recovery
 * @param {string|null} [input.claudeProjectsDir] root whose immediate subdirectories hold
 *   `<sessionId>.jsonl` files
 * @param {string|null} [input.antigravityDataDir] Antigravity CLI data directory holding
 *   `conversations/<id>.db`, `brain/<id>/`, and `presence/<id>.lock`
 * @param {number} [input.maxAttempts] failed attempts allowed before a session is left alone
 * @param {object} [input.fsImpl] optional node:fs/promises overrides
 *   ({readFile, readdir, rm, stat, mkdir, appendFile})
 * @returns {Promise<{dryRun: boolean, checked: number, due: number, actions: Array<object>, retries: Array<object>, deferred: Array<object>}>}
 *   `checked` is the number of records in the index; `due` is the number whose retention
 *   window has arrived (a due record whose record file is missing still yields 'skip'
 *   actions); each action is `{recordId, harness, id, action, state, note}`. `deferred`
 *   reports ownership/identity gates, and `retries` reports explicit recovery audits.
 */
export async function sweepRecords({
  stateDir,
  now = Date.now,
  dryRun = true,
  codexThreads = null,
  bridge = null,
  claudeProjectsDir = null,
  antigravityDataDir = null,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retry = null,
  fsImpl = {},
} = {}) {
  if (typeof stateDir !== 'string' || stateDir === '' || !path.isAbsolute(stateDir)) {
    throw new PeerPolicyError(ARGS_CODE, 'stateDir must be an absolute path', { field: 'stateDir' });
  }
  if (typeof now !== 'function') {
    throw new PeerPolicyError(ARGS_CODE, 'now must be a function returning epoch milliseconds', { field: 'now' });
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new PeerPolicyError(ARGS_CODE, 'maxAttempts must be a positive integer', { field: 'maxAttempts' });
  }
  if (retry !== null && (!isObject(retry)
    || Object.keys(retry).some((key) => !['recordIds', 'reason'].includes(key))
    || !Array.isArray(retry.recordIds) || retry.recordIds.length < 1 || retry.recordIds.length > 100
    || retry.recordIds.some((id) => typeof id !== 'string' || id.trim() === '' || id.length > 128)
    || typeof retry.reason !== 'string' || retry.reason.trim() === '' || retry.reason.length > 500)) {
    throw new PeerPolicyError(ARGS_CODE, 'retry needs 1–100 recordIds and a nonblank reason of at most 500 characters', { field: 'retry' });
  }
  const retryRecordIds = new Set(retry?.recordIds ?? []);
  const overrides = isObject(fsImpl) ? fsImpl : {};
  const deps = {
    readFile: typeof overrides.readFile === 'function' ? overrides.readFile : readFile,
    readdir: typeof overrides.readdir === 'function' ? overrides.readdir : readdir,
    rm: typeof overrides.rm === 'function' ? overrides.rm : rm,
    stat: typeof overrides.stat === 'function' ? overrides.stat : stat,
    mkdir: typeof overrides.mkdir === 'function' ? overrides.mkdir : mkdir,
    appendFile: typeof overrides.appendFile === 'function' ? overrides.appendFile : appendFile,
    codexThreads,
    bridge,
    claudeProjectsDir,
    antigravityDataDir,
    maxAttempts,
  };

  // Fold the index through readIndex and capture the same bytes in passing: the raw event
  // stream is needed for the failure counts, including explicit retry resets.
  const indexPath = path.join(stateDir, INDEX_FILE);
  let rawIndex = '';
  const capturingRead = async (target, encoding) => {
    const data = await deps.readFile(target, encoding);
    if (typeof data === 'string' && path.normalize(target) === path.normalize(indexPath)) rawIndex = data;
    return data;
  };
  const index = await readIndex(stateDir, { readFile: capturingRead });
  const failures = countFailureEvents(rawIndex);

  const isDryRun = Boolean(dryRun);
  const at = now();
  const actions = [];
  const retries = [];
  const deferred = [];
  let due = 0;

  // Only owned records and DSH sessions depend on a bridge principal. A bridge outage
  // must still allow ownerless local sessions to progress, including in mixed records.
  let identity = null;
  let identityNote = null;
  const needsIdentity = [...index.values()].some((record) => record.owner != null
    || [...record.sessions.values()].some((session) => session.harness === DSH));
  if (needsIdentity) {
    try {
      if (typeof bridge?.controllerIdentity !== 'function') {
        throw new PeerPolicyError('PEER_BRIDGE_UNAVAILABLE', 'bridge identity unavailable');
      }
      identity = await bridge.controllerIdentity();
    } catch (error) {
      identityNote = errorNote(error);
    }
  }

  // A session can be shared by several records (a follow-up round reuses the harness
  // session of the round before it). BEFORE any due record acts, collect every session
  // that a record which is NOT due (no finite eligibleAt yet, or later than `at`) or is
  // explicitly kept still references: such a session must never be archived or deleted
  // on behalf of an older record. The key is (harness, id) for every harness, not dsh only.
  const stillReferenced = new Set();
  for (const record of index.values()) {
    const eligibleAt = record.eligibleAt;
    const isDue = typeof eligibleAt === 'number' && Number.isFinite(eligibleAt) && eligibleAt <= at && record.keep !== true;
    if (isDue) continue;
    for (const session of record.sessions.values()) {
      stillReferenced.add(sessionRefKey(session.harness, session.id));
    }
  }
  // Within one sweep a session is acted on at most once: two records can both be due and
  // name the same session, and a second delete/archive would be redundant.
  const handledThisSweep = new Set();

  for (const record of index.values()) {
    // Preserve all records in the global reference set above, including foreign ones.
    // Only an authenticated owner may produce outcomes/events for an owned record.
    if (record.owner != null && record.owner !== identity?.self) {
      deferred.push({ recordId: record.recordId, note: identityNote ?? 'record owned by another controller' });
      continue;
    }
    const eligibleAt = record.eligibleAt;
    if (typeof eligibleAt !== 'number' || !Number.isFinite(eligibleAt)) continue;
    if (eligibleAt > at) continue;
    if (record.keep === true) continue;
    // The retention window has arrived. Whether the record file still exists is the second,
    // action-level gate: a missing file yields 'skip' actions instead of any cleaning.
    due += 1;
    const recordId = record.recordId === null || record.recordId === undefined ? '' : String(record.recordId);
    const recordPath = typeof record.path === 'string' && record.path !== '' ? record.path : null;
    let recordFileExists;

    for (const session of record.sessions.values()) {
      const harness = typeof session.harness === 'string' ? session.harness : '';
      const id = typeof session.id === 'string' ? session.id : '';
      const source = typeof session.source === 'string' ? session.source : '';
      const key = sessionKeyOf(recordId, harness, id);
      const failureCount = failures.get(key) ?? 0;
      const recover = retryRecordIds.has(recordId)
        && (session.state === 'skipped' || (session.state === 'failed' && failureCount >= maxAttempts));
      if (!recover && !isActionable(session.state, failures, recordId, harness, id, deps.maxAttempts)) continue;

      // Historical DSH sessions have no recorded principal. Read their dossier before
      // reference guards, missing-record outcomes or retry events can change the index.
      if (harness === DSH) {
        if (identity === null) {
          deferred.push({ recordId, harness, id, note: identityNote });
          continue;
        }
        let submittedBy = session.submittedBy;
        if (record.owner == null || !Object.hasOwn(session, 'submittedBy')) {
          if (!isDshSource(source)) {
            deferred.push({ recordId, harness, id, note: NOTE_INVALID_ID });
            continue;
          }
          try {
            submittedBy = (await bridge.dossier(source))?.submittedBy ?? null;
          } catch (error) {
            deferred.push({ recordId, harness, id, note: errorNote(error) });
            continue;
          }
        }
        if (submittedBy !== identity.self) {
          deferred.push({ recordId, harness, id, note: submittedBy == null ? 'task owner unknown; operator action required' : 'task owned by another controller' });
          continue;
        }
      }

      if (recover) {
        const audit = { source: 'cleanup_run', controller: identity?.self ?? null, reason: retry.reason,
          previousState: session.state, previousFailures: failureCount };
        retries.push({ recordId, harness, id, state: isDryRun ? 'planned' : 'pending', ...audit });
        if (!isDryRun) {
          await appendIndexEvent(stateDir, {
            kind: 'session', recordId, harness, id, state: 'pending', note: retry.reason, retry: audit,
          }, { now, mkdir: deps.mkdir, appendFile: deps.appendFile });
        }
        failures.set(key, 0);
      }

      const refKey = sessionRefKey(harness, id);
      if (recordFileExists === undefined) recordFileExists = recordPath !== null && (await entryExists(recordPath, deps.stat));
      const protectedRef = stillReferenced.has(refKey) || handledThisSweep.has(refKey);
      const target = { harness, sessionId: id };
      let claimStore;
      let claim;
      let outcome;
      try {
        const hasBoard = statSync(path.join(stateDir, 'board.sqlite'), { throwIfNoEntry: false });
        // A peer-only installation upgrading from main can already have resumable
        // jobs. Create the first claim before touching any of their raw sessions.
        const firstPeerClaim = !hasBoard && !isDryRun && !protectedRef && recordFileExists &&
          [CODEX, CLAUDE, ANTIGRAVITY].includes(harness) && isUuid(id) &&
          statSync(path.join(stateDir, 'jobs'), { throwIfNoEntry: false });
        if (actionForHarness(harness) !== 'skip' && (hasBoard || firstPeerClaim)) {
          if (!id.trim()) throw new Error('Board session ID unavailable');
          // Opening read-only first also rejects corrupt or empty Board files without initializing them.
          const reader = new BoardStore({ stateDir, readOnly: !firstPeerClaim });
          let reasons, prior;
          try {
            reasons = sessionCleanupReasons(reader.db, target);
            if (reasons.length === 1 && reasons[0] === 'cleanup_claim') {
              const row = reader.db.prepare("SELECT * FROM session_pins WHERE harness=? AND session_id=? AND reason='cleanup_claim'").get(harness, id);
              if (row) prior = row.claim ? JSON.parse(row.claim) : null;
            }
          } finally { reader.close(); }
          if (!protectedRef && recordFileExists && prior !== undefined) {
            const cleaned = await verifyCleanupClaim(target, source, prior, deps);
            if (cleaned !== null) {
              if (!isDryRun) {
                claimStore = new BoardStore({ stateDir });
                if (!finishSessionCleanup(claimStore, { ...target, claim: prior, cleaned })) throw new Error('Board cleanup claim changed');
              }
              if (cleaned) reasons = ['cleaned'];
              else {
                handledThisSweep.add(refKey);
                claimStore?.close();
                deferred.push({ recordId, harness, id, note: isDryRun ? 'Cleanup claim can be released' : 'Cleanup claim released for retry' });
                continue;
              }
            }
          } else if (!reasons.length && !isDryRun && !protectedRef && recordFileExists) {
            claimStore = new BoardStore({ stateDir });
            claim = { holder: randomUUID(), pid: process.pid, host: hostname(), source, sessionId: id, stage: 'claimed' };
            const result = tryClaimSessionCleanup(claimStore, { ...target, claim });
            if (result.claimed) activeClaims.add(claim.holder);
            else reasons = result.reasons;
          }
          if (reasons.includes('cleaned')) {
            outcome = { action: actionForHarness(harness), state: harness === DSH ? 'archived' : 'deleted', note: 'Board cleanup already confirmed' };
          } else if (reasons.length) throw new Error('Board retention: ' + reasons.join(', '));
        }
      } catch (error) {
        claimStore?.close();
        deferred.push({ recordId, harness, id, note: errorNote(error) });
        continue;
      }
      if (outcome) {
        claimStore?.close();
      } else if (protectedRef) {
        // Either a kept/not-yet-due record still owns this session, or another due
        // record already handled the very same session earlier in THIS sweep.
        outcome = { action: actionForHarness(harness), state: 'skipped', note: NOTE_SESSION_STILL_REFERENCED };
      } else if (!recordFileExists) {
        outcome = { action: 'skip', state: 'skipped', note: NOTE_RECORD_FILE_MISSING };
      } else {
        try {
          const advanceClaim = (stage, details) => {
            const next = { ...claim, stage, ...details };
            if (!advanceSessionCleanup(claimStore, { ...target, claim, next })) throw new Error('Board cleanup claim changed');
            Object.assign(claim, next);
          };
          outcome = await executeSession({ harness, id, source, revision: session.revision, dryRun: isDryRun,
            deps: claimStore ? { ...deps, boardClaim: claim, advanceClaim } : deps });
          if (claimStore && !outcome.uncertain) {
            if (!finishSessionCleanup(claimStore, { ...target, claim, cleaned: ['deleted', 'archived'].includes(outcome.state) })) {
              throw new Error('Board cleanup claim changed');
            }
          }
          if (claimStore && outcome.uncertain) {
            advanceClaim(claim.stage, { uncertain: true });
            deferred.push({ recordId, harness, id, note: outcome.note });
            continue;
          }
        } finally {
          if (claim) activeClaims.delete(claim.holder);
          claimStore?.close();
        }
        if (outcome.state !== 'deferred') handledThisSweep.add(refKey);
      }
      actions.push({
        recordId,
        harness,
        id,
        action: outcome.action,
        state: outcome.state,
        note: outcome.note,
      });
      // In dryRun nothing is written. Otherwise the event lands straight away, so an
      // interrupted sweep never repeats an action that already finished.
      if (!isDryRun && outcome.state !== 'deferred') {
        await appendIndexEvent(stateDir, {
          kind: 'session',
          recordId,
          harness,
          id,
          state: outcome.state,
          note: outcome.note,
        }, { now, mkdir: deps.mkdir, appendFile: deps.appendFile });
      }
    }
  }

  return { dryRun: isDryRun, checked: index.size, due, actions, retries, deferred };
}

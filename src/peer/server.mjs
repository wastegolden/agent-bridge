// src/peer/server.mjs
//
// The agent-peer MCP server (contract agent-peer-v1): lets one harness (Claude Code,
// Codex or Antigravity) consult, request an independent review from, or appoint as a
// sub-controller another harness, through that harness's own headless CLI.
//
// Transport: newline-delimited JSON-RPC 2.0 over stdio (MCP stdio). Tools:
//   peer_capabilities  where this harness sits on the chain and what it may call
//   peer_ask           start one peer job (optionally waiting a bounded time)
//   peer_check         bounded wait for a job; never cancels it
//   peer_result        the peer's final answer in repeatable slices
//   peer_cancel        request a stop of a running job (process tree)
//   peer_list          recent jobs
//   record_closeout    close out one root task into its durable record
//   record_list        the durable records known to the index
//   cleanup_run        sweep raw sessions whose retention window has arrived
//
// Policy is enforced here, not in prompts: src/peer/chain.mjs refuses self-targets,
// cycles back to any harness on the chain (including the root controller), depth
// overruns and sub-controller appointment below the delegate depth. The chain comes
// from the environment, cross-checked against the process-lineage ledger so a
// harness that filters its MCP environment cannot make a callee look like a root.
// A session can only be resumed if a peer job of this ledger created it — and a
// read-only claude-code peer leaves no session behind at all.
//
// Errors: unknown tools and schema-invalid arguments are JSON-RPC protocol errors
// (-32602); policy refusals and runtime failures are tool results with isError.

import { createHash, randomUUID } from 'node:crypto';
import { statSync, watch } from 'node:fs';
import { stat, readFile } from 'node:fs/promises';
import path from 'node:path';
import { hostname } from 'node:os';

import { BoardObservationIndex, createBoardWriter, observeDshEvents, sampleWorkspace, summarizeDshEvents, workspaceEvidence } from '../board/observe.mjs';
import { BoardStore } from '../board/store.mjs';
import { submitCommand, getCommandReceipt, appendCommandReceipt, recoverOwnerCommands } from '../board/commands.mjs';
import { assertWorkspaceAvailable, confirmedDshStop, dispatchPreempt, handoffPreempt, pinPreempt, preemptAdapter } from '../board/preempt.mjs';
import { assertAdmission, buildWakeInvocation, consumeOwnerCommands, createAttemptWriter, dispatchWake,
  requestParking, routeWakeEvents, settleBoundary } from '../board/wake.mjs';
import { bridgeEnvValue, bridgeViaHeaders, resolveBridgeCredential } from '../bridge-credentials.mjs';
import { createBridgeClient, isLocalBridgeUrl } from './bridge-client.mjs';
import { ENV_KEYS, PEER_MODES, PEER_TARGETS, PeerPolicyError, buildPeerPreamble, formatChain, planPeerCall, readChainContext } from './chain.mjs';
import { EFFORT_RE, MODEL_RE, SESSION_ID_RE, buildInvocation, childEnvironment, effortChoices } from './cli.mjs';
import { CLOSEOUT_OUTCOMES, closeoutRootTask } from './closeout.mjs';
import { createCodexThreadClient } from './codex-threads.mjs';
import { createPeerJobs, defaultProcessStartTime, isBoardJobVisible, isProcessAlive, OWNER_MATCH_WINDOW_MS } from './jobs.mjs';
import { readIndex } from './records.mjs';
import { sweepRecords } from './sweeper.mjs';

export const PEER_SERVER_NAME = 'agent-peer';
export const PEER_SERVER_VERSION = '1.1.0';
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
/** Node timers overflow above 2^31-1 ms, so a sweep interval is capped there. */
const MAX_TIMER_MS = 2_147_483_647;
const FIRST_SWEEP_DELAY_MS = 60_000;
const JOB_ID_PATTERN = '^peer-\\d{13}-[0-9a-f]{8}$';
const ROOT_TASK_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$';
/** The codex app-server refuses a longer thread name. */
const MAX_THREAD_NAME_CHARS = 200;

/** Diagnostics go to stderr as one JSON line; a log line never fails a call. */
function defaultLogger(record) {
  try {
    process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), component: 'agent-peer', ...record })}\n`);
  } catch {
    // stderr is gone; nothing left to log to
  }
}

/**
 * Stand-in bridge client for a host with no `bridge` config. closeoutRootTask requires
 * the dossier/resultText surface even when no bridge task is selected; every call is
 * refused first, so this object is never actually reached.
 */
const NO_BRIDGE = Object.freeze({
  dossier: async () => { throw new PeerPolicyError('PEER_NOT_CONFIGURED', 'no bridge client is configured', { field: 'bridgeTaskIds' }); },
  resultText: async () => { throw new PeerPolicyError('PEER_NOT_CONFIGURED', 'no bridge client is configured', { field: 'bridgeTaskIds' }); },
});

/** Windows drive (C:\ or C:/), UNC or POSIX absolute path. */
const ABSOLUTE_PATH_PATTERN = '^(?:[A-Za-z]:[\\\\/]|[\\\\/])';
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const int = (description, extra = {}) => ({ type: 'integer', description, ...extra });
const tool = (name, description, properties, required = []) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
});

export function peerTools(limits) {
  const workerIds = { type: 'array', items: { type: 'string', pattern: '^.+$' }, description: 'Visible worker IDs to select.' };
  const jobId = str('Peer job id returned by peer_ask.', { pattern: JOB_ID_PATTERN });
  const rootTask = str('Root controller only: task label carried down the chain. Omitted, this server instance (one controller session) uses its own label. Peer sessions can only be continued under the same root task.', { pattern: ROOT_TASK_PATTERN });
  const peerJobIds = { type: 'array', items: { type: 'string', pattern: JOB_ID_PATTERN }, description: 'Peer job ids of THIS root task to close out.' };
  return [
    tool('peer_capabilities', 'Report this harness, its delegation chain, which peers it may call in which modes right now, and the configured limits. Call before planning cross-harness work.', {}),
    tool(
      'peer_ask',
      'Start one headless run of ANOTHER harness (codex, claude-code or antigravity). mode "consult" answers a question, "review" is an independent read-only review, "delegate" appoints the peer as sub-controller for a bounded objective (it may run its own subagents or DSH bridge tasks). The call is refused when the target is this harness, is already on the chain (no work flows back toward the root controller), or the hop/delegate limits are exceeded. Returns the job; waits up to waitMs for completion.',
      {
        target: { type: 'string', enum: [...PEER_TARGETS], description: 'Harness to run.' },
        mode: { type: 'string', enum: [...PEER_MODES], description: 'consult | review (both read-only) | delegate (may write inside cwd/addDirs).' },
        prompt: str('Complete, self-contained request. The peer sees nothing of this conversation. For review, include the exact material or file paths and what to judge; do not reveal which model produced it.', { minLength: 1, maxLength: limits.maxPromptChars }),
        cwd: str('Absolute existing working directory for the peer. When continuing a session it must equal that session\'s directory.', { pattern: ABSOLUTE_PATH_PATTERN }),
        sessionId: str('Continue a session that an earlier peer job of the SAME target and the SAME root task created (from that job\'s sessionId). Other sessions are refused.', { pattern: SESSION_ID_RE.source }),
        model: str('Optional explicit model for the peer CLI. Omitted uses the configured default; with neither, nothing is passed and the CLI decides.', { pattern: MODEL_RE.source }),
        reasoningEffort: str('Optional reasoning effort for THIS run (new or continued session). Overrides peers.<target>.reasoningEffort / peers.<target>.effort; omitted uses the configured default, and with neither nothing is passed. Allowed values are peers.<target>.reasoningEfforts in peer_capabilities (call it before choosing).', { pattern: EFFORT_RE.source }),
        webSearch: { type: 'boolean', description: 'Optional read-only (consult/review) toggle controlling whether the peer may search the web. Supported for antigravity (switches readOnlyAgent vs readOnlyWebAgent) and claude-code (toggles WebSearch/WebFetch). Explicitly refused for codex and for delegate mode.' },
        addDirs: { type: 'array', items: { type: 'string', pattern: ABSOLUTE_PATH_PATTERN }, description: 'delegate only, new sessions only: extra absolute writable directories.' },
        title: str('Short label for job listings.', { maxLength: 200 }),
        timeoutMs: int('Wall-clock limit for the peer process.', { minimum: 10_000, maximum: limits.maxTimeoutMs }),
        waitMs: int('How long this call waits for completion before returning the running job.', { minimum: 0, maximum: limits.maxWaitMs }),
        rootTask,
      },
      ['target', 'mode', 'prompt', 'cwd'],
    ),
    tool('peer_check', 'Bounded wait for a peer job; returning early never cancels it.', { jobId, waitMs: int('Wait budget.', { minimum: 0, maximum: limits.maxWaitMs }) }, ['jobId']),
    tool('peer_result', "Read a finished peer job's final answer in slices. The answer is the peer's claim, not evidence: verify it. outcomeUnknown:true means no answer was recorded.", { jobId, offset: int('Start offset.', { minimum: 0 }), limit: int('Slice size.', { minimum: 1, maximum: 200_000 }) }, ['jobId']),
    tool('peer_cancel', 'Request a stop of a running peer job and its process tree. The job becomes cancelled only once the process has exited.', { jobId }, ['jobId']),
    tool('peer_list', 'List recent peer jobs, newest first.', { limit: int('Maximum jobs.', { minimum: 1, maximum: 200 }) }),
    ...[
      tool('board_status', 'Read visible worker observations and sample their Git workspaces.', { workerIds }),
      tool('board_events', 'Read a page of visible host events.', { workerIds,
        after: int('Exclusive event cursor.', { minimum: 0 }), limit: int('Maximum events.', { minimum: 1 }) }),
      tool('board_capabilities', 'Read the capabilities of one visible worker.',
        { targetWorkerId: str('Visible worker ID.', { minLength: 1 }) }, ['targetWorkerId']),
    ].map(spec => ({ ...spec, annotations: { readOnlyHint: true } })),
    tool('board_command', 'Submit one command to the bound owner mailbox.', {
      commandId: str('Idempotency key.', { minLength: 1 }), targetWorkerId: str('Logical worker ID.', { minLength: 1 }),
      expectedControlRev: int('Observed control revision.', { minimum: 0 }), expectedAttemptId: str('Observed attempt ID.', { minLength: 1 }),
      action: str('Owner action.', { enum: ['queued', 'hold', 'preempt', 'wake'] }), payload: { type: 'object' },
    }, ['commandId','targetWorkerId','expectedControlRev','expectedAttemptId','action','payload']),
    { ...tool('board_receipt', 'Read the ordered receipts for a command you issued.',
      { commandId: str('Command ID.', { minLength: 1 }) }, ['commandId']), annotations: { readOnlyHint: true } },
    tool('board_handoff', 'Accept the preserved artifact for your preempt command and release its workspace and session pins after verified settlement.',
      { commandId: str('Preempt command ID.', { minLength: 1 }),
        artifactRef: str('Exact preserved directory or verified backup path.', { minLength: 1 }) }, ['commandId','artifactRef']),
    tool(
      'record_closeout',
      'Close out ONE root task: write its durable Markdown record from the STORED data (never summarised by a model) and append one index event, so its raw sessions may later be swept. Every listed peer job must be finished and every bridge task settled and acknowledged, otherwise the call is refused and nothing is written. A repeated identical closeout is a no-op.',
      {
        title: str('Short title of the closed-out task; part of the record file name.', { minLength: 1, maxLength: 200 }),
        outcome: { type: 'string', enum: [...CLOSEOUT_OUTCOMES], description: 'accepted | failed | disputed | unresolved.' },
        conclusion: str('The conclusion text stored verbatim in the record.', { minLength: 1, maxLength: 20_000 }),
        findings: { type: 'array', items: { type: 'object' }, description: 'Optional cross-verification findings: {id, raisedBy[], verdict, summary, evidence}.' },
        bridgeTaskIds: { type: 'array', items: { type: 'string' }, description: 'DSH bridge task ids of this root task to close out (needs a configured bridge client).' },
        peerJobIds,
        projectRoot: str('Absolute project root that receives the record. Discovered from the first job/dossier when omitted.', { pattern: ABSOLUTE_PATH_PATTERN }),
        keep: { type: 'boolean', description: 'Keep the raw sessions forever (never swept).' },
        rootTask,
      },
      ['title', 'outcome', 'conclusion'],
    ),
    tool('record_list', 'List the durable accepted-result records known to the index, newest first by closedAt.', { limit: int('Maximum records.', { minimum: 1, maximum: 200 }) }),
    tool('cleanup_run', 'Sweep recorded raw sessions whose retention window has arrived. Owned records and DSH sessions require verified identity; ownerless local sessions need no bridge. Unavailability is reported without finalizing affected entries. dryRun (the default) plans without mutations.', {
      dryRun: { type: 'boolean', description: 'Default true: read identity/ownership, plan actions, write nothing.' },
      retry: {
        type: 'object', additionalProperties: false, required: ['recordIds', 'reason'],
        description: 'Explicitly reopen exhausted failures or skipped sessions in these due records; audit authenticated actor when available, source and reason. Ownership, retention and reference protections still apply.',
        properties: {
          recordIds: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', minLength: 1, maxLength: 128 } },
          reason: str('Reason for retry, retained in the append-only index audit.', { minLength: 1, maxLength: 500 }),
        },
      },
    }),
  ];
}

const INSTRUCTIONS = [
  'agent-peer: cross-harness consult / review / delegate between Claude Code, Codex and Antigravity.',
  'Each task has exactly one root controller. Work flows down the chain; results flow back as answers. A peer can never be asked to call a harness already on its chain.',
  'Peer answers are claims from another model: verify them against files, commands and tests before acting. For cross-verification, ask independently first, then cross-examine disagreements, and decide on evidence.',
  'DSH (DeepSeek) work goes through the dsh_project bridge_* tools, not through this server.',
].join(' ');

class ProtocolError extends Error {
  constructor(code, message, data) {
    super(message);
    this.rpcCode = code;
    this.data = data;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateArgs(spec, args) {
  const invalid = (message, field) => new ProtocolError(-32602, message, { code: 'PEER_ARGS_INVALID', ...(field ? { field } : {}) });
  if (!isPlainObject(args)) throw invalid('arguments must be an object');
  const { properties, required } = spec.inputSchema;
  for (const key of required) if (!Object.hasOwn(args, key)) throw invalid(`missing ${key}`, key);
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(properties, key)) throw invalid(`unexpected ${key}`, key);
    const schema = properties[key];
    const value = args[key];
    const ok =
      schema.type === 'integer' ? Number.isSafeInteger(value) && (schema.minimum === undefined || value >= schema.minimum) && (schema.maximum === undefined || value <= schema.maximum)
        : schema.type === 'boolean' ? typeof value === 'boolean'
          : schema.type === 'object' ? isPlainObject(value)
          : schema.type === 'array' ? Array.isArray(value) && (schema.items?.type === 'object'
            ? value.every((item) => isPlainObject(item))
            : value.every((item) => typeof item === 'string' && (schema.items?.pattern === undefined || new RegExp(schema.items.pattern).test(item))))
            : schema.type === 'string' ? typeof value === 'string' && (schema.minLength === undefined || value.length >= schema.minLength) && (schema.maxLength === undefined || value.length <= schema.maxLength) && (schema.enum === undefined || schema.enum.includes(value)) && (schema.pattern === undefined || new RegExp(schema.pattern).test(value))
              : false;
    if (!ok) throw invalid(`invalid ${key}`, key);
  }
}

const samePath = (a, b) => {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
};

/**
 * @param {object} spec
 * @param {object} spec.env - the server's process environment (self + inherited chain).
 * @param {object|null} spec.config - normalized peer config, or null when unavailable.
 * @param {Error|null} [spec.configError]
 * @param {Function} [spec.resolveLineage] - async () => ({ env, source }) reconciling the
 *   environment with the lineage ledger; default trusts the environment as-is.
 * @param {object} [spec.jobs] - injected job manager (tests).
 * @param {Function} [spec.jobsFactory] - builds the job manager the server owns; it is
 *   called with { stateDir, maxConcurrent, onSettled }. A test seam so the server-created
 *   manager can run a fixture CLI. Defaults to createPeerJobs.
 * @param {Function} [spec.statImpl]
 * @param {Function} [spec.codexThreadsFactory] - () => codex app-server client
 *   (organize/archive/remove/close). Defaults to a real client when codex is configured.
 * @param {object} [spec.bridgeClient] - DSH bridge client (dossier/resultText/archive/
 *   cleanup). Defaults to a real loopback client when config.bridge exists, else null.
 * @param {Function} [spec.now] - clock seam (epoch milliseconds), default Date.now.
 * @param {boolean} [spec.startSweepTimer] - start the retention sweep timers, default true.
 * @param {Function} [spec.logger] - receives {phase, ...} diagnostic records.
 */
export function createPeerServer({
  env = process.env,
  config = null,
  configError = null,
  resolveLineage = null,
  jobs = null,
  jobsFactory = createPeerJobs,
  statImpl = stat,
  codexThreadsFactory,
  bridgeClient,
  taskStore = null,
  preemptBackupRoot,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  startSweepTimer = true,
  logger = defaultLogger,
} = {}) {
  const log = typeof logger === 'function' ? logger : defaultLogger;
  const limits = config?.limits ?? { maxPromptChars: 200_000, maxTimeoutMs: 4 * 60 * 60_000, maxWaitMs: 55_000, timeoutMs: 30 * 60_000, maxConcurrentJobs: 3 };
  const tools = peerTools(limits);
  const stateDir = config?.stateDir;
  const configuredState = typeof stateDir === 'string' && path.isAbsolute(stateDir);
  let board, boardReader, boardIndex, boardWriter, attemptWriter, boardError, mailboxWatcher, mailboxTimer;
  const deliveries = new Map();
  const finalProjections = new Map();
  const boundaries = new Set();
  const starts = new Set();
  let closing = false;
  let closePromise;
  function assertOpen() {
    if (closing) throw new PeerPolicyError('PEER_SERVER_CLOSING', 'The peer server is shutting down');
  }
  async function whileOpen(operation) {
    assertOpen();
    const work = operation();
    starts.add(work);
    try { return await work; }
    finally { starts.delete(work); }
  }
  function openBoardReader() {
    if (!configuredState) throw new PeerPolicyError('BOARD_UNAVAILABLE', 'Board storage is unavailable');
    if (!boardReader && statSync(path.join(stateDir, 'board.sqlite'), { throwIfNoEntry: false })) {
      boardReader = new BoardStore({ stateDir, now, readOnly: true });
    }
    return boardReader;
  }

  function openBoard() {
    if (!configuredState || board || bridgeEnvValue(env, 'DSH_BRIDGE_DISABLED') === '1') return;
    try {
      board = new BoardStore({ stateDir, now });
      mailboxWatcher = watch(stateDir, { persistent: false }, (_event, file) => {
        if (!closing && (!file || file === 'board.sqlite-wal' || file === 'board.sqlite')) {
          try { drainMailbox(); } catch (error) { log({ phase: 'board-mailbox', code: error.code }); }
        }
      });
      mailboxWatcher.on('error', error => log({ phase: 'board-mailbox', code: error.code }));
      // Windows can coalesce WAL change notifications until the other process
      // closes its file handle. The owning dispatcher still has to drain it.
      mailboxTimer = setInterval(() => {
        try { drainMailbox(); } catch (error) { log({ phase: 'board-mailbox', code: error.code }); }
      }, 1000);
      mailboxTimer.unref();
      boardError = null;
    } catch (error) {
      board?.close();
      board = null;
      boardError = error;
      log({ phase: 'board-open', code: error.code ?? 'BOARD_UNAVAILABLE' });
    }
  }

  // Both clients are created once, for the life of this server. A client that cannot be
  // built degrades to null (the tools that need it then refuse) instead of failing the
  // whole server: peer_capabilities must still be able to explain the situation.
  const resolvedCodexThreadsFactory = codexThreadsFactory !== undefined
    ? codexThreadsFactory
    : (config?.peers?.codex ? () => createCodexThreadClient({ executable: config.peers.codex.executable }) : null);
  let resolvedBridgeClient = bridgeClient;
  if (resolvedBridgeClient === undefined) {
    if (config?.bridge) {
      try {
        resolvedBridgeClient = createBridgeClient({
          url: config.bridge.url, credentialFile: config.bridge.credentialFile ?? null, env,
          getContext: async () => {
            const { context, error } = await resolveContext();
            if (error) throw error;
            return context;
          },
        });
      } catch (error) {
        log({ phase: 'bridge-client', code: error?.code ?? 'PEER_CONFIG_INVALID' });
        resolvedBridgeClient = null;
      }
    } else {
      resolvedBridgeClient = null;
    }
  }

  /**
   * A finished codex peer job leaves a thread behind. Rename it and move it into the
   * configured section so a controller can find it later. This runs after the job is
   * settled and persisted; it never throws and never changes job state.
   */
  async function organizeSettledJob(record) {
    try {
      const codex = config?.peers?.codex ?? null;
      const section = codex?.threadSection ?? null;
      if (record?.target !== 'codex' || typeof record?.sessionId !== 'string' || record.sessionId === '' || section === null) return;
      if (typeof resolvedCodexThreadsFactory !== 'function') return;
      const prefix = codex.threadNamePrefix ?? '[agent-bridge]';
      const label = record.title ?? record.rootTask ?? record.jobId ?? 'peer job';
      const name = `${prefix} ${record.mode ?? 'peer'} · ${label}`.slice(0, MAX_THREAD_NAME_CHARS);
      const client = resolvedCodexThreadsFactory();
      try {
        await client.organize(record.sessionId, { name, sectionName: section });
      } finally {
        try {
          await client?.close?.();
        } catch (error) {
          log({ phase: 'organize-close', jobId: record.jobId ?? null, code: error?.code ?? 'E_ORGANIZE' });
        }
      }
    } catch (error) {
      log({ phase: 'organize', jobId: record?.jobId ?? null, target: record?.target ?? null, code: error?.code ?? 'E_ORGANIZE' });
    }
  }

  const jobManager = jobs ?? (configuredState
    ? (typeof jobsFactory === 'function' ? jobsFactory : createPeerJobs)({
      stateDir: config.stateDir,
      maxConcurrent: limits.maxConcurrentJobs,
      onSettled: record => {
        const work = Promise.all([organizeSettledJob(record), finishAttempt(record)]);
        boundaries.add(work);
        work.then(() => boundaries.delete(work), () => boundaries.delete(work));
        return work;
      },
      onProgress: record => {
        if (bridgeEnvValue(env, 'DSH_BRIDGE_DISABLED') === '1' || !record.boardBinding) return;
        openBoard();
        if (!board) throw boardError ?? new PeerPolicyError('BOARD_UNAVAILABLE', 'Board storage is unavailable');
        if (record.boardBinding?.owner) {
          attemptWriter ??= createAttemptWriter(stateDir);
          const projection = attemptWriter.project(record);
          if (record.endedAt != null) {
            finalProjections.set(record.jobId, { binding: record.boardBinding, projection });
            const clear = () => finalProjections.delete(record.jobId);
            projection.then(clear, clear);
          }
          return projection;
        }
        boardWriter ??= createBoardWriter(stateDir);
        return boardWriter.project(record);
      },
    })
    : null);
  // Mailbox ownership is process-local. Native harness sessions can survive an MCP restart.
  const instanceTask = `session-${randomUUID()}`;
  const self = env[ENV_KEYS.self];
  const sessionEnv = { codex: 'CODEX_THREAD_ID', 'claude-code': 'CLAUDE_CODE_SESSION_ID', antigravity: 'ANTIGRAVITY_CONVERSATION_ID' }[self];
  const nativeSession = sessionEnv && bridgeEnvValue(env, sessionEnv);
  const rootSession = nativeSession && SESSION_ID_RE.test(nativeSession)
    ? createHash('sha256').update(JSON.stringify([self, nativeSession])).digest('hex') : null;
  // A verified native session shares its Board tree across MCP lifetimes. Without
  // that identity the tree is private to this instance, even for the same task label.
  const defaultRootTask = `session-${rootSession ?? randomUUID()}`;
  const processStartedAt = defaultProcessStartTime();
  let recoveryScope;
  function recoverMailbox() {
    if (!recoveryScope || closing) return;
    recoverOwnerCommands(board, { ...recoveryScope, currentOwner: instanceTask, ownerIsGone(host, pid, startedAt) {
      if (host !== hostname() || !Number.isInteger(pid) || pid <= 0) return false;
      if (!isProcessAlive(pid)) return true;
      if (pid === process.pid || !Number.isFinite(startedAt)) return false;
      const actual = processStartedAt(pid);
      return actual !== null && Math.abs(actual - startedAt) > OWNER_MATCH_WINDOW_MS;
    } });
  }
  let boundPrincipal = null;
  let boardRootTask = null;
  const gitSamples = new Map();
  const dshPages = new Map();
  let contextPromise = null;
  /** In-flight retention sweep (timer ticks and cleanup_run never overlap). */
  let sweepInFlight = null;
  let sweepTimer = null;
  let firstSweepTimer = null;

  /** Resolve (once) where this server sits on the chain. */
  function resolveContext() {
    if (!contextPromise) {
      contextPromise = (async () => {
        let effectiveEnv = env;
        let source = 'environment';
        let ancestorJobId = null;
        if (resolveLineage) {
          try {
            ({ env: effectiveEnv, source, ancestorJobId = null } = await resolveLineage(env));
          } catch (error) {
            // Without a verified lineage, a process that claims to be a root controller
            // cannot be distinguished from a callee whose chain was filtered away. A
            // one-element chain is a root claim too (a real root carries no chain).
            const inherited = typeof env?.[ENV_KEYS.chain] === 'string' ? env[ENV_KEYS.chain].split('>').filter((part) => part.trim() !== '') : [];
            const claimsRoot = inherited.length <= 1;
            if (claimsRoot || error?.code === 'PEER_CHAIN_INVALID') {
              return { context: null, error: error?.code ? error : new PeerPolicyError('PEER_LINEAGE_UNAVAILABLE', String(error?.message ?? error)), source: 'unverified' };
            }
            source = 'environment (lineage unavailable)';
          }
        }
        try {
          return { context: readChainContext(effectiveEnv), error: null, source, ancestorJobId, effectiveEnv };
        } catch (error) {
          return { context: null, error, source };
        }
      })();
    }
    return contextPromise;
  }

  async function requireReady() {
    const { context, error } = await resolveContext();
    if (error) throw error;
    if (!config || !jobManager) throw configError ?? new PeerPolicyError('PEER_CONFIG_INVALID', 'peer config is not loaded');
    return context;
  }

  async function boardScope(verifiedPrincipal = null, readOnly = false) {
    if (bridgeEnvValue(env, 'DSH_BRIDGE_DISABLED') === '1') throw new PeerPolicyError('BOARD_DISABLED', 'Board observation is disabled');
    const { context, source, ancestorJobId } = await resolveContext();
    if (!resolveLineage || !context || (context.isRoot
      ? source !== 'environment' || bridgeEnvValue(env, 'DSH_BRIDGE_DELEGATED') === '1'
      : !ancestorJobId || !['ledger', 'environment+ledger'].includes(source))) {
      throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Verified process lineage is required');
    }
    let principal = verifiedPrincipal;
    if (!principal) {
      try { principal = (await resolvedBridgeClient?.controllerIdentity())?.self; }
      catch { throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Could not verify the controller identity'); }
    }
    if (!principal || (boundPrincipal && principal !== boundPrincipal)) {
      throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Board controller identity is unbound or changed');
    }
    let parentWorkerId = ancestorJobId;
    let treeId = defaultRootTask;
    let rootTask = boardRootTask ?? defaultRootTask;
    if (!context.isRoot) {
      const binding = openBoardReader()?.db.prepare(`SELECT tree_id AS treeId, root_task AS rootTask, worker_id AS parentWorkerId FROM workers
        WHERE principal=? AND attempt_id=? AND harness=? AND state IN ('running','parking')
        AND json_extract(facts,'$.mode')='delegate' AND json_extract(facts,'$.bridgeState')='enabled'`).get(principal, ancestorJobId, context.self);
      if (!binding) throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Delegate has no active Board binding');
      ({ treeId, rootTask, parentWorkerId } = binding);
    }
    if (readOnly) {
      if (openBoardReader()) boardIndex ??= new BoardObservationIndex(stateDir);
    } else {
      openBoard();
      if (!board) throw boardError ?? new PeerPolicyError('BOARD_UNAVAILABLE', 'Board storage is unavailable');
    }
    boundPrincipal = principal;
    if (!readOnly) {
      // A verified root can reconcile a dead local owner's outstanding receipts
      // after restart. Delegates remain limited to their direct children.
      recoveryScope = { principal, treeId, parentWorkerId };
      recoverMailbox();
    }
    if (!readOnly && context.isRoot) await jobManager?.rebuildProjections?.({ principal, root: context.root, owner: instanceTask });
    return { principal, treeId, rootTask, parentWorkerId };
  }

  async function boardControl(name, args) {
    const scope = await boardScope(null, name === 'board_receipt');
    const issuer = JSON.stringify([scope.principal, scope.treeId, scope.parentWorkerId]);
    const lookup = { ...scope, commandId: args.commandId, issuer };
    if (name === 'board_handoff') return handoffPreempt(board, lookup, args.artifactRef, {
      backupRoot: preemptBackupRoot,
      readTask: async taskId => (await dshCall('bridge_check', { taskId, waitMs: 0 })).task,
    });
    if (name === 'board_receipt') {
      if (!boardReader || boardReader.db.prepare('PRAGMA user_version').get().user_version < 2) {
        throw new PeerPolicyError('BOARD_COMMAND_NOT_FOUND', 'Command not found in scope');
      }
      return getCommandReceipt(boardReader, lookup);
    }
    const submitted = board.writeTransaction((db, at) => {
      if (scope.parentWorkerId && !db.prepare(`SELECT 1 FROM workers WHERE principal=? AND tree_id=?
        AND worker_id=? AND parent_worker_id=?`).get(scope.principal, scope.treeId, args.targetWorkerId, scope.parentWorkerId)) {
        throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Commands require a directly created child');
      }
      const tx = { db, writeTransaction: fn => fn(db, at) };
      const fresh = args.action === 'preempt' && !db.prepare('SELECT 1 FROM commands WHERE command_id=?').get(args.commandId);
      const row = fresh && db.prepare('SELECT * FROM workers WHERE worker_id=? AND principal=? AND tree_id=?')
        .get(args.targetWorkerId, scope.principal, scope.treeId);
      if (row) {
        const facts = JSON.parse(row.facts);
        facts.capabilities = preemptCapabilities(row.harness, facts);
        // The mailbox can receipt an unsupported adapter without dispatching a process signal.
        facts.capabilities.supportedActions = [...new Set([...facts.capabilities.supportedActions,'preempt'])];
        db.prepare('UPDATE workers SET facts=? WHERE worker_id=?').run(JSON.stringify(facts), row.worker_id);
      }
      const view = submitCommand(tx,
        { ...args, ...scope, callerWorkerId: scope.parentWorkerId, issuer });
      if (row) {
        const facts = JSON.parse(db.prepare('SELECT facts FROM workers WHERE worker_id=?').get(row.worker_id).facts);
        facts.capabilities = preemptCapabilities(row.harness, facts);
        if (facts.capabilities.preempt === 'unsupported') {
          db.prepare('UPDATE workers SET facts=? WHERE worker_id=?').run(JSON.stringify(facts),row.worker_id);
          db.prepare('UPDATE commands SET consumed=1 WHERE command_id=?').run(args.commandId);
          return appendCommandReceipt(tx, { commandId:args.commandId, status:'unsupported', code:'ACTION_UNSUPPORTED', removePending:true });
        }
        facts.preempt = { commandId:args.commandId, attemptId:row.attempt_id, previousState:row.state,
          directory:pinPreempt(tx,row,facts), stopConfirmed:false, status:'received' };
        db.prepare("UPDATE workers SET facts=?,state='unknown' WHERE worker_id=?").run(JSON.stringify(facts),row.worker_id);
      }
      return view;
    });
    drainMailbox();
    return submitted;
  }

  function wake(input) {
    if (closing) return Promise.resolve(false);
    const promise = dispatchWake(board, { ...input, owner: instanceTask, deliver });
    // dispatchWake reserves synchronously. A concurrent no-op must not replace a live delivery.
    if (!deliveries.has(input.workerId)) {
      deliveries.set(input.workerId, promise);
      const clear = () => deliveries.delete(input.workerId);
      promise.then(clear, clear);
    }
    return promise;
  }

  function drainMailbox() {
    if (closing) return;
    recoverMailbox();
    const requests = consumeOwnerCommands(board, instanceTask);
    const batches = board.db.prepare(`SELECT worker_id AS workerId FROM workers WHERE owner=? AND state='parked'
      AND (json_array_length(facts,'$.wakeEvents')>0 OR (harness='dsh' AND json_extract(facts,'$.parkedReason')='instruction'
      AND json_array_length(facts,'$.queue')>0 AND coalesce(json_array_length(facts,'$.holds'),0)=0))`).all(instanceTask);
    dispatchOwnerRequests([...requests, ...batches.map(row=>({...row,boundary:true}))]);
  }

  function dispatchOwnerRequests(requests) {
    for (const input of requests) {
      if (input.refreshDsh || input.pause || input.preempt) {
        const work = input.preempt ? dispatchPreempt(board,input,{ stop:stopAttempt, backupRoot:preemptBackupRoot }) : dshBoundary(input);
        boundaries.add(work);
        work.then(() => boundaries.delete(work), error => {
          boundaries.delete(work);
          log({ phase: input.preempt ? 'board-preempt' : 'board-pause', code: error.code });
        });
      } else void wake(input).catch(error => log({ phase: 'board-wake', code: error.code }));
    }
  }

  function preemptCapabilities(harness, facts) {
    const preempt = preemptAdapter(harness, facts);
    const actions = (facts.capabilities.supportedActions ?? []).filter(action => action !== 'preempt');
    if (preempt !== 'unsupported') actions.push('preempt');
    return { ...facts.capabilities, supportedActions: actions, preempt };
  }

  async function stopAttempt({ harness, facts, principal, expectedAttemptId, targetWorkerId, owner, commandId }) {
    const adapter = preemptAdapter(harness, facts);
    if (adapter === 'unsupported') throw new PeerPolicyError('ACTION_UNSUPPORTED', 'No task-level stop API');
    const scope = await boardScope();
    if (scope.principal !== principal || owner !== instanceTask) throw new PeerPolicyError('BOARD_SCOPE_DENIED','Owner binding changed');
    if (adapter === 'peer_cancel') {
      const job = await jobManager.wait(expectedAttemptId,0);
      if (job.boardBinding?.owner !== owner || job.boardBinding?.workerId !== targetWorkerId ||
          job.boardBinding?.principal !== principal || job.target !== harness || job.jobId !== expectedAttemptId) {
        throw new PeerPolicyError('ACTION_UNSUPPORTED','No owner-managed job for this attempt');
      }
      const result = await jobManager.cancel(expectedAttemptId);
      return { acknowledged:result.cancelRequested === true, stopConfirmed:false };
    }
    const taskId = facts.taskId;
    const { task } = await dshCall('bridge_check',{ taskId, waitMs:0 });
    if (task?.submittedBy !== principal || task.id !== taskId || task.attemptId !== expectedAttemptId)
      throw new PeerPolicyError('STALE_ATTEMPT','DSH owner or attempt changed');
    board.writeTransaction((db, at) => {
      const row = db.prepare('SELECT * FROM workers WHERE worker_id=? AND attempt_id=? AND owner=?')
        .get(targetWorkerId,expectedAttemptId,owner);
      const current = row && JSON.parse(row.facts);
      if (current?.preempt?.commandId !== commandId || current.preempt.status !== 'dispatched')
        throw new PeerPolicyError('STALE_ATTEMPT','Board cancellation reservation changed');
      if (task.sessionId) current.sessionId = task.sessionId;
      const directory = task.workspace?.path ?? task.cwd;
      if (directory) current.workspace = { ...current.workspace, path:directory };
      current.preempt.directory = pinPreempt({ db,writeTransaction:fn=>fn(db,at) },row,current);
      db.prepare('UPDATE workers SET facts=? WHERE worker_id=?').run(JSON.stringify(current),targetWorkerId);
    });
    const result = await dshCall('bridge_cancel',{ taskId, expectedAttemptId, reason:'Board preempt' });
    if (result.id !== taskId || result.attemptId !== expectedAttemptId || result.submittedBy !== principal)
      throw new PeerPolicyError('STALE_ATTEMPT','DSH cancellation receipt belongs to another attempt');
    const acknowledged = result.cancel?.accepted === true || result.cancel?.alreadyFinished === true;
    const stopConfirmed = acknowledged && confirmedDshStop(result) && result.cancel.stopConfirmed !== false && !result.cancel.remaining?.length;
    return { acknowledged, stopConfirmed, evidenceRef: JSON.stringify([taskId,expectedAttemptId]) };
  }

  // A real host boundary notification can finish a draining pause without polling or a model turn.
  async function dshBoundary({ workerId, commandId, pause = false }) {
    const scope = await boardScope();
    const row = board.db.prepare(`SELECT attempt_id,control_rev,facts FROM workers
      WHERE owner=? AND principal=? AND tree_id=? AND worker_id=? AND harness='dsh' AND state='parking'`)
      .get(instanceTask, scope.principal, scope.treeId, workerId);
    if (!row) throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Missing DSH owner binding');
    const facts = JSON.parse(row.facts);
    const { taskId } = facts.resumePoint;
    if (!taskId || facts.taskId !== taskId) throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Missing DSH task binding');
    let { task } = await dshCall('bridge_check', { taskId, waitMs: 0 }, 30000);
    if (task?.id !== taskId || task.submittedBy !== scope.principal || task.attemptId !== row.attempt_id) {
      throw new PeerPolicyError('STALE_ATTEMPT', 'DSH task boundary changed');
    }
    if (pause) {
      const request = buildWakeInvocation({ harness: 'dsh', resumePoint: { taskId, route: 'pause' },
        packet: { controlRev: row.control_rev, deliveryId: commandId } });
      try {
        task = await dshCall(request.tool, request.args, 30000);
        if (!task.pause?.accepted || task.id !== taskId || task.submittedBy !== scope.principal) {
          throw Object.assign(new PeerPolicyError('WAKE_UNCONFIRMED', 'DSH pause was not confirmed'), { dshRefused:true });
        }
      } catch (error) {
        if (error.dshRefused) settleBoundary(board, { workerId, attemptId: row.attempt_id, completed: false });
        throw error;
      }
    }
    if (task.attemptId !== row.attempt_id || (facts.sessionId && task.sessionId !== facts.sessionId) ||
        task.stopConfirmed !== true || task.activeJobs !== 0 || task.activeChildren !== 0 || task.dispatchPending !== false ||
        (task.project && task.project.status !== 'paused') ||
        (!task.project && !['completed','failed','cancelled','awaiting_approval'].includes(task.status))) return false;
    return settleBoundary(board, { workerId, attemptId: task.attemptId });
  }

  async function finishAttempt(record) {
    const binding = record.boardBinding;
    if (!binding || binding.owner !== instanceTask || !board) return;
    const workerId = binding.workerId;
    await deliveries.get(workerId);
    // Committed commands either join this boundary or see its new state on submission.
    let more;
    do {
      const result = board.writeTransaction((db, at) => {
        const tx = { db, writeTransaction: fn => fn(db, at) };
        const requests = closing ? [] : consumeOwnerCommands(tx, instanceTask);
        more = !closing && db.prepare('SELECT 1 FROM commands WHERE owner=? AND consumed=0 LIMIT 1').get(instanceTask);
        const queued = !more && settleBoundary(tx, { workerId, attemptId: record.jobId, completed: record.status === 'completed',
          stopped: record.exitCode != null || record.signal != null });
        return { queued, requests };
      });
      dispatchOwnerRequests(result.requests);
      if (more) await new Promise(resolve => setImmediate(resolve));
      else if (result.queued && !closing) await wake({ workerId, boundary: true });
    } while (more);
  }

  async function deliver({ workerId, harness, resumePoint, packet, previous }) {
    assertOpen();
    const scope = await boardScope();
    const row = board.db.prepare('SELECT * FROM workers WHERE principal=? AND tree_id=? AND worker_id=? AND owner=?')
      .get(scope.principal, scope.treeId, workerId, instanceTask);
    if (!row) throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Worker is outside owner scope');
    assertAdmission(board, row.parent_worker_id);
    if (harness === 'dsh') {
      const { tool, args } = buildWakeInvocation({ harness, resumePoint, packet });
      const { task } = await dshCall('bridge_check', { taskId: args.taskId, waitMs: 0 }, 30000);
      if (JSON.parse(row.facts).taskId !== args.taskId || task?.id !== args.taskId ||
          task.submittedBy !== scope.principal || task.attemptId !== previous || (task.sessionId ?? null) !== (resumePoint.sessionId ?? null)) {
        throw new PeerPolicyError('STALE_ATTEMPT', 'DSH task no longer matches its parked binding');
      }
      assertWorkspaceAvailable(board, task.workspace?.path ?? task.cwd, 'wake');
      assertOpen();
      let result;
      try { result = await dshCall(tool,args,30000); }
      catch (error) {
        // The mutation may have committed even if its HTTP response was lost.
        // The host projection can still prove this exact reserved delivery.
        if (!error.dshRefused) return { pending:true };
        throw error;
      }
      if ((tool === 'bridge_resume' && !result.resume?.accepted) ||
          result.id !== args.taskId || result.submittedBy !== scope.principal) {
        throw new PeerPolicyError('WAKE_UNCONFIRMED', 'DSH did not confirm the command');
      }
      // Admission may only reopen worker dispatch. Host projection acknowledges
      // this reservation when the matching delivery reaches an adapter receipt.
      return { pending:true };
    }
    const { context } = await resolveContext();
    const previousJob = await jobManager.wait(previous, 0);
    if (previousJob?.boardBinding?.workerId !== workerId || previousJob.status !== 'completed') {
      throw new PeerPolicyError('WAKE_UNCONFIRMED', 'Previous turn lacks a confirmed boundary');
    }
    const plan = planPeerCall(context, { target: harness, mode: previousJob.mode, rootTask: previousJob.rootTask });
    const allocation = jobManager.allocate();
    const built = buildWakeInvocation({ harness, resumePoint, packet, lastMessageFile: allocation.lastMessageFile, peer: config.peers[harness] });
    let credential = null;
    if (previousJob.bridge?.state === 'enabled') {
      credential = await resolvedBridgeClient.prepareDelegateCredential();
      if (credential?.principal?.id !== scope.principal) throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Delegate identity changed');
    }
    const childEnv = childEnvironment(env, plan.childEnv, { mode: previousJob.mode, bridgeCredential: credential });
    if (credential && config.bridge) childEnv.DSH_BRIDGE_URL = config.bridge.url;
    let prompt = built.prompt;
    if (!built.sessionId && !resumePoint.taskPacket) {
      const original = await readFile(path.join(stateDir, 'jobs', workerId, 'prompt.txt'), 'utf8');
      prompt = original + '\n\n' + prompt;
    } else prompt = buildPeerPreamble(plan) + '\n\n' + prompt;
    const timeoutMs = resumePoint.deadlineAt - now();
    if (timeoutMs <= 0) throw new PeerPolicyError('WAKE_BUDGET_EXHAUSTED', 'Original deadline expired');
    for (const dir of [built.invocation.cwd, ...(resumePoint.addDirs ?? [])]) {
      assertAdmission(board, row.parent_worker_id, dir);
    }
    assertOpen();
    const job = await jobManager.start({ ...allocation, plan, invocation: built.invocation, prompt, env: childEnv,
      boardBinding: { ...previousJob.boardBinding, previous }, workspace: previousJob.workspace,
      bridge: previousJob.bridge, cwd: built.invocation.cwd, sessionIdRequested: built.sessionId,
      timeoutMs, title: previousJob.title });
    if (!job.pid || ['failed', 'cancelled', 'timed_out', 'lost'].includes(job.status) ||
        (job.exitCode != null && job.exitCode !== 0) || job.signal != null) {
      throw new PeerPolicyError('WAKE_UNCONFIRMED', 'Peer launch unconfirmed');
    }
    return { attemptId: job.jobId };
  }

  async function boardReadScope() {
    const scope = await boardScope(null, true);
    const self = scope.parentWorkerId;
    return { ...scope, workerIds: self === null ? null :
      boardIndex.visible.all(scope.principal, scope.treeId, self, self).map(row => row.id) };
  }

  async function checkJobScope(job) {
    if (job.boardBinding && !isBoardJobVisible(await boardReadScope(), job)) {
      throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Peer job outside the bound Board scope');
    }
  }

  async function requireReadableJob(jobId) {
    await requireReady();
    // A normal wait can mark an orphaned disk record lost and project it to Board.
    await checkJobScope(await jobManager.wait(jobId, 0, { reconcileLost:false }));
  }

  async function readBoard(name, args) {
    const scope = await boardReadScope();
    const board = boardReader;
    let selected = args.workerIds ?? null;
    const visible = scope.workerIds;
    if (visible !== null) {
      if ((args.targetWorkerId && !visible.includes(args.targetWorkerId)) || selected?.some(id => !visible.includes(id))) {
        throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Worker is outside this delegate scope');
      }
      selected ??= visible;
    }
    if (name === 'board_capabilities') {
      const row = board?.db.prepare('SELECT harness,facts FROM workers WHERE principal=? AND tree_id=? AND worker_id=?')
        .get(scope.principal,scope.treeId,args.targetWorkerId);
      if (!row) throw new PeerPolicyError('BOARD_WORKER_NOT_FOUND','Worker not found in scope');
      return preemptCapabilities(row.harness,JSON.parse(row.facts));
    }
    if (name === 'board_events') return board?.getEvents({ ...scope, ...args, workerIds: selected }) ??
      { events: [], nextAfter: args.after ?? 0, hasMore: false };
    await Promise.allSettled([...finalProjections.values()].filter(({ binding }) =>
      binding.treeId === scope.treeId && binding.principal === scope.principal &&
      (!selected || selected.includes(binding.workerId))).map(entry => entry.projection));
    const snapshot = board?.getSnapshot({ ...scope, workerIds: selected }) ??
      { boardProtocolVersion: 1, treeId: scope.treeId, rootTask: null, asOf: now(), lastHostEventAt: null, cursor: 0, workers: [] };
    await Promise.all(snapshot.workers.map(async worker => {
      const facts = worker.facts;
      facts.capabilities = preemptCapabilities(worker.harness, facts);
      if (worker.state === 'running' && facts.ownerPid && !isProcessAlive(facts.ownerPid)) {
        worker.state = 'unknown';
        facts.missingEvidence = [...new Set([...facts.missingEvidence, 'owner'])];
      }
      if (worker.harness === 'dsh' && facts.taskId) {
        const previous = dshPages.get(worker.workerId);
        const after = Math.max(previous?.nextAfter ?? 0, facts.eventCursor ?? 0);
        try {
          const page = await dshPage(facts.taskId, scope.principal, after);
          facts.lastVerifiableStep = page.steps.at(-1) ?? (previous?.nextAfter === after ? previous.step : null) ?? facts.lastVerifiableStep;
          facts.eventCursor = page.nextAfter;
          if (page.nextAfter >= (dshPages.get(worker.workerId)?.nextAfter ?? 0)) {
            dshPages.set(worker.workerId, { nextAfter: page.nextAfter, step: facts.lastVerifiableStep });
          }
          if (facts.lastVerifiableStep?.at > (worker.lastHostEventAt ?? 0)) {
            worker.lastHostEventAt = facts.lastVerifiableStep.at;
            snapshot.lastHostEventAt = Math.max(snapshot.lastHostEventAt ?? 0, worker.lastHostEventAt);
          }
        } catch (error) {
          if (error.code === 'BOARD_SCOPE_DENIED') throw error;
          facts.missingEvidence = [...new Set([...facts.missingEvidence, 'taskEvents'])];
        }
      }
      if (Number.isInteger(facts.startedAt)) {
        facts.elapsedMs = Math.max(0, (facts.endedAt ?? snapshot.asOf) - facts.startedAt);
        facts.pidAlive = worker.state === 'unknown' || !facts.pid ? null : worker.state === 'running' && isProcessAlive(facts.pid);
      }
      const cwd = facts.cwd ?? facts.workspace?.cwd;
      // Settlement sampled this attempt's workspace before persisting job.json.
      // A later occupant of the directory cannot contribute evidence to it.
      if (!cwd || facts.endedAt != null || !['running', 'parking'].includes(worker.state)) return;
      const baseline = facts.workspace;
      const shared = boardIndex.shared({ ...worker, facts: { ...facts, cwd } });
      const key = JSON.stringify([cwd, baseline?.baseCommit, baseline?.sharedCwdUnknownAuthor, shared]);
      let sampling = gitSamples.get(key);
      if (!sampling) {
        sampling = sampleWorkspace(cwd, baseline ?? null, shared).finally(() => gitSamples.delete(key));
        gitSamples.set(key, sampling);
      }
      facts.workspace = await sampling;
      facts.missingEvidence = [...(facts.missingEvidence ?? []).filter(item => !['workspace', 'authorship'].includes(item)),
        ...workspaceEvidence(facts.workspace)];
    }));
    return snapshot;
  }

  async function dshCall(name, args, timeoutMs = 3000) {
    if (!isLocalBridgeUrl(config?.bridge?.url)) throw new PeerPolicyError('BOARD_UNAVAILABLE', 'DSH endpoint is unavailable');
    const { effectiveEnv } = await resolveContext();
    const credential = await resolveBridgeCredential({ env: effectiveEnv, credentialFile: config.bridge.credentialFile });
    if (!credential) throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'DSH credential is unavailable');
    const response = await fetchImpl(config.bridge.url, { method: 'POST', redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs), headers: { 'Content-Type': 'application/json',
        Authorization: `Bearer ${credential}`, ...bridgeViaHeaders(effectiveEnv) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name, arguments: args } }) });
    if (!response.ok) throw new PeerPolicyError('BOARD_UNAVAILABLE', 'DSH observation is unavailable');
    const reply = (await response.json()).result;
    if (name === 'bridge_cancel' && reply?.isError && reply.content?.some(item =>
      item.type === 'text' && item.text?.includes('INVALID_ARGUMENTS') && item.text.includes('Unexpected expectedAttemptId'))) {
      throw new PeerPolicyError('ACTION_UNSUPPORTED','DSH transport does not support attempt-bound cancellation');
    }
    if (reply?.isError) throw Object.assign(new PeerPolicyError('BOARD_UNAVAILABLE', 'DSH request was refused'), { dshRefused:true });
    if (!reply?.structuredContent) throw new PeerPolicyError('BOARD_UNAVAILABLE', 'DSH request failed');
    return reply.structuredContent;
  }

  async function dshPage(taskId, principal, after) {
    let owner, rows;
    if (taskStore) {
      owner = taskStore.get(taskId).submittedBy;
    } else {
      // The stdio peer lives outside DSH. Its loopback bridge_check with zero
      // wait reads the host's TaskStore.events(taskId, {after,limit}) directly.
      const value = await dshCall('bridge_check', { taskId, after, limit: 100, waitMs: 0 });
      if (value?.task?.id !== taskId || !Array.isArray(value.events)) throw new PeerPolicyError('BOARD_UNAVAILABLE', 'DSH event page is unavailable');
      owner = value.task.submittedBy;
      rows = value.events;
    }
    if (owner !== principal) throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'DSH task has a different owner');
    return taskStore ? observeDshEvents(taskStore, taskId, { after }) : summarizeDshEvents(rows, after);
  }

  async function capabilities() {
    const { context, error: contextError, source } = await resolveContext();
    const peers = {};
    for (const target of PEER_TARGETS) {
      const peer = config?.peers?.[target] ?? null;
      const entry = {
        configured: Boolean(peer),
        enabled: peer?.enabled === true,
        // What a plain peer_ask would pass when the call names neither model nor effort.
        defaultModel: peer?.model ?? null,
        defaultReasoningEffort: peer ? (target === 'codex' ? (peer.reasoningEffort ?? null) : (peer.effort ?? null)) : null,
        // The per-call values a reasoningEffort argument may name right now.
        reasoningEfforts: peer ? effortChoices(target, peer) : [],
        // Whether per-call read-only `webSearch` toggling is supported on this target.
        webSearchControl: !peer ? false : target === 'claude-code' ? true : target === 'antigravity' ? Boolean(peer.readOnlyAgent && peer.readOnlyWebAgent) : false,
        modes: {},
      };
      for (const mode of PEER_MODES) {
        if (!context) {
          entry.modes[mode] = { allowed: false, code: contextError?.code ?? 'PEER_SELF_UNKNOWN' };
          continue;
        }
        try {
          planPeerCall(context, { target, mode });
          entry.modes[mode] = entry.enabled ? { allowed: true } : { allowed: false, code: 'PEER_NOT_CONFIGURED' };
        } catch (error) {
          entry.modes[mode] = { allowed: false, code: error.code };
        }
      }
      peers[target] = entry;
    }
    return {
      server: PEER_SERVER_NAME,
      version: PEER_SERVER_VERSION,
      self: context?.self ?? null,
      chain: context ? formatChain(context.chain) : null,
      chainSource: source,
      root: context?.root ?? null,
      depth: context?.depth ?? null,
      isRootController: context?.isRoot ?? null,
      maxDepth: context?.maxDepth ?? null,
      maxDelegateDepth: context?.maxDelegateDepth ?? null,
      rootTask: context ? (context.isRoot ? defaultRootTask : context.rootTask) : null,
      contextError: contextError ? { code: contextError.code, message: contextError.message } : null,
      configError: config ? null : { code: configError?.code ?? 'PEER_CONFIG_INVALID', message: configError?.message ?? 'peer config is not loaded' },
      peers,
      limits,
    };
  }

  async function startAsk(args) {
    const context = await requireReady();
    if (args.rootTask !== undefined && !context.isRoot) {
      throw new PeerPolicyError('PEER_ARGS_INVALID', 'only the root controller may set rootTask; it is inherited below the root', { field: 'rootTask' });
    }
    // Every call carries a root task: inherited below the root; at the root the explicit
    // label or this server instance's own label (one controller session).
    const rootTask = context.isRoot ? (args.rootTask ?? defaultRootTask) : context.rootTask;
    // Policy first: a refused call must not depend on whether the peer is installed.
    const plan = planPeerCall(context, { target: args.target, mode: args.mode, rootTask });
    const peer = config.peers[args.target];
    let priorWorkerId = null;
    if (!peer || peer.enabled !== true) throw new PeerPolicyError('PEER_NOT_CONFIGURED', `peer "${args.target}" is not configured or disabled on this host`, { field: 'target' });
    if (!path.isAbsolute(args.cwd)) throw new PeerPolicyError('PEER_ARGS_INVALID', 'cwd must be an absolute path', { field: 'cwd' });
    if (args.sessionId !== undefined) {
      const prior = await jobManager.findSession(args.target, args.sessionId);
      if (!prior) {
        throw new PeerPolicyError('PEER_SESSION_UNKNOWN', 'only sessions created by an earlier peer job of the same target can be continued', { field: 'sessionId' });
      }
      // A read-only claude-code peer runs with --no-session-persistence: it never wrote
      // a session, so there is nothing to continue however the ledger looks.
      if (prior.target === 'claude-code' && prior.readOnly === true) {
        throw new PeerPolicyError(
          'PEER_SESSION_NOT_RESUMABLE',
          'a read-only claude-code peer runs with --no-session-persistence and leaves no session to continue; ask again without sessionId',
          { field: 'sessionId' },
        );
      }
      // Another controller session (or another task) sharing this ledger cannot take
      // over the session: root controller and root task must both match.
      if (prior.root !== context.root || prior.rootTask === null || prior.rootTask === undefined || prior.rootTask !== plan.rootTask) {
        throw new PeerPolicyError('PEER_SESSION_FOREIGN', 'that session belongs to another root controller session or task; pass the same rootTask it was created under', { field: 'sessionId' });
      }
      if (typeof prior.cwd === 'string' && !samePath(prior.cwd, args.cwd)) {
        throw new PeerPolicyError('PEER_ARGS_INVALID', `a continued session keeps its working directory ${prior.cwd}`, { field: 'cwd' });
      }
      priorWorkerId = prior.boardBinding?.workerId ?? prior.jobId;
      if (prior.boardBinding?.owner) {
        const scope = await boardScope();
        if (scope.principal !== prior.boardBinding.principal || scope.treeId !== prior.boardBinding.treeId ||
            (scope.parentWorkerId && scope.parentWorkerId !== prior.boardBinding.parentWorkerId)) {
          throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Session is outside the caller’s Board scope');
        }
      }
    }
    let info;
    try {
      info = await statImpl(args.cwd);
    } catch {
      info = null;
    }
    if (!info?.isDirectory?.()) throw new PeerPolicyError('PEER_ARGS_INVALID', 'cwd must be an existing directory', { field: 'cwd' });
    const allocation = jobManager.allocate();
    const invocation = buildInvocation(
      { target: args.target, mode: args.mode, cwd: args.cwd, sessionId: args.sessionId ?? null, model: args.model ?? null, reasoningEffort: args.reasoningEffort ?? null, webSearch: args.webSearch ?? null, addDirs: args.addDirs ?? [], lastMessageFile: allocation.lastMessageFile },
      peer,
    );
    let bridgeCredential = null;
    let bridge = { state: 'disabled', reason: args.mode === 'delegate' ? 'PEER_NOT_CONFIGURED' : 'PEER_BRIDGE_READ_ONLY' };
    if (args.mode === 'delegate' && resolvedBridgeClient) {
      try {
        bridgeCredential = await resolvedBridgeClient.prepareDelegateCredential();
        bridge = { state: 'enabled' };
      } catch (error) {
        if (error?.code === 'PEER_BRIDGE_ADMIN_DELEGATION_FORBIDDEN') throw error;
        bridge = { state: 'disabled', reason: 'PEER_BRIDGE_UNAVAILABLE' };
      }
    }
    const prompt = `${buildPeerPreamble(plan)}\n\n${args.prompt}`;
    const childEnv = childEnvironment(env, plan.childEnv, { mode: args.mode, bridgeCredential });
    if (bridgeCredential !== null && config.bridge) {
      for (const key of Object.keys(childEnv)) if (key.toUpperCase() === 'DSH_BRIDGE_URL') delete childEnv[key];
      childEnv.DSH_BRIDGE_URL = config.bridge.url;
    }
    let boardBinding = null, workspace = null;
    if (configuredState && resolveLineage) {
      try {
        boardBinding = await boardScope(bridgeCredential?.principal?.id);
        if (context.isRoot) boardBinding.rootTask = boardRootTask ??= rootTask;
        const { ancestorJobId } = await resolveContext();
        const origin = context.isRoot ? rootSession :
          (await jobManager.wait(ancestorJobId, 0, { reconcileLost: false })).boardBinding?.rootSession ?? null;
        Object.assign(boardBinding, { version: 2, rootSession: origin, owner: instanceTask, workerId: allocation.jobId,
          resumePoint: { cwd: invocation.cwd, mode: args.mode, addDirs: args.addDirs ?? [], model: invocation.model,
            reasoningEffort: invocation.reasoningEffort, webSearch: args.webSearch ?? null,
            deadlineAt: now() + (args.timeoutMs ?? limits.timeoutMs) } });
        workspace = await sampleWorkspace(invocation.cwd);
      } catch (error) {
        const { ancestorJobId } = await resolveContext();
        if (ancestorJobId && openBoardReader()?.db.prepare('SELECT 1 FROM workers WHERE attempt_id=?').get(ancestorJobId)) throw error;
        log({ phase: 'board-binding', code: error.code ?? 'BOARD_UNAVAILABLE' });
      }
    }
    // A fresh or Board-disabled caller can still share a previously pinned cwd.
    const pins = configuredState && openBoardReader();
    if (pins) {
      assertAdmission(pins, boardBinding?.parentWorkerId);
      for (const dir of [invocation.cwd, ...(args.addDirs ?? [])]) {
        assertAdmission(pins, priorWorkerId, dir);
      }
    }
    assertOpen();
    return jobManager.start({
      jobId: allocation.jobId,
      invocation,
      plan,
      prompt,
      env: childEnv,
      bridge,
      boardBinding,
      workspace,
      timeoutMs: args.timeoutMs ?? limits.timeoutMs,
      title: args.title ?? null,
      cwd: invocation.cwd,
      sessionIdRequested: args.sessionId ?? null,
      // What buildInvocation actually passed, and where it came from.
      model: invocation.model,
      modelSource: invocation.modelSource,
      reasoningEffort: invocation.reasoningEffort,
      effortSource: invocation.effortSource,
      webSearch: invocation.webSearch ?? null,
    });
  }

  /** Close out ONE root task into its durable record (see src/peer/closeout.mjs). */
  async function recordCloseout(args) {
    const context = await requireReady();
    // rootTask resolves exactly like ask(): explicit at the root, inherited below it.
    if (args.rootTask !== undefined && !context.isRoot) {
      throw new PeerPolicyError('PEER_ARGS_INVALID', 'only the root controller may set rootTask; it is inherited below the root', { field: 'rootTask' });
    }
    const rootTask = context.isRoot ? (args.rootTask ?? defaultRootTask) : context.rootTask;
    if (config.records?.enabled === false) {
      throw new PeerPolicyError('PEER_NOT_CONFIGURED', 'record closeout is disabled on this host (records.enabled is false)', { field: 'records' });
    }
    const bridgeTaskIds = Array.isArray(args.bridgeTaskIds) ? args.bridgeTaskIds : [];
    if (bridgeTaskIds.length > 0 && !resolvedBridgeClient) {
      throw new PeerPolicyError('PEER_NOT_CONFIGURED', 'bridgeTaskIds needs a configured bridge client (config.bridge url and credential)', { field: 'bridgeTaskIds' });
    }
    return closeoutRootTask({
      input: args,
      rootTask,
      context: { self: context.self, chain: context.chain, root: context.root },
      jobs: jobManager,
      // closeoutRootTask requires the dossier/resultText surface; with no bridge client
      // every bridge-task path is refused above, so this stub is never actually called.
      bridge: resolvedBridgeClient ?? NO_BRIDGE,
      stateDir: config.stateDir,
      recordsConfig: config.records,
      resolveBoardScope: async () => {
        const scope = await boardReadScope();
        const parent = scope.parentWorkerId;
        return { ...scope, rootSession: context.isRoot ? rootSession : null,
          bridgeTaskIds: boardIndex?.dshTasks.all(scope.principal, scope.treeId, parent, parent, parent).map(row => row.id) ?? [] };
      },
      now,
    });
  }

  /** The durable records known to the index, newest first by closedAt. */
  async function recordList(args) {
    await requireReady();
    const closedAtOf = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY);
    const index = await readIndex(config.stateDir);
    const records = [...index.values()]
      .sort((a, b) => closedAtOf(b.closedAt) - closedAtOf(a.closedAt))
      .slice(0, args.limit ?? 20)
      .map((record) => ({
        recordId: record.recordId ?? null,
        owner: record.owner ?? null,
        title: record.title ?? null,
        rootTask: record.rootTask ?? null,
        path: record.path ?? null,
        outcome: record.outcome ?? null,
        keep: record.keep === true,
        closedAt: record.closedAt ?? null,
        eligibleAt: record.eligibleAt ?? null,
        sessions: [...record.sessions.values()].map((session) => ({
          harness: session.harness ?? null,
          id: session.id ?? null,
          state: session.state ?? null,
          ...(Object.hasOwn(session, 'submittedBy') ? { submittedBy: session.submittedBy } : {}),
          ...(session.retry ? { retry: session.retry } : {}),
        })),
      }));
    return { records };
  }

  /** Run one retention sweep with the clients this server owns (never overlaps). */
  async function runSweepNow(dryRun, retry) {
    let codexThreads = null;
    if (typeof resolvedCodexThreadsFactory === 'function') {
      try {
        codexThreads = resolvedCodexThreadsFactory();
      } catch (error) {
        log({ phase: 'sweep-client', code: error?.code ?? 'E_SWEEP' });
        codexThreads = null;
      }
    }
    try {
      return await sweepRecords({
        stateDir: config.stateDir,
        now,
        dryRun,
        retry,
        codexThreads,
        bridge: resolvedBridgeClient && {
          ...resolvedBridgeClient,
          async cleanup(taskId, options) {
            const dossier = await resolvedBridgeClient.dossier(taskId);
            const pins = openBoardReader();
            if (pins) assertWorkspaceAvailable(pins, dossier?.workspace?.path ?? dossier?.request?.cwd, 'cleanup',
              { hasSessionPins: pins.db.prepare('PRAGMA user_version').get().user_version >= 2 });
            return resolvedBridgeClient.cleanup(taskId, options);
          },
        },
        claudeProjectsDir: config.records?.claudeProjectsDir ?? null,
        antigravityDataDir: config.records?.antigravityDataDir ?? null,
      });
    } finally {
      try {
        await codexThreads?.close?.();
      } catch (error) {
        log({ phase: 'sweep-close', code: error?.code ?? 'E_SWEEP' });
      }
    }
  }

  /** One sweep at a time: a second request waits for the running sweep, timer ticks skip. */
  function runSweep(dryRun, retry = null) {
    const previous = sweepInFlight;
    const promise = (async () => {
      if (previous) {
        try {
          await previous;
        } catch {
          // the earlier sweep's failure belongs to its own caller
        }
      }
      return runSweepNow(dryRun, retry);
    })();
    sweepInFlight = promise;
    const settled = () => { if (sweepInFlight === promise) sweepInFlight = null; };
    promise.then(settled, settled);
    return promise;
  }

  async function cleanupRun(args) {
    await requireReady();
    return runSweep(args.dryRun ?? true, args.retry ?? null);
  }

  /** Retention sweep timers: unref'd, never overlapping, cleared by close(). */
  function startSweepTimers() {
    if (startSweepTimer !== true || !config) return;
    const records = config.records;
    if (!records || records.enabled !== true) return;
    if (!Number.isInteger(records.sweepIntervalMinutes) || records.sweepIntervalMinutes <= 0) return;
    const tick = () => {
      if (sweepInFlight) return;
      void runSweep(false).catch((error) => log({ phase: 'sweep-timer', code: error?.code ?? 'E_SWEEP' }));
    };
    firstSweepTimer = setTimeout(() => {
      firstSweepTimer = null;
      tick();
    }, Math.min(FIRST_SWEEP_DELAY_MS, MAX_TIMER_MS));
    firstSweepTimer.unref?.();
    sweepTimer = setInterval(tick, Math.min(records.sweepIntervalMinutes * 60_000, MAX_TIMER_MS));
    sweepTimer.unref?.();
  }

  function stopSweepTimers() {
    if (firstSweepTimer !== null) {
      clearTimeout(firstSweepTimer);
      firstSweepTimer = null;
    }
    if (sweepTimer !== null) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  startSweepTimers();

  async function call(name, args = {}) {
    assertOpen();
    const spec = tools.find((entry) => entry.name === name);
    if (!spec) throw new ProtocolError(-32602, `Unknown tool: ${String(name)}`, { code: 'PEER_UNKNOWN_TOOL' });
    validateArgs(spec, args ?? {});
    switch (name) {
      case 'peer_capabilities':
        return capabilities();
      case 'board_status':
      case 'board_events':
      case 'board_capabilities':
        return whileOpen(() => readBoard(name, args));
      case 'board_command':
      case 'board_handoff':
      case 'board_receipt':
        return whileOpen(() => boardControl(name, args));
      case 'peer_ask': {
        const job = await whileOpen(() => startAsk(args));
        const waitMs = args.waitMs ?? Math.min(limits.maxWaitMs, 55_000);
        return { job: waitMs > 0 ? await jobManager.wait(job.jobId, waitMs) : job };
      }
      case 'peer_check': {
        await whileOpen(() => requireReadableJob(args.jobId));
        const job = await jobManager.wait(args.jobId, args.waitMs ?? 0);
        if (args.waitMs > 0) await whileOpen(() => checkJobScope(job));
        return { job };
      }
      case 'peer_result':
        await whileOpen(() => requireReadableJob(args.jobId));
        return jobManager.result(args.jobId, { offset: args.offset ?? 0, limit: args.limit ?? 20_000 });
      case 'peer_cancel':
        await whileOpen(() => requireReadableJob(args.jobId));
        return jobManager.cancel(args.jobId);
      case 'peer_list':
        return whileOpen(async () => {
          await requireReady();
          let scope = null;
          if (resolveLineage && resolvedBridgeClient && bridgeEnvValue(env, 'DSH_BRIDGE_DISABLED') !== '1') {
            scope = await boardReadScope();
          }
          const parent = scope?.parentWorkerId;
          const jobIds = scope && boardIndex
            ? boardIndex.peerAttempts.all(scope.principal, scope.treeId, parent, parent, parent).map(row => row.id) : [];
          return { jobs: await jobManager.list({ limit: args.limit ?? 20, jobIds, scope }) };
        });
      case 'record_closeout':
        return whileOpen(() => recordCloseout(args));
      case 'record_list':
        return whileOpen(() => recordList(args));
      case 'cleanup_run':
        return whileOpen(() => cleanupRun(args));
      default:
        throw new ProtocolError(-32602, `Unknown tool: ${String(name)}`, { code: 'PEER_UNKNOWN_TOOL' });
    }
  }

  const validId = (id) => typeof id === 'string' || Number.isSafeInteger(id);

  /** Handle one decoded JSON-RPC message; resolves the reply object or null. */
  async function handle(message) {
    if (!isPlainObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return { jsonrpc: '2.0', id: validId(message?.id) ? message.id : null, error: { code: -32600, message: 'Invalid Request' } };
    }
    // A notification omits the id; a present id must be a string or an integer (MCP).
    if (!Object.hasOwn(message, 'id')) return null;
    const { id, method, params } = message;
    if (!validId(id)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: id must be a string or an integer' } };
    if (method === 'initialize') {
      const requested = params?.protocolVersion;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: {} },
          serverInfo: { name: PEER_SERVER_NAME, version: PEER_SERVER_VERSION },
          instructions: INSTRUCTIONS,
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools } };
    if (method === 'tools/call') {
      try {
        const value = await call(params?.name, params?.arguments ?? {});
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value } };
      } catch (error) {
        if (error instanceof ProtocolError) return { jsonrpc: '2.0', id, error: { code: error.rpcCode, message: error.message, data: error.data } };
        const detail = isPlainObject(error?.detail) && typeof error.detail.field === 'string' ? { field: error.detail.field } : undefined;
        const body = { code: error?.code ?? 'INTERNAL', message: String(error?.message ?? error),
          ...(Number.isInteger(error.status) ? { status: error.status } : {}), ...(detail ? { details: detail } : {}) };
        return { jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify(body) }] } };
      }
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  }

  /** Attach to line-delimited stdio. Replies are written in completion order. */
  function attach({ input, output, createInterface }) {
    const reader = createInterface({ input, crlfDelay: Infinity });
    const write = (reply) => {
      try {
        output.write(`${JSON.stringify(reply)}\n`);
      } catch {
        // the client went away; nothing left to answer
      }
    };
    reader.on('line', (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      handle(message)
        .then((reply) => { if (reply) write(reply); })
        .catch(() => write({ jsonrpc: '2.0', id: validId(message?.id) ? message.id : null, error: { code: -32603, message: 'Internal error' } }));
    });
    return reader;
  }

  return Object.freeze({
    handle,
    call,
    capabilities,
    attach,
    tools,
    dshSubmissionBinding: () => whileOpen(async () => {
      const scope = await boardScope();
      const { ancestorJobId } = await resolveContext();
      if (scope.parentWorkerId === null) boardRootTask ??= scope.rootTask;
      return { ...scope, parentAttemptId:ancestorJobId, owner:instanceTask, ownerPid:process.pid, ownerHost:hostname(),
        ownerStartedAt:Math.round(Date.now() - process.uptime() * 1000) };
    }),
    // Trusted host signals. These are deliberately outside the model-facing MCP catalog.
    parkAtBoundary: input => whileOpen(async () => {
      const scope = await boardScope();
      if (scope.parentWorkerId || !board.db.prepare('SELECT 1 FROM workers WHERE worker_id=? AND tree_id=? AND principal=?')
        .get(input.workerId, scope.treeId, scope.principal)) throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Root boundary required');
      return requestParking(board, input);
    }),
    wakeOnEvents: ({ workerId, events }) => whileOpen(async () => {
      const scope = await boardScope();
      if (scope.parentWorkerId) throw new PeerPolicyError('BOARD_SCOPE_DENIED', 'Root dependency evidence required');
      const owner = routeWakeEvents(board, { ...scope, workerId, events });
      if (owner === null) return false;
      return owner === instanceTask ? wake({ workerId }) : true;
    }),
    confirmDshBoundary: workerId => whileOpen(() => dshBoundary({ workerId })),
    close() {
      if (closePromise) return closePromise;
      closing = true;
      clearInterval(mailboxTimer);
      mailboxWatcher?.close();
      stopSweepTimers();
      closePromise = (async () => {
        await Promise.allSettled([...starts, ...deliveries.values()]);
        await jobManager?.close();
        await Promise.allSettled([...boundaries, sweepInFlight]);
        try {
          const writers = await Promise.allSettled([attemptWriter?.close(), boardWriter?.close()]);
          const failed = writers.find(result => result.status === 'rejected');
          if (failed) throw failed.reason;
        } finally {
          mailboxWatcher?.close();
          clearInterval(mailboxTimer);
          try {
            if (board && recoveryScope) {
              board.db.prepare("UPDATE workers SET facts=json_set(facts,'$.ownerExited',json('true')) WHERE owner=? AND state<>'settled'").run(instanceTask);
              recoverOwnerCommands(board, { exitedOwner: instanceTask });
            }
          } finally {
            boardIndex?.close();
            boardReader?.close();
            board?.close();
          }
        }
      })();
      return closePromise;
    },
  });
}

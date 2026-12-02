#!/usr/bin/env node
// agent-peer MCP stdio server (contract agent-peer-v1).
//
// Required environment (set in the harness's MCP server config, never by a model):
//   AGENT_BRIDGE_SELF   which harness this server runs inside: claude-code | codex | antigravity
//   AGENT_PEER_CONFIG   absolute path of the operator peer config JSON
// Inherited from a calling harness when this harness was itself started as a peer:
//   AGENT_BRIDGE_CHAIN, AGENT_BRIDGE_MAX_DEPTH, AGENT_BRIDGE_MAX_DELEGATE_DEPTH, AGENT_BRIDGE_ROOT_TASK
// The inherited chain is cross-checked against the lineage ledger in the peer state
// directory (src/peer/lineage.mjs), so a harness that drops those variables when it
// starts MCP servers still cannot make this server believe it is a root controller.
//
// A missing or invalid config does not stop the server: tools/list still works and
// peer_capabilities reports the problem, so the controller sees why calls are refused.
import process from 'node:process';
import readline from 'node:readline';

import { loadPeerConfig } from '../src/peer/config.mjs';
import { applyLineage, findLedgerAncestor, readProcessTable } from '../src/peer/lineage.mjs';
import { createPeerServer } from '../src/peer/server.mjs';
import { serveSubmissionBinding, submissionSocket } from '../src/board/dsh-binding.mjs';

const diagnostic = (record) => process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), component: 'agent-peer', ...record })}\n`);

let config = null;
let configError = null;
try {
  config = await loadPeerConfig({ env: process.env });
} catch (error) {
  configError = error;
  diagnostic({ phase: 'config', code: error?.code ?? 'E_CONFIG', field: error?.detail?.field ?? null });
}

const resolveLineage = config
  ? async (env) => {
      const table = readProcessTable();
      const ancestor = await findLedgerAncestor({ stateDir: config.stateDir, pid: process.pid, table });
      const resolved = applyLineage(env, ancestor);
      diagnostic({ phase: 'lineage', source: resolved.source, ancestorPid: ancestor?.ancestorPid ?? null });
      return resolved;
    }
  : null;

const server = createPeerServer({ env: process.env, config, configError, resolveLineage });
let closeBinding;
if (config?.bridge && process.env.DSH_BRIDGE_DISABLED !== '1') {
  try { closeBinding = await serveSubmissionBinding(submissionSocket(), config.stateDir, server.dshSubmissionBinding); }
  catch (error) { diagnostic({ phase:'board-carrier', code:error.code }); }
}
const reader = server.attach({ input: process.stdin, output: process.stdout, createInterface: readline.createInterface });
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  reader.close();
  // Waits (bounded) for every active peer process to exit and records the outcome.
  await Promise.all([server.close(), closeBinding?.()]);
  process.exit(0);
};
process.stdin.on('end', shutdown);
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

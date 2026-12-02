import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { BoardStore } from './store.mjs';

// Both stdio MCPs are children of the same harness. The pipe carries a capability,
// never a model-supplied tree or worker ID. OS user and principal checks also apply.
export function submissionSocket(parentPid = process.ppid, env = process.env) {
  const session = [env.CODEX_THREAD_ID, env.CLAUDE_CODE_SESSION_ID, env.ANTIGRAVITY_CONVERSATION_ID].filter(Boolean);
  const scope = createHash('sha256').update(JSON.stringify([parentPid, session, process.getuid?.()])).digest('hex').slice(0,32);
  const name = 'agent-bridge-submit-' + scope;
  return process.platform === 'win32' ? '\\\\.\\pipe\\' + name : path.join(os.tmpdir(), name + '.sock');
}

export async function serveSubmissionBinding(address, stateDir, resolveBinding) {
  let issuance;
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    issuance ??= (async () => {
      const binding = await resolveBinding();
      const ticket = randomUUID();
      const directory = path.join(stateDir, 'board-carriers');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const file = path.join(directory, ticket);
      await writeFile(file, JSON.stringify(binding), { flag:'wx', mode:0o600 });
      return { ticket, file };
    })().catch(error => { issuance = null; throw error; });
    issuance.then(({ ticket }) => socket.end(ticket), () => socket.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, resolve);
  });
  if (process.platform !== 'win32') await chmod(address,0o600);
  return async () => {
    await new Promise(resolve => server.close(resolve));
    const binding = await issuance;
    if (binding) await unlink(binding.file);
  };
}

export async function carrierSubmissionTicket(address) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(address);
    let ticket = '';
    socket.setTimeout(30000, () => socket.destroy(submissionTicketUnavailable()));
    socket.on('data', chunk => {
      if (ticket.length + chunk.length > 36) socket.destroy(new Error('Invalid Board ticket'));
      else ticket += chunk.toString('ascii');
    });
    socket.on('error', reject);
    socket.on('end', () => /^[a-f\d-]{36}$/i.test(ticket) ? resolve(ticket) : reject(submissionTicketUnavailable()));
  });
}

export function submissionTicketUnavailable() {
  return Object.assign(new Error('Board owner did not issue a submission ticket. Retry after the sibling peer is ready.'), {
    code: 'BOARD_TICKET_UNAVAILABLE', retryable: true,
  });
}

export async function readSubmissionBinding(stateDir, ticket, principal) {
  if (typeof ticket === 'string' && /^[a-f\d-]{36}$/i.test(ticket)) {
    const file = path.join(stateDir, 'board-carriers', ticket);
    try {
      const binding = JSON.parse(await readFile(file, 'utf8'));
      if (binding.principal === principal && binding.ownerHost === os.hostname() && Number.isInteger(binding.ownerPid)) {
        process.kill(binding.ownerPid,0);
        if (binding.parentWorkerId === null) return binding;
        const board = new BoardStore({ stateDir, readOnly:true });
        try {
          if (board.db.prepare(`SELECT 1 FROM workers WHERE principal=? AND tree_id=? AND worker_id=? AND attempt_id=?
            AND state IN ('running','parking') AND json_extract(facts,'$.mode')='delegate'
            AND json_extract(facts,'$.bridgeState')='enabled'`).get(principal,binding.treeId,binding.parentWorkerId,binding.parentAttemptId)) return binding;
        } finally { board.close(); }
      }
    } catch (error) {
      if (['ENOENT','ESRCH'].includes(error.code)) throw submissionTicketUnavailable();
      throw error;
    }
  }
  throw Object.assign(new Error('DSH submission has no verified Board owner'), { code:'BOARD_SCOPE_DENIED' });
}

#!/usr/bin/env node
// One hook invocation, no daemon. Neither prompts nor replies go in argv.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { codexHook } from '../src/discussion/codex.mjs';
import { dispatch } from '../src/discussion/room.mjs';

const local = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
// Packaged Windows apps may redirect the same LOCALAPPDATA path to different
// private stores. Keep the ledger under the shared OS profile, never a project.
const base = (process.platform !== 'win32' && process.env.XDG_STATE_HOME) ||
  join(homedir(), '.local', 'state');
const file = join(base, 'agent-bridge', 'discussion', 'rooms.sqlite');

function codexBinary() {
  const override = process.env.AGENT_BRIDGE_CODEX_BIN;
  if (override && isAbsolute(override)) return override;
  if (process.platform !== 'win32') return 'codex';
  // The Claude desktop process often has no Codex binary on its PATH.
  // Avoid searching the current project directory on Windows.
  const root = join(local, 'OpenAI', 'Codex', 'bin');
  const candidates = readdirSync(root, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && /^[0-9a-f]+$/i.test(entry.name))
    .map(entry => join(root, entry.name, 'codex.exe')).filter(path => existsSync(path));
  if (!candidates.length) throw new Error('Codex Desktop CLI not found');
  return candidates.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

function wake(session, id) {
  // This is only a pointer. Never queue untrusted content as the user's prompt
  // or start another writer on the user's open session.
  execFileSync(codexBinary(), ['queue', '--thread', session, '--message', 'BRG_NOTICE_' + id],
    { timeout: 5500, windowsHide: true, stdio: 'ignore' });
}

const side = process.argv[2];
if (!['codex', 'claude'].includes(side)) throw new Error('Expected codex or claude');
const flag = process.argv[3];
if (process.argv.length > 4 || (flag !== undefined && !(side === 'codex' && flag === '--pull'))) {
  throw new Error('Expected codex [--pull] or claude');
}
let body = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  body += chunk;
  if (body.length > 4_000_000) throw new Error('Hook event too large');
}
const input = JSON.parse(body.replace(/^\uFEFF/, ''));
const handle = request => dispatch(file, side, request, { wake });
// A Codex controller can run the whole discussion inside one physical turn.
// Its old stdin wrapper sends just these four fields, while native app hooks
// include common fields such as cwd. Never infer pull from thread id alone.
const inline = side === 'codex' && input?.hook_event_name === 'UserPromptSubmit'
  && !!input.session_id && process.env.CODEX_THREAD_ID === input.session_id
  && Object.keys(input).every(k => ['session_id', 'turn_id', 'hook_event_name', 'prompt'].includes(k));
const reply = side === 'codex'
  ? codexHook(input, handle, { pull: flag === '--pull' || inline })
  : handle(input);
process.stdout.write(JSON.stringify(reply) + '\n');

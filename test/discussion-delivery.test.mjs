import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { testDir } from './helpers/test-root.mjs';

const cli = fileURLToPath(new URL('../bin/discuss.mjs', import.meta.url));

// Use the two real CLI entry points with a private profile. Record EVERY queue
// write: checking whether the SQLite inbox is empty cannot detect late prompts.
function clients(t) {
  const dir = testDir(t, 'brg-delivery');
  const a = randomUUID(), b = randomUUID();
  const log = join(dir, 'wakes.jsonl');
  writeFileSync(join(dir, 'queue'),
    "require('node:fs').appendFileSync('wakes.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n')");
  const wakes = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split(/\r?\n/).map(s => JSON.parse(s)) : [];
  function run(side, input, flags = [], thread = a) {
    const r = spawnSync(process.execPath, [cli, side, ...flags], {
      input: JSON.stringify(input), cwd: dir, encoding: 'utf8', timeout: 15000, windowsHide: true,
      env: { ...process.env, USERPROFILE: dir, HOME: dir, LOCALAPPDATA: join(dir, side),
        XDG_STATE_HOME: dir, CODEX_THREAD_ID: thread, AGENT_BRIDGE_CODEX_BIN: process.execPath },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  const prompt = (text, turn = randomUUID(), mode = 'app') => run('codex', {
    hook_event_name: 'UserPromptSubmit', session_id: a, turn_id: turn, prompt: text,
    ...(mode === 'app' || mode === 'pull' ? { cwd: dir, transcript_path: null } : {}),
  }, mode === 'pull' ? ['--pull'] : [], mode === 'foreign' ? randomUUID() : a);
  const stop = (turn, text) => run('codex', { session_id: a, turn_id: turn, hook_event_name: 'Stop', last_assistant_message: text });
  const claude = (event, text = '', turn = randomUUID(), id) => run('claude', { event, text, session: b, turn, id });
  const code = prompt('BRG 配对').reason.match(/\d{8}/)[0];
  assert.equal(claude('prompt', 'BRG 加入 ' + code).paired, true);
  return { a, prompt, stop, claude, wakes };
}

for (const mode of ['inline', 'pull']) {
  test('three turns each inside one Codex turn leave no queued prompts, including the summary: ' + mode, t => {
    const { a, prompt, stop, claude, wakes } = clients(t);
    let out = prompt('BRG 讨论 各三次 原题', 'a1', mode);
    for (let i = 1; i <= 3; i++) {
      assert.match(out.hookSpecificOutput.additionalContext, new RegExp('第 ' + i + ' 次发言'));
      stop('a' + i, 'A' + i);
      const id = claude('poll').notice;
      assert.ok(id);
      assert.match(claude('accept', '', 'b' + i, id).context, new RegExp('A' + i));
      claude('finish', 'B' + i, 'b' + i);
      out = prompt('BRG 收取', 'a' + (i + 1), mode);
      assert.match(out.hookSpecificOutput.additionalContext, new RegExp('B' + i));
    }
    assert.match(out.hookSpecificOutput.additionalContext, /3\/3.*3\/3[\s\S]*唯一一次总结/);
    assert.deepEqual(wakes(), []);
    assert.equal(prompt('BRG 收取', 'again', mode).hookSpecificOutput, undefined);
    assert.match(prompt('BRG 状态').reason, /已结束/);
    // A new discussion in the same paired windows returns to normal delivery.
    claude('prompt', 'BRG 讨论 各1次 新题', 'new');
    claude('finish', 'new answer', 'new');
    assert.equal(wakes().length, 1);
    assert.deepEqual(wakes()[0].slice(0, 3), ['--thread', a, '--message']);
    assert.match(prompt(wakes()[0][3]).hookSpecificOutput.additionalContext, /new answer/);
  });
}

test('native hooks and other processes keep automatic delivery, stale markers cannot take a newer message', t => {
  const { prompt, stop, claude, wakes } = clients(t);
  for (const mode of ['app', 'foreign']) {
    prompt('BRG 讨论 各1次 新题', mode, mode);
    stop(mode, 'local');
    claude('prompt', 'BRG 收取', mode);
    claude('finish', 'answer-' + mode, mode);
  }
  const [old, fresh] = wakes();
  assert.equal(wakes().length, 2);
  for (const id of [old[3], 'BRG_NOTICE_' + randomUUID()]) {
    const out = prompt(id);
    assert.equal(out.decision, 'block');
    assert.equal(out.hookSpecificOutput, undefined);
    assert.equal(out.systemMessage, undefined);
  }
  assert.match(prompt(fresh[3]).hookSpecificOutput.additionalContext, /answer-foreign/);
  assert.equal(prompt(fresh[3]).decision, 'block');
  assert.equal(wakes().length, 2);
});

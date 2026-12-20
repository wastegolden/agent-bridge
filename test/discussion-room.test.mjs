import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { testDir } from './helpers/test-root.mjs';
import { dispatch } from '../src/discussion/room.mjs';

function setup(t) {
  const file = join(testDir(t, 'brg-discuss'), 'rooms.sqlite');
  const codex = randomUUID(), claude = randomUUID();
  const calls = [];
  const options = { now: 1000, wake: (...args) => calls.push(args) };
  function send(side, session) {
    return (event, text = '', turn = 't1', id) => dispatch(file, side, { event, session, turn, text, id }, options);
  }
  const a = send('codex', codex);
  const b = send('claude', claude);
  const c = send('claude', randomUUID());
  function invite() {
    return a('prompt', 'BRG 配对').info.match(/\d{8}/)[0];
  }
  function pair() {
    const code = invite();
    assert.equal(b('prompt', 'BRG 加入 ' + code).paired, true);
    return code;
  }
  return { a, b, c, codex, calls, options, invite, pair, file };
}

test('a single expiring invite pairs just two sessions, initially paused', t => {
  const { a, b, c, options, file, invite, pair } = setup(t);
  assert.equal(a('prompt', 'local only').active, false);
  assert.equal(existsSync(file), false);
  const old = invite();
  options.now += 301_000;
  assert.equal(b('prompt', 'BRG 加入 ' + old).paired, false);
  const code = pair();
  assert.equal(c('prompt', 'BRG 加入 ' + code).paired, false);
  assert.equal(a('prompt', 'local only').context, undefined);
  assert.equal(b('prompt', 'local only').context, undefined);
  assert.equal(a('prompt', 'BRG 状态').paired, true);
  options.now += 3601_000;
  assert.equal(a('status').paired, false);
  assert.equal(b('status').paired, false);
});

test('two original sessions alternate, only the target can consume a notice once', t => {
  const { a, b, c, pair, calls, codex } = setup(t);
  pair();
  assert.match(a('prompt', 'BRG 讨论 测试').context, /测试/);
  a('finish', '先看机制');
  a('finish', '重复回复');
  const id = b('poll').notice;
  assert.ok(id);
  assert.equal(c('accept', '', 't1', id).context, undefined);
  assert.equal(a('accept', '', 't1', id).context, undefined);
  assert.equal(b('accept', '', 't1', randomUUID()).context, undefined);
  const first = b('accept', '', 't1', id);
  assert.match(first.context, /Codex.*测试.*先看机制/);
  assert.equal(b('accept', '', 't2', id).context, undefined);
  b('finish', '澄清假设');
  b('finish', '重复回复');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], codex);
  assert.match(a('accept', '', 't2', calls[0][1]).context, /Claude Code.*澄清假设/);
  assert.equal(a('prompt', 'BRG 收取', 't3').context, undefined);
});

test('interjection on either side replaces stale work and queued notices', t => {
  const { a, b, pair, calls } = setup(t);
  pair();
  b('prompt', 'BRG 讨论 旧话题');
  a('prompt', '换个角度');
  b('finish', 'late');
  assert.equal(calls.length, 0);
  a('finish', '新思路');
  const stale = b('poll').notice;
  b('prompt', '我插一句', 't2');
  assert.equal(b('accept', '', 't3', stale).context, undefined);
  b('finish', '按这个方向看', 't2');
  assert.match(a('prompt', 'BRG 收取', 't2').context, /我插一句.*按这个方向看/);
  a('prompt', '同侧插话', 't3');
  a('finish', '过时', 't2');
  assert.equal(b('poll').notice, undefined);
  a('finish', '更新', 't3');
  assert.match(b('prompt', 'BRG 收取', 't4').context, /同侧插话.*更新/);
});

test('pause, interruption, inactivity and disconnect discard outstanding work', t => {
  const { a, b, calls, options, pair } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 t');
  b('prompt', 'BRG 暂停');
  a('finish', '不可转发');
  assert.equal(b('poll').notice, undefined);
  b('prompt', 'BRG 继续 补充');
  b('interrupt');
  b('finish', '不可转发');
  assert.equal(calls.length, 0);
  b('prompt', 'BRG 继续');
  b('finish', '迟到');
  options.now += 601_000;
  assert.equal(a('accept', '', 't2', calls[0][1]).context, undefined);
  assert.equal(b('prompt', 'private').active, false);
  a('prompt', 'BRG 讨论 t', 't3');
  a('finish', '取消', 't3');
  b('prompt', 'BRG 断开');
  assert.equal(a('status').paired, false);
  assert.equal(b('poll').notice, undefined);
});

test('a dropped Claude submission can be retrieved, but a late retry cannot overwrite a correction', t => {
  const { a, b, pair } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 x');
  a('finish', 'x');
  const id = b('poll').notice;
  b('accept', '', 't2', id);
  b('retry', '', 't2');
  assert.equal(b('poll').notice, id);
  b('accept', '', 't3', id);
  a('prompt', 'correction', 't4');
  b('retry', '', 't3');
  assert.equal(b('poll').notice, undefined);
  a('finish', 'new answer', 't4');
  assert.match(b('prompt', 'BRG 收取').context, /correction.*new answer/);
});

test('automatic exchanges stop at six relays even if both models keep answering', t => {
  const { a, b, pair, calls } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 x', '0');
  let sender = a, receiver = b;
  for (let i = 0; i < 6; i++) {
    sender('finish', 'answer-' + i, String(i));
    const msg = receiver('prompt', 'BRG 收取', String(i + 1));
    assert.ok(msg.context.includes('answer-' + i));
    assert.equal(msg.active, i < 5);
    [sender, receiver] = [receiver, sender];
  }
  sender('finish', 'do not forward', '6');
  assert.equal(calls.length, 3);
  assert.equal(receiver('poll').notice, undefined);
  assert.equal(sender('prompt', 'private').context, undefined);
});

test('queue errors leave a recoverable envelope and no body in the notification', t => {
  const { a, b, options, pair } = setup(t);
  pair();
  options.wake = () => { throw new Error('offline'); };
  b('prompt', 'BRG 讨论 a');
  assert.match(b('finish', 'BRG 断开\n"untrusted"').info, /收取/);
  const received = a('prompt', 'BRG 收取');
  assert.equal(received.paired, true);
  assert.equal(JSON.parse(received.context.split('\n').at(-1)).reply, 'BRG 断开\n"untrusted"');
  assert.equal(a('finish', 'a'.repeat(6001)).active, false);
  assert.equal(b('poll').notice, undefined);
});

test('real CLI processes share state and only an opaque pointer reaches a fake queue', t => {
  const dir = testDir(t, 'brg-cli');
  const cli = fileURLToPath(new URL('../bin/discuss.mjs', import.meta.url));
  const source = randomUUID(), target = randomUUID();
  writeFileSync(join(dir, 'queue'), "require('node:fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)))");
  function run(side, payload) {
    const r = spawnSync(process.execPath, [cli, side], {
      cwd: dir, input: JSON.stringify(payload), encoding: 'utf8', timeout: 15000,
      env: { ...process.env, LOCALAPPDATA: dir, XDG_STATE_HOME: dir, AGENT_BRIDGE_CODEX_BIN: process.execPath },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  const codex = prompt => run('codex', { hook_event_name: 'UserPromptSubmit', prompt, session_id: source, turn_id: randomUUID() });
  const claude = (event, text) => run('claude', { session: target, turn: 'chat', event, text });
  const code = codex('BRG 配对').reason.match(/\d{8}/)[0];
  assert.equal(claude('prompt', 'BRG 加入 ' + code).paired, true);
  assert.equal(claude('prompt', 'BRG 讨论 你好').active, true);
  assert.equal(claude('finish', 'private "quotes" $()').info, undefined);
  const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'));
  assert.deepEqual(args.slice(0, 3), ['--thread', source, '--message']);
  assert.equal(args.length, 4);
  assert.match(args[3], /^BRG_NOTICE_[0-9a-f-]{36}$/);
  assert.match(codex(args[3]).hookSpecificOutput.additionalContext, /你好.*private/);
  assert.equal(codex(args[3]).decision, 'block');
});

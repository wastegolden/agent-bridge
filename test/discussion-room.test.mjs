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

for (const [starter, settings, each, summary] of [
  ['codex', '', 4, 'codex'],
  ['claude', '', 4, 'claude'],
  ['claude', '各2次', 2, 'claude'],
  ['codex', '对方总结', 4, 'claude'],
  ['codex', '各2次 由Claude总结', 2, 'claude'],
  ['claude', '各一次 Codex总结', 1, 'codex'],
  ['codex', '各两次 Fable总结', 2, 'claude'],
]) {
  test(starter + ' starts ' + (settings || 'with defaults') + ' and only ' + summary + ' summarizes', t => {
    const { a, b, pair, calls, codex } = setup(t);
    pair();
    const sides = { codex: a, claude: b };
    let speaker = sides[starter];
    const initial = speaker('prompt', 'BRG 讨论 ' + settings + ' 验证假设', '0');
    assert.match(initial.context, /验证假设/);
    const used = new Map([[a, 0], [b, 0]]);
    for (let i = 0; i < 2 * each; i++) {
      used.set(speaker, used.get(speaker) + 1);
      const last = i === 2 * each - 1;
      const other = speaker === a ? b : a;
      const next = last ? sides[summary] : other;
      const wakes = calls.length;
      speaker('finish', 'answer-' + i, String(i));
      assert.equal(calls.length, wakes + Number(next === a));
      if (next === a) assert.equal(calls.at(-1)[0], codex);
      const notice = next === a ? calls.at(-1)[1] : b('poll').notice;
      assert.ok(notice);
      const msg = next('accept', '', String(i + 1), notice);
      assert.equal(msg.active, !last);
      if (!last) assert.ok(msg.context.includes('answer-' + i));
      else {
        assert.match(msg.context, /总结/);
        assert.equal(next('accept', '', 'replay', notice).context, undefined);
      }
      speaker = next;
    }
    assert.deepEqual([...used.values()], [each, each]);
    const wakes = calls.length;
    speaker('finish', 'summary must not start another turn', String(2 * each));
    assert.equal(calls.length, wakes);
    for (const side of [a, b]) {
      assert.equal(side('prompt', 'BRG 收取').context, undefined);
      assert.equal(side('prompt', 'private').context, undefined);
    }
  });
}

test('a correction and a pause preserve counts and the original summarizer, a fresh discussion resets both', t => {
  const { a, b, pair } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 各一次 原话题', 'a1');
  a('finish', '观点一', 'a1');
  b('prompt', 'BRG 收取', 'b1');
  b('prompt', '先看数据', 'b2');
  b('finish', '过时答复', 'b1');
  const status = a('prompt', 'BRG 状态', 'status').info;
  assert.match(status, /Codex\s*1\s*\/\s*1/i);
  assert.match(status, /Claude(?: Code)?\s*0\s*\/\s*1/i);
  assert.match(status, /总结/);
  a('prompt', 'BRG 暂停', 'pause');
  b('finish', '暂停后的迟到答复', 'b2');
  assert.equal(b('prompt', 'BRG 继续 补充', 'b3').active, true);
  b('finish', '观点二', 'b3');
  const final = a('prompt', 'BRG 收取', 'a2');
  assert.equal(final.active, false);
  assert.match(final.context, /总结/);
  b('prompt', 'BRG 讨论 新话题', 'b4');
  const fresh = b('prompt', 'BRG 状态').info;
  assert.match(fresh, /Codex\s*0\s*\/\s*4/i);
  assert.match(fresh, /Claude(?: Code)?\s*0\s*\/\s*4/i);
  assert.match(fresh, /Claude(?: Code)?\s*总结|总结.{0,5}Claude/i);
});

test('a dropped Claude self-summary can be retried once without another debate turn', t => {
  const { a, b, pair, calls } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 各一次 由Claude总结 问题');
  a('finish', '甲');
  b('prompt', 'BRG 收取', 'debate');
  b('finish', '乙', 'debate');
  const id = b('poll').notice;
  assert.ok(id);
  assert.equal(b('accept', '', 'first', id).active, false);
  b('retry', '', 'first');
  assert.equal(b('poll').notice, id);
  const retried = b('accept', '', 'second', id);
  assert.equal(retried.active, false);
  assert.match(retried.context, /总结/);
  b('delivered', '', 'second');
  b('retry', '', 'second');
  assert.equal(b('poll').notice, undefined);
  assert.equal(calls.length, 0);
});

test('an interjection after the last turn is routed without granting either side extra turns', t => {
  const { a, b, pair, calls } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 话题，双方各发言一次，最后由你做总结。');
  a('finish', '甲');
  const old = b('poll').notice;
  const edit = a('prompt', '补充条件', 'edit');
  assert.equal(edit.routed, true);
  assert.equal(edit.context, undefined);
  a('finish', '额外发言', 'edit');
  assert.equal(b('accept', '', 'stale', old).context, undefined);
  const next = b('prompt', 'BRG 收取', 'b');
  assert.match(next.context, /甲.*补充条件/);
  b('finish', '乙', 'b');
  const firstSummary = calls.at(-1)[1];
  assert.equal(b('prompt', '总结时考虑成本', 'edit2').routed, true);
  assert.equal(a('accept', '', 'stale', firstSummary).context, undefined);
  const last = a('accept', '', 'summary', calls.at(-1)[1]);
  assert.equal(last.active, false);
  assert.match(last.context, /乙.*总结时考虑成本/);
  assert.match(b('prompt', 'BRG 状态').info, /Codex 1\/1.*Claude Code 1\/1.*Codex 总结/);
});

test('only a new discussion sets options, and duplicate or missing options do not create turns', t => {
  const { a, b, pair } = setup(t);
  pair();
  for (const arg of ['各1次 各2次 问题', 'Claude总结 Codex总结 话题', '各2次 由Fable总结', '各-1次 问题']) {
    assert.equal(a('prompt', 'BRG 讨论 ' + arg).context, undefined);
  }
  assert.match(a('prompt', 'BRG 讨论 各十二次 话题').info, /0\/12/);
  b('prompt', '各5次，Fable总结');
  assert.match(a('prompt', 'BRG 状态').info, /0\/12.*Codex 总结/);
});

test('zero turns is an invalid setting and never silently starts the default discussion', t => {
  const { a, b, pair } = setup(t);
  pair();
  const result = a('prompt', 'BRG 讨论 各0次 话题');
  assert.ok(result.info);
  assert.equal(result.context, undefined);
  assert.equal(result.active, false);
  a('finish', '不可转发');
  assert.equal(b('poll').notice, undefined);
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
  function run(side, payload, profile = dir) {
    // Windows desktop packages can see different AppData stores for the same user.
    const appData = join(dir, 'LocalCache', side);
    const r = spawnSync(process.execPath, [cli, side], {
      cwd: dir, input: JSON.stringify(payload), encoding: 'utf8', timeout: 15000,
      env: { ...process.env, USERPROFILE: profile, HOME: profile, LOCALAPPDATA: appData,
        XDG_STATE_HOME: process.platform === 'win32' ? appData : join(profile, 'xdg'),
        AGENT_BRIDGE_CODEX_BIN: process.execPath },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  }
  const codex = prompt => run('codex', { hook_event_name: 'UserPromptSubmit', prompt, session_id: source, turn_id: randomUUID() });
  const claude = (event, text) => run('claude', { session: target, turn: 'chat', event, text });
  const code = codex('BRG 配对').reason.match(/\d{8}/)[0];
  const other = run('claude', { session: target, turn: 'other', event: 'prompt', text: 'BRG 加入 ' + code },
    join(dir, 'other-user'));
  assert.equal(other.paired, false);
  assert.equal(claude('prompt', 'BRG 加入 ' + code).paired, true);
  const state = process.platform === 'win32' ? join(dir, '.local', 'state') : join(dir, 'xdg');
  assert.ok(existsSync(join(state, 'agent-bridge', 'discussion', 'rooms.sqlite')));
  assert.equal(claude('prompt', 'BRG 讨论 你好').active, true);
  assert.equal(claude('finish', 'private "quotes" $()').info, undefined);
  const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8'));
  assert.deepEqual(args.slice(0, 3), ['--thread', source, '--message']);
  assert.equal(args.length, 4);
  assert.match(args[3], /^BRG_NOTICE_[0-9a-f-]{36}$/);
  assert.match(codex(args[3]).hookSpecificOutput.additionalContext, /你好.*private/);
  assert.equal(codex(args[3]).decision, 'block');
});

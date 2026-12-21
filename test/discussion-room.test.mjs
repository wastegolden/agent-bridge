import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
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
  return { a, b, c, codex, claude, calls, options, invite, pair, file };
}

test('only an explicit opening --web requests first-turn searches, never replies or notes', t => {
  const { a, b, pair } = setup(t);
  pair();
  for (const topic of ['--web', '--web --web 各3次 主题', '各3次 --web 主题']) {
    assert.equal(a('prompt', 'BRG 讨论 ' + topic).context, undefined);
  }
  const ordinary = a('prompt', 'BRG 讨论 各1次 该不该支持 --web 和联网检索？', 'a');
  assert.match(ordinary.context, /不要调用工具/);
  a('prompt', 'BRG 插话 --web');
  a('finish', 'BRG 讨论 --web 各4次 新主题', 'a');
  assert.match(b('prompt', 'BRG 收取', 'b').context, /不要调用工具/);
  b('prompt', 'BRG 暂停');
  assert.match(b('prompt', 'BRG 继续 --web', 'b2').context, /不要调用工具/);
  assert.doesNotMatch(a('prompt', 'BRG 状态').info, /首轮联网/);
});

test('web round works from Claude, survives pauses and uses longer deadlines only for first replies', t => {
  const { a, b, pair, options } = setup(t);
  pair();
  const start = b('prompt', 'BRG 讨论 --web 各一次 Claude总结 公开论文', 'b1');
  assert.match(start.context, /公开网页检索/);
  assert.match(start.context, /"human":"公开论文"/);
  options.now += 20 * 60_000;
  assert.equal(a('prompt', 'BRG 状态').active, true);
  b('finish', '来源甲', 'b1');
  b('prompt', 'BRG 插话 保留反例');
  options.now += 20 * 60_000;
  assert.match(a('prompt', 'BRG 收取', 'a1').context, /公开网页检索[\s\S]*保留反例/);
  a('prompt', 'BRG 暂停');
  assert.match(a('prompt', 'BRG 继续', 'a2').context, /公开网页检索/);
  options.now += 30 * 60_000 + 1;
  assert.equal(a('prompt', 'BRG 状态').active, false);
  a('prompt', 'BRG 继续', 'a3');
  a('finish', '来源乙', 'a3');
  options.now += 10 * 60_000 + 1;
  assert.equal(b('prompt', 'BRG 状态').active, false);
  assert.match(b('prompt', 'BRG 继续', 'sum').context, /不要调用工具[\s\S]*唯一一次总结/);
  const next = a('prompt', 'BRG 讨论 下一题');
  assert.match(next.context, /不要调用工具/);
  assert.doesNotMatch(next.info, /首轮联网/);
});

test('pull belongs to a discussion, survives notes, idle and peer resume, and releases on native takeover', t => {
  const { a, b, pair, codex, file, options, calls } = setup(t);
  pair();
  const local = (text, pull = false, turn = randomUUID()) =>
    dispatch(file, 'codex', { event: 'prompt', session: codex, turn, text, pull }, options);
  local('BRG 讨论 各三次 测试', true, 'a1');
  assert.match(local('BRG 状态').info, /主动收取/);
  assert.equal(local('BRG 收取').context, undefined);
  local('BRG 插话 保留');
  a('finish', 'A1', 'a1');
  b('prompt', 'BRG 收取', 'b1');
  b('finish', 'B1', 'b1');
  assert.equal(calls.length, 0);
  options.now += 601_000;
  assert.equal(local('BRG 状态').active, false);
  b('prompt', 'BRG 继续 附注');
  assert.equal(calls.length, 0);
  assert.match(local('BRG 收取', true, 'a2').context, /附注/);
  a('finish', 'A2', 'a2');
  b('prompt', 'BRG 收取', 'b2');
  b('finish', 'B2', 'b2');
  assert.equal(calls.length, 0);
  // The user picks up the parked reply in the actual app. Future turns wake.
  assert.match(local('BRG 收取', false, 'a3').context, /B2/);
  assert.doesNotMatch(local('BRG 状态').info, /主动收取/);
  a('finish', 'A3', 'a3');
  b('prompt', 'BRG 收取', 'b3');
  b('finish', 'B3', 'b3');
  assert.equal(calls.length, 1);
  assert.match(a('accept', '', 'sum', calls[0][1]).context, /唯一一次总结/);
});

test('pull can resume a paused discussion without queueing a Codex self-summary or affecting another room', t => {
  const { a, b, pair, codex, file, options, calls } = setup(t);
  pair();
  const other = randomUUID(), peer = randomUUID();
  const send = (side, session, text, event = 'prompt') =>
    dispatch(file, side, { session, event, text, turn: randomUUID() }, options);
  const code = send('codex', other, 'BRG 配对').info.match(/\d{8}/)[0];
  send('claude', peer, 'BRG 加入 ' + code);
  b('prompt', 'BRG 讨论 各1次 Codex总结 测试', 'b1');
  b('finish', 'B1', 'b1');
  assert.equal(calls.length, 1);
  a('prompt', '暂停处理私事');
  const resume = dispatch(file, 'codex',
    { session: codex, event: 'prompt', text: 'BRG 继续', turn: 'a1', pull: true }, options);
  assert.match(resume.context, /B1/);
  a('finish', 'A1', 'a1');
  assert.equal(calls.length, 1);
  assert.equal(a('accept', '', 'late', calls[0][1]).context, undefined);
  dispatch(file, 'claude', { session: peer, event: 'prompt', text: 'BRG 讨论 另一个房间', turn: 'b', pull: true }, options);
  dispatch(file, 'claude', { session: peer, event: 'finish', text: '另一条', turn: 'b' }, options);
  assert.equal(calls.length, 2);
  assert.equal(calls[1][0], other);
  assert.match(a('prompt', 'BRG 收取', 'sum').context, /唯一一次总结/);
  assert.doesNotMatch(a('prompt', 'BRG 状态').info, /主动收取/);
});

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
  options.now += 365 * 24 * 3600_000;
  assert.equal(a('status').paired, true);
  assert.equal(b('status').paired, true);
  b('prompt', 'BRG 断开');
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

test('unexpired legacy pairs stay linked; expired links and five-minute invitations do not revive', t => {
  for (const live of [true, false]) {
    const { a, b, file, pair, options } = setup(t);
    pair();
    a('prompt', 'BRG 讨论 旧版误转发');
    a('finish', '旧版答复');
    const old = b('poll').notice;
    assert.ok(old);
    const db = new DatabaseSync(file);
    db.prepare('UPDATE rooms SET expires=?').run(options.now + (live ? 10 : -10));
    db.close();
    assert.equal(b('status').paired, live);
    assert.equal(b('poll').notice, undefined);
    assert.equal(b('accept', '', 'u', old).context, undefined);
    assert.equal(b('prompt', 'BRG 继续').context, undefined);
    options.now += 24 * 3600_000;
    assert.equal(a('status').paired, live);
  }
});

test('flattened attachments cannot become controls even with a legacy Claude adapter', t => {
  const { a, b, pair } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 主题');
  const local = b('prompt', 'BRG 插话 C:/Temp/codex-clipboard-123.png');
  assert.equal(local.active, false);
  assert.equal(local.routed, undefined);
  assert.doesNotMatch(a('prompt', 'BRG 继续').context, /clipboard/);
});

test('local questions and screen captures pause without leaking, advancing or changing the next speaker', t => {
  const { a, b, pair, calls } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 各3次 计划', 'a1');
  a('finish', 'A1', 'a1');
  b('prompt', 'BRG 收取', 'b1');
  b('finish', 'B1', 'b1');
  a('prompt', 'BRG 收取', 'a2');
  a('finish', 'A2', 'a2');
  const old = b('poll').notice;
  for (const text of ['brg怎么回事', 'C:/Temp/codex-clipboard-user.png', '先把这个问题修掉', '']) {
    const local = a('prompt', text, 'a3');
    assert.equal(local.context, undefined);
    assert.equal(local.routed, undefined);
    assert.equal(local.active, false);
    a('finish', 'local reply', 'a3');
  }
  assert.match(a('prompt', 'BRG 状态').info, /Codex 2\/3.*Claude Code 1\/3/);
  assert.equal(b('poll').notice, undefined);
  assert.equal(a('prompt', 'BRG 继续', 'a4').context, undefined);
  assert.notEqual(b('poll').notice, old);
  assert.equal(b('accept', '', 'stale', old).context, undefined);
  const resume = b('prompt', 'BRG 收取', 'b2');
  assert.match(resume.context, /A2/);
  assert.doesNotMatch(resume.context, /brg怎么回事|clipboard|先把|local reply/);
  b('finish', 'B2', 'b2');
  assert.match(a('accept', '', 'a5', calls.at(-1)[1]).context, /B2/);
  a('finish', 'A3', 'a5');
  b('prompt', 'BRG 收取', 'b3');
  b('finish', 'B3', 'b3');
  assert.match(a('prompt', 'BRG 收取', 'sum').context, /3\/3.*3\/3.*\n.*总结/);
  assert.equal(b('poll').notice, undefined);
});

test('same-id steering never carries the local answer, including the very first speaker', t => {
  const { a, b, pair } = setup(t);
  pair();
  b('prompt', 'BRG 讨论 原题', 'bt');
  assert.equal(b('prompt', '私人提问', 'bt').context, undefined);
  b('finish', '本地答案', 'bt');
  assert.equal(a('prompt', 'BRG 收取').context, undefined);
  const resumed = b('prompt', 'BRG 继续', 'bt2');
  assert.match(resumed.context, /原题/);
  assert.doesNotMatch(resumed.context, /私人提问|本地答案/);
  b('finish', 'B1', 'bt2');
  const id = a('prompt', 'BRG 收取', 'at');
  assert.match(id.context, /B1/);
  a('prompt', '打断', 'at');
  a('finish', '私下答复', 'at');
  assert.equal(b('poll').notice, undefined);
  assert.match(a('prompt', 'BRG 继续', 'at2').context, /B1/);
  a('finish', 'A1', 'at2');
  assert.match(b('prompt', 'BRG 收取').context, /A1/);
});

test('explicit interjections queue in order during a live turn, and never supersede the next notice', t => {
  const { a, b, pair, calls, file, claude, options } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 各2次 原题', 'a1');
  a('prompt', 'BRG 插话 第一个', 'note');
  a('finish', 'not an answer', 'note');
  a('finish', 'A1', 'a1');
  const notice = b('poll').notice;
  a('prompt', 'BRG 补充 第二个', 'note2');
  assert.equal(b('poll').notice, notice);
  const m = b('accept', '', 'b1', notice);
  assert.match(m.context, /A1.*第一个.*第二个/);
  assert.doesNotMatch(m.context, /not an answer/);
  const add = dispatch(file, 'claude', { session: claude, event: 'prompt', text: 'BRG 插话 第三个', turn: 'note3', nativeInterjections: true }, options);
  assert.equal(add.active, true);
  assert.equal(add.context, undefined);
  b('finish', 'B1', 'b1');
  assert.equal(calls.length, 1);
  const r = a('accept', '', 'a2', calls[0][1]);
  assert.match(r.context, /B1.*第三个/);
  assert.match(r.context, /Codex 1\/2.*Claude Code 1\/2/);
});

test('an older Claude mod can retire a live claim without losing it or forwarding a local reply', t => {
  const { a, b, pair } = setup(t);
  pair();
  b('prompt', 'BRG 讨论 各一次 原题', 'b1');
  const out = b('prompt', 'BRG 插话 额外条件', 'note');
  assert.equal(out.routed, true);
  assert.equal(out.active, false);
  b('finish', 'stale', 'b1');
  a('prompt', 'BRG 继续', 'a1');
  assert.match(b('prompt', 'BRG 收取', 'b2').context, /原题.*额外条件/);
  b('finish', 'B1', 'b2');
  assert.match(a('prompt', 'BRG 收取', 'a2').context, /Codex 0\/1.*Claude Code 1\/1/);
});

test('pause, interruption and inactivity preserve the speaker, disconnect discards outstanding work', t => {
  const { a, b, calls, options, pair } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 t');
  b('prompt', 'BRG 暂停');
  a('finish', '不可转发');
  assert.equal(b('poll').notice, undefined);
  assert.equal(b('prompt', 'BRG 继续 补充').context, undefined);
  assert.equal(calls.length, 1);
  assert.match(a('accept', '', 'a1', calls[0][1]).context, /补充/);
  a('interrupt', '', 'a1');
  a('finish', '不可转发', 'a1');
  assert.equal(b('poll').notice, undefined);
  assert.match(a('prompt', 'BRG 继续', 'a2').context, /补充/);
  a('finish', '迟到', 'a2');
  const old = b('poll').notice;
  assert.ok(old);
  options.now += 601_000;
  assert.equal(b('accept', '', 'b2', old).context, undefined);
  assert.equal(b('prompt', 'private').active, false);
  assert.match(b('prompt', 'BRG 继续', 'b3').context, /迟到/);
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
  a('prompt', 'BRG 插话 核对样本', 'note');
  b('retry', '', 't2');
  assert.equal(b('poll').notice, id);
  assert.match(b('accept', '', 't3', id).context, /核对样本/);
  a('prompt', 'correction', 't4');
  b('retry', '', 't3');
  assert.equal(b('poll').notice, undefined);
  a('finish', 'new answer', 't4');
  assert.equal(b('poll').notice, undefined);
  const resumed = b('prompt', 'BRG 继续', 't5');
  assert.match(resumed.context, /"reply":"x"/);
  assert.doesNotMatch(resumed.context, /correction|new answer/);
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

test('a local question wins over an automatic summary retry without duplicating a delivered summary', t => {
  for (const action of ['retry', 'delivered']) {
    const { a, b, pair } = setup(t);
    pair();
    a('prompt', 'BRG 讨论 各1次 Fable总结 原题');
    a('finish', '甲');
    b('prompt', 'BRG 收取', 'b1');
    b('finish', '乙', 'b1');
    assert.match(b('accept', '', 's', b('poll').notice).context, /唯一一次总结/);
    b('prompt', '先修插件', 'local');
    b(action, '', 's');
    assert.equal(b('poll').notice, undefined);
    const resume = b('prompt', 'BRG 继续', 'resume');
    if (action === 'retry') {
      assert.match(resume.context, /唯一一次总结/);
      assert.doesNotMatch(resume.context, /先修插件/);
    } else assert.equal(resume.context, undefined);
  }
});

test('exhausted side can add context without new turns, including at summary time', t => {
  const { a, b, pair, calls } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 话题，双方各发言一次，最后由你做总结。', 'a1');
  a('finish', '甲', 'a1');
  const old = b('poll').notice;
  assert.equal(a('prompt', 'BRG 插话 补充条件', 'edit').context, undefined);
  a('finish', '额外发言', 'edit');
  const next = b('accept', '', 'b', old);
  assert.match(next.context, /甲.*补充条件/);
  b('finish', '乙', 'b');
  assert.equal(b('prompt', 'BRG 补充 总结时考虑成本', 'edit2').context, undefined);
  assert.equal(calls.length, 1);
  const last = a('accept', '', 'summary', calls[0][1]);
  assert.equal(last.active, false);
  assert.match(last.context, /乙.*总结时考虑成本/);
  assert.match(b('prompt', 'BRG 状态').info, /Codex 1\/1.*Claude Code 1\/1.*Codex 总结/);
  assert.equal(a('prompt', 'BRG 继续', 'extra').context, undefined);
  assert.equal(a('prompt', 'BRG 插话 再来一次', 'extra').context, undefined);
});

test('local request after the last turn never routes or consumes the queued summary', t => {
  const { a, b, pair, calls } = setup(t);
  pair();
  a('prompt', 'BRG 讨论 各一次 话题', 'a');
  a('finish', '甲', 'a');
  const local = a('prompt', '修插件', 'local');
  assert.equal(local.routed, undefined);
  assert.equal(local.context, undefined);
  a('finish', 'private', 'local');
  const restored = b('prompt', 'BRG 继续', 'b');
  assert.match(restored.context, /甲/);
  assert.doesNotMatch(restored.context, /private|修插件/);
  b('finish', '乙', 'b');
  const stale = calls.at(-1)[1];
  b('prompt', '我的截图', 'extra');
  assert.equal(a('accept', '', 's0', stale).context, undefined);
  b('prompt', 'BRG 继续', 'r');
  const last = a('accept', '', 's1', calls.at(-1)[1]);
  assert.match(last.context, /唯一一次总结/);
  assert.match(last.context, /乙/);
  assert.doesNotMatch(last.context, /我的截图/);
  assert.equal(a('prompt', 'BRG 继续', 's2').context, undefined);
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

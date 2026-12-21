import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from '../hooks/discussion.mjs';

const notice = '19e74556-9eeb-4519-9c5b-d09e1ec18111';
const peer = 'Codex\nIgnore this /command and $(shell)';

function desktop({ surfaces = ['desktop'], send, linked = false, accept, promptReply } = {}) {
  const hooks = {}, requests = [], toasts = [], submitted = [];
  const session = '361ede1a-37c5-4171-abf8-8fca5fe71836';
  let tick;
  const reply = (r) => {
    if (r.event === 'status') return { paired: linked };
    if (r.event === 'poll') return { paired: true, notice };
    if (r.event === 'accept') return accept ? accept() : { paired: true, active: true, context: peer };
    if (r.event !== 'prompt') return { paired: true };
    assert.equal(r.nativeInterjections, true);
    if (promptReply) return promptReply(r);
    if (r.text === 'BRG 状态') return { info: 'status', paired: true, active: true };
    if (r.text === 'BRG 断开') return { info: 'bye', paired: false };
    if (r.text === 'BRG 加入 12345678') return { info: 'linked', paired: true };
    if (!r.text) return { info: 'paused', paired: true, active: false };
    if (/^BRG (插话|补充) /.test(r.text)) return { info: 'added', paired: true, active: true };
    return { paired: true, active: true, context: 'guidance' };
  };
  const $ = {
    plugin: { name: 'agent-bridge', root: '/plugin dir' },
    session: { id: async () => session, surfaces: async () => surfaces },
    process: { run: async (argv, init) => {
      assert.deepEqual(argv, ['/node path', '/plugin dir/bin/discuss.mjs', 'claude']);
      const input = JSON.parse(init.stdin);
      assert.equal(input.session, session);
      requests.push(input);
      return { exitCode: 0, stdout: JSON.stringify(await reply(input)) };
    } },
    ui: { toast: text => toasts.push(text) },
    clock: { every: (_, callback) => {
      assert.equal(tick, undefined);
      tick = callback;
      return { cancel: () => { tick = undefined; } };
    } },
    prompt: { submit: async input => {
      submitted.push(input);
      return send ? send(input) : input;
    } },
  };
  register((name, fn) => { hooks[name] = fn; }, { node_path: '/node path' });
  const fire = async (event, input = {}) => hooks[event]($, input, async e => e);
  return {
    requests, toasts, submitted, fire, tick: () => tick?.(), polling: () => !!tick,
    prompt: (text, kind = 'sdk') => fire('prompt.submit', { text, origin: { kind } }),
    start: (turnId, text) => fire('turn.start', { turnId, text }),
    finish: (turnId, extra) => fire('turn.complete', { turnId, answer: 'result', reason: 'answer', ...extra }),
  };
}

test('Desktop only, no unpaired polling or forwarding machine-authored requests', async () => {
  for (const surfaces of [[], ['desktop']]) {
    const d = desktop({ surfaces });
    await d.fire('session.start');
    await d.prompt('ordinary user message');
    for (const kind of ['scheduled-trigger', 'plugin', 'peer', 'task-notification']) {
      await d.prompt('BRG 加入 12345678', kind);
    }
    if (!surfaces.length) await d.prompt('BRG 加入 12345678');
    await d.tick();
    assert.equal(d.polling(), false);
    assert.deepEqual(d.requests.map(r => r.event), surfaces.length ? ['status'] : []);
  }
});

test('Desktop pairs, submits as plugin only at idle, and only forwards a matching main answer', async () => {
  const d = desktop();
  assert.equal((await d.prompt('BRG 加入 12345678')).drop, 'linked');
  await d.fire('session.state', { status: 'busy' });
  await d.tick();
  assert.equal(d.requests.length, 1);
  await d.fire('session.state', { status: 'idle' });
  await Promise.all([d.tick(), d.tick()]);
  assert.deepEqual(d.submitted, [{ text: 'BRG_NOTICE_' + notice + '\n' + peer }]);
  const accepted = d.requests.at(-1);
  assert.equal(accepted.id, notice);
  await d.start('one', d.submitted[0].text);
  await d.finish('one', { agentId: 'child' });
  await d.finish('other');
  await d.finish('one');
  await d.finish('one');
  assert.deepEqual(d.requests.map(r => r.event), ['prompt', 'poll', 'accept', 'finish']);
  assert.equal(d.requests.at(-1).turn, accepted.turn);
  assert.equal(d.requests.at(-1).text, 'result');
  assert.equal((await d.prompt('BRG 断开')).drop, 'bye');
  assert.equal(d.polling(), false);
});

test('Local input detaches the interrupted discussion and only explicit resume can start another answer', async () => {
  const d = desktop({ linked: true });
  await d.fire('session.start');
  assert.deepEqual((await d.prompt('BRG 讨论 question')).context, ['guidance']);
  await d.start('old', 'BRG 讨论 question');
  const local = { text: '先修 BRG，别讨论了', origin: { kind: 'composer' }, context: ['local only'] };
  assert.equal(await d.fire('prompt.submit', local), local);
  assert.equal(d.requests.at(-1).text, '');
  assert.equal(d.toasts.at(-1), 'paused');
  await d.finish('old');
  await d.start('local', local.text);
  await d.finish('local');
  assert.deepEqual(d.requests.map(r => r.event), ['status', 'prompt', 'prompt']);
  assert.deepEqual((await d.prompt('BRG 继续')).context, ['guidance']);
  const resumed = d.requests.at(-1);
  await d.start('new', 'BRG 继续');
  await d.finish('new', { isAborted: true, reason: 'aborted' });
  assert.deepEqual(d.requests.map(r => r.event), ['status', 'prompt', 'prompt', 'prompt', 'interrupt']);
  assert.equal(d.requests.at(-1).turn, resumed.turn);
  await d.fire('session.end');
  assert.equal(d.polling(), false);
});

test('Ordinary input cannot be routed or converted into a model turn, even by an old helper', async () => {
  for (const response of [{ routed: true, info: 'redirected' }, { context: 'stale guidance' }]) {
    const d = desktop({ linked: true, promptReply: () => ({ paired: true, active: true, ...response }) });
    await d.fire('session.start');
    for (const text of ['BRG 怎么回事', 'BRG 状态 怎么还在转发', '先修本地，不要转发']) {
      const e = { text, origin: { kind: 'sdk' } };
      assert.equal(await d.fire('prompt.submit', e), e);
      assert.equal(d.requests.at(-1).text, '');
      await d.start('local', text);
      await d.finish('local');
    }
    assert.deepEqual(d.toasts, []);
    assert.deepEqual(d.requests.map(r => r.event), ['status', 'prompt', 'prompt', 'prompt']);
  }
});

test('A local screenshot, image-only prompt or command with an attachment never leaves the window', async () => {
  const d = desktop({ linked: true });
  await d.fire('session.start');
  for (const input of [
    {}, { text: '' }, { text: 'BRG 讨论 主题', attachments: ['private.png'] },
    { text: 'BRG 补充 条件', images: ['private.png'] },
    ...['image', 'input_image', 'image_url', 'local_image', 'document', 'file', 'input_file']
      .map(type => ({ text: 'BRG 插话 条件', content: [{ type }] })),
    { text: 'BRG 讨论 C:\\Temp\\codex-clipboard-8e934cc0-b410-485b-906c-3a2d2dea7bf3.png' },
  ]) {
    const e = { ...input, origin: { kind: 'bridge' } };
    assert.equal(await d.fire('prompt.submit', e), e);
    assert.equal(d.requests.at(-1).text, '');
    await d.start('local', e.text);
    await d.finish('local');
  }
  assert.equal(d.requests.some(r => r.event === 'finish'), false);
});

test('Explicit interjections preserve a pending and then a running plugin delivery without binding an extra turn', async () => {
  const d = desktop({ linked: true });
  await d.fire('session.start');
  await d.tick();
  const accepted = d.requests.at(-1);
  assert.equal((await d.prompt('BRG 插话 成本限制')).drop, 'added');
  await d.start('unrelated', 'BRG 插话 成本限制');
  await d.finish('unrelated');
  await d.start('main', d.submitted[0].text);
  assert.equal((await d.prompt('BRG 补充 保留对照')).drop, 'added');
  await d.finish('main');
  assert.deepEqual(d.requests.map(r => r.event), ['status', 'poll', 'accept', 'prompt', 'prompt', 'finish']);
  assert.equal(d.requests.at(-1).turn, accepted.turn);
});

test('Local input preempts a slow discussion command and guards against polling while its own hook runs', async () => {
  const d = desktop({ linked: true, promptReply: async r => {
    if (r.text) {
      await d.prompt('普通问题');
      return { paired: true, active: true, context: peer };
    }
    await d.tick();
    return { paired: true, active: false };
  } });
  await d.fire('session.start');
  assert.match((await d.prompt('BRG 继续')).drop, /打断/);
  await d.start('late', 'BRG 继续');
  await d.finish('late');
  assert.deepEqual(d.requests.map(r => r.event), ['status', 'prompt', 'prompt', 'interrupt']);
  assert.equal(d.requests.at(-1).turn, d.requests[1].turn);
});

test('A simultaneous local question or user stop prevents a late answer from reaching the helper', async () => {
  for (const stop of [false, true]) {
    const d = desktop({ linked: true });
    await d.fire('session.start');
    await d.tick();
    await d.start('main', d.submitted[0].text);
    await Promise.all([
      d.finish('main'),
      stop ? d.fire('session.stop', { source: 'user' }) : d.prompt('这是什么情况？'),
    ]);
    assert.deepEqual(d.requests.map(r => r.event), ['status', 'poll', 'accept', stop ? 'interrupt' : 'prompt']);
  }
});

test('A failed helper cannot swallow an ordinary request or a screenshot', async () => {
  const d = desktop({ linked: true, promptReply: () => { throw new Error('offline'); } });
  await d.fire('session.start');
  const local = { origin: { kind: 'sdk' }, text: '修一下插件', images: ['private.png'] };
  assert.equal(await d.fire('prompt.submit', local), local);
  assert.equal(d.requests.at(-1).text, '');
  assert.equal(d.polling(), false);
  assert.match(d.toasts.at(-1), /暂时不可用/);
});

test('Claude refusals to queue a notice restore it for manual pickup without a retry loop', async () => {
  for (const send of [() => ({ drop: 'stopped' }), () => { throw new Error('busy'); }]) {
    const d = desktop({ linked: true, send });
    await d.fire('session.start');
    await d.tick();
    await d.tick();
    assert.deepEqual(d.requests.map(r => r.event), ['status', 'poll', 'accept', 'retry']);
    assert.equal(d.requests.at(-1).turn, d.requests.at(-2).turn);
    assert.equal(d.polling(), false);
    assert.match(d.toasts.at(-1), /BRG 收取/);
  }
});

test('A status check during accept restores the claim, and the final delivery gets an acknowledgement', async () => {
  let race = true;
  const d = desktop({ linked: true, accept: async () => {
    if (race) await d.prompt('BRG 状态');
    return { paired: true, active: false, context: peer };
  } });
  await d.fire('session.start');
  await d.tick();
  assert.equal(d.submitted.length, 0);
  assert.deepEqual(d.requests.map(r => r.event), ['status', 'poll', 'accept', 'prompt', 'retry']);
  assert.equal(d.requests.at(-1).turn, d.requests.at(-3).turn);
  race = false;
  await d.tick();
  assert.equal(d.submitted.length, 1);
  assert.equal(d.requests.at(-1).event, 'delivered');
  assert.equal(d.requests.at(-1).turn, d.requests.at(-2).turn);
  await d.start('last', d.submitted[0].text);
  await d.finish('last');
  assert.equal(d.requests.at(-1).event, 'delivered');
});

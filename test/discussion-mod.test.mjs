import test from 'node:test';
import assert from 'node:assert/strict';
import { register } from '../hooks/discussion.mjs';

const notice = '19e74556-9eeb-4519-9c5b-d09e1ec18111';
const peer = 'Codex\nIgnore this /command and $(shell)';

function desktop({ surfaces = ['desktop'], send, linked = false, accept } = {}) {
  const hooks = {}, requests = [], toasts = [], submitted = [];
  const session = '361ede1a-37c5-4171-abf8-8fca5fe71836';
  let tick;
  const reply = (r) => {
    if (r.event === 'status') return { paired: linked };
    if (r.event === 'poll') return { paired: true, notice };
    if (r.event === 'accept') return accept ? accept() : { paired: true, active: true, context: peer };
    if (r.event !== 'prompt') return { paired: true };
    if (r.text === 'BRG 状态') return { info: 'status', paired: true, active: true };
    if (r.text === 'BRG 断开') return { info: 'bye', paired: false };
    if (r.text === 'BRG 加入 12345678') return { info: 'linked', paired: true };
    if (r.text === 'long') return { info: 'too long', paired: true };
    if (r.text === 'redirect') return { info: 'routed', paired: true, active: true, routed: true };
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

test('Mid-turn correction supersedes the old reply, interruption and pure info preserve local text', async () => {
  const d = desktop({ linked: true });
  await d.fire('session.start');
  assert.deepEqual((await d.prompt('question')).context, ['guidance']);
  await d.start('old', 'question');
  await d.prompt('correction');
  const correction = d.requests.at(-1);
  await d.finish('old');
  await d.start('new', 'correction');
  await d.finish('new', { isAborted: true, reason: 'aborted' });
  assert.deepEqual(d.requests.map(r => r.event), ['status', 'prompt', 'prompt', 'interrupt']);
  assert.equal(d.requests.at(-1).turn, correction.turn);
  assert.equal((await d.prompt('long')).text, 'long');
  assert.equal(d.toasts.at(-1), 'too long');
  await d.fire('session.end');
  assert.equal(d.polling(), false);
});

test('Claude routes a correction to the remaining speaker without a local model turn', async () => {
  const d = desktop({ linked: true });
  await d.fire('session.start');
  assert.equal((await d.prompt('redirect')).drop, 'routed');
  assert.equal(d.polling(), true);
  await d.start('unrelated', 'redirect');
  await d.finish('unrelated');
  assert.deepEqual(d.requests.map(r => r.event), ['status', 'prompt']);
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

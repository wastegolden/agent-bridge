import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { codexHook } from '../src/discussion/codex.mjs';

const session = '01a0e7a9-7906-7280-86a5-abca2e6bca27';
const turn = 'turn-1';
const id = '487c1418-5e1f-431b-98d6-b305a99c36ce';
const prompt = {
  session_id: session, turn_id: turn, hook_event_name: 'UserPromptSubmit', prompt: 'BRG 配对',
};

test('Codex hooks resolve the bundled CLI from the plugin, not the chat cwd', () => {
  const { hooks } = JSON.parse(readFileSync(new URL('../hooks/codex-discussion.json', import.meta.url)));
  assert.deepEqual(Object.keys(hooks).sort(), ['Interrupt', 'Stop', 'UserPromptSubmit']);
  for (const [event, rules] of Object.entries(hooks)) {
    const [command] = rules[0].hooks;
    assert.equal(command.command, 'node "${PLUGIN_ROOT}/bin/discuss.mjs" codex');
    assert.equal(command.commandWindows, 'node "$env:PLUGIN_ROOT/bin/discuss.mjs" codex');
    assert.ok(command.timeout > 0 && command.timeout <= (event === 'Interrupt' ? 3 : 10));
    assert.ok(!command.async);
  }
});

test('Codex ignores subagent and incomplete events, and leaves ordinary chat alone', () => {
  const seen = [];
  const dispatch = event => { seen.push(event); return { paired: false }; };
  for (const overrides of [
    { agent_id: 'child' }, { agent_type: 'explorer' }, { session_id: null }, { turn_id: '' },
    { hook_event_name: 'SubagentStop' }, { prompt: null }, { prompt: '普通消息' },
  ]) assert.deepEqual(codexHook({ ...prompt, ...overrides }, dispatch), {});
  assert.deepEqual(seen, [{ session, turn, event: 'prompt', text: '普通消息' }]);
});

test('Codex handles controls locally and accepts a pending marker only once', () => {
  const seen = [];
  const info = 'BRG 加入 12345678';
  const context = 'Discussion text';
  const dispatch = event => {
    seen.push(event);
    if (event.event === 'prompt') return { info };
    return seen.length === 2 ? { context } : {};
  };
  assert.deepEqual(codexHook(prompt, dispatch), { decision: 'block', reason: info, systemMessage: info });
  const notice = { ...prompt, prompt: 'BRG_NOTICE_' + id };
  assert.deepEqual(codexHook(notice, dispatch), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context },
  });
  assert.equal(codexHook(notice, dispatch).decision, 'block');
  assert.deepEqual(seen[1], { event: 'accept', session, turn, id });
  codexHook({ ...prompt, prompt: notice.prompt + ' and arbitrary text' }, dispatch);
  assert.equal(seen.at(-1).event, 'prompt');
});

test('Codex does not swallow normal user input if a relay is paused', () => {
  const info = 'BRG 已暂停';
  for (const text of ['长'.repeat(3001), 'BRG 插件怎么用', '/compact']) {
    assert.deepEqual(codexHook({ ...prompt, prompt: text }, () => ({ info })), { systemMessage: info });
  }
});

test('Codex does not start a local answer for an interjection routed to the other window', () => {
  const info = '补充已转交';
  const out = codexHook({ ...prompt, prompt: '补充条件' }, () => ({ info, routed: true }));
  assert.deepEqual(out, { decision: 'block', reason: info, systemMessage: info });
});

test('Codex forwards only final answers and never requests a continuation', () => {
  const seen = [];
  const dispatch = event => { seen.push(event); return { context: 'ignored' }; };
  for (const [hook_event_name, last_assistant_message] of [
    ['Stop', '最终回复'], ['Stop', null], ['Interrupt', 'partial'],
  ]) assert.deepEqual(codexHook({ ...prompt, hook_event_name, last_assistant_message }, dispatch), {});
  assert.deepEqual(seen, [
    { event: 'finish', session, turn, text: '最终回复' },
    { event: 'interrupt', session, turn },
    { event: 'interrupt', session, turn },
  ]);
});

test('Codex blocks controls and wake-ups on store errors without leaking private details', () => {
  const fail = () => { throw new Error('private detail'); };
  for (const text of [prompt.prompt, 'BRG_NOTICE_' + id, 'ordinary message']) {
    const result = codexHook({ ...prompt, prompt: text }, fail);
    assert.equal(result.decision, text.startsWith('BRG') ? 'block' : undefined);
    assert.doesNotMatch(JSON.stringify(result), /private detail/);
  }
});

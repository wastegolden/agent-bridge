import { COMMAND } from './room.mjs';

// Codex runs these hooks synchronously. Subagents can share the parent session ID.
const NOTICE = /^BRG_NOTICE_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;

function block(reason) {
  // Codex emits the reason as feedback and surfaces systemMessage in its UI.
  return { decision: 'block', reason, systemMessage: reason };
}

export function codexHook(input, dispatch) {
  const { session_id: session, turn_id: turn, hook_event_name: name } = input ?? {};
  if (input?.agent_id || input?.agent_type || !session || !turn) return {};

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  const marker = NOTICE.exec(prompt);
  const control = COMMAND.test(prompt);
  try {
    if (name === 'UserPromptSubmit' && prompt) {
      // A wake-up is just an opaque reference. Only dispatch can authenticate
      // the destination, check freshness and consume the local pending item.
      const { info, context, routed } = marker
        ? dispatch({ session, turn, event: 'accept', id: marker[1] })
        : dispatch({ session, turn, event: 'prompt', text: input.prompt });
      if (!context) {
        if (marker || control || routed) return block(info || 'BRG 已忽略失效的讨论通知或命令。');
        return info ? { systemMessage: info } : {};
      }
      return {
        ...(info ? { systemMessage: info } : {}),
        hookSpecificOutput: { hookEventName: name, additionalContext: context },
      };
    }
    if (name === 'Stop' || name === 'Interrupt') {
      const text = input.last_assistant_message;
      const { info } = name === 'Stop' && typeof text === 'string' && text.trim()
        ? dispatch({ session, turn, event: 'finish', text })
        : dispatch({ session, turn, event: 'interrupt' });
      // Never continue a Stop hook or expose a peer message through it.
      return info ? { systemMessage: info } : {};
    }
  } catch {
    // Do not leak database errors or private input into the model or UI.
    const message = 'BRG 讨论暂时不可用，本次消息未确认送达。';
    if (name === 'UserPromptSubmit' && (marker || control)) {
      return block(message);
    }
    return { systemMessage: message };
  }
  return {};
}

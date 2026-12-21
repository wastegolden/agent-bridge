import { ATTACHMENT, COMMAND } from './room.mjs';

// Codex runs these hooks synchronously. Subagents can share the parent session ID.
const NOTICE = /^BRG_NOTICE_([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i;

function block(reason) {
  // Codex emits the reason as feedback and surfaces systemMessage in its UI.
  return { decision: 'block', reason, systemMessage: reason };
}

export function codexHook(input, dispatch, { pull = false } = {}) {
  const { session_id: session, turn_id: turn, hook_event_name: name } = input ?? {};
  if (input?.agent_id || input?.agent_type || !session || !turn) return {};

  const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : '';
  // A text-only relay must never claim a local message or an attachment,
  // including when the UI submits an image as a bare clipboard path.
  const attachment = [input.images, input.image_paths, input.imagePaths, input.attachments, input.files]
    .some(items => items?.length) || (Array.isArray(input.content) && input.content.some(b =>
      ['image', 'input_image', 'image_url', 'local_image', 'file', 'input_file', 'document'].includes(b?.type)))
    || ATTACHMENT.test(prompt);
  const marker = !attachment && NOTICE.exec(prompt);
  const control = !attachment && COMMAND.test(prompt);
  try {
    if (name === 'UserPromptSubmit') {
      if (!marker && !control) {
        // Empty signal also retires a claim if the host reuses its turn id.
        // Never send the local text to the store or honor a stale route.
        const result = dispatch({ session, turn, event: 'prompt', text: '' });
        return result.info && !result.context && !result.routed ? { systemMessage: result.info } : {};
      }
      // A wake-up is just an opaque reference. Only dispatch can authenticate
      // the destination, check freshness and consume the local pending item.
      const { info, context } = marker
        ? dispatch({ session, turn, event: 'accept', id: marker[1] })
        : dispatch({ session, turn, event: 'prompt', text: input.prompt, pull });
      if (!context) {
        // A stale pointer is internal housekeeping. Block it without also
        // emitting a chat warning. Explicit user controls still get feedback.
        if (marker) return { decision: 'block', reason: 'BRG 通知已处理或失效。' };
        return block(info || 'BRG 已忽略失效的讨论命令。');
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

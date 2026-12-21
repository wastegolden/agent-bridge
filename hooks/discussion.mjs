// Claude Code Desktop mod. Only the paired Desktop conversation polls.
// Arguments never carry prompt text. The Node helper receives JSON on stdin.
const command = /^BRG\s+((?:配对|暂停|断开|状态|收取)(?=$)|加入(?=\s+\d{8}$|$)|讨论|继续|插话|补充)(?:\s+([\s\S]*))?$/i
const unavailable = 'BRG 讨论暂时不可用，请检查插件的 Node.js 路径后发送 BRG 状态。'

function controlName(e) {
  const text = typeof e.text === 'string' ? e.text.trim() : ''
  const match = command.exec(text)
  if (!match) return
  // The peer only gets text. Keep the entire input local if a screenshot
  // accompanies a command, including hosts that flatten it to a file path.
  if ([e.images, e.imagePaths, e.image_paths, e.files, e.attachments].some(items => items?.length)
      || (Array.isArray(e.content) && e.content.some(block => ['image', 'input_image', 'image_url', 'local_image', 'file', 'input_file', 'document'].includes(block?.type)))
      || /codex-clipboard-[\w-]+\.|<image(?:\s|>)|Image attachment:\s*true/i.test(text)) return
  return match[1]
}

function unbind(s) {
  s.pending = s.running = null
  s.generation++
}

function reset(s) {
  s.timer?.cancel()
  s.timer = s.session = null
  unbind(s)
  s.paired = false
  s.revision++
}

async function call($, s, request) {
  const session = s.session
  const result = await $.process.run([s.node, $.plugin.root + '/bin/discuss.mjs', 'claude'], {
    cwd: $.plugin.root, stdin: JSON.stringify({ session, ...request }), timeoutMs: 10000
  })
  if (result.exitCode !== 0 || !session || s.session !== session) throw new Error(unavailable)
  const reply = JSON.parse(result.stdout)
  s.paired = reply.paired === true
  if (!s.paired) reset(s)
  else if (!s.timer) s.timer = $.clock.every(3000, () => poll($, s))
  return reply
}

async function poll($, s) {
  if (!s.paired || s.busy || s.polling || s.submitting || s.pending || s.running) return
  s.polling = true
  const { revision, session } = s
  try {
    if (s.session !== await $.session.id()) return reset(s)
    const { notice } = await call($, s, { event: 'poll' })
    if (!notice || !s.paired || s.busy || revision !== s.revision) return
    // A plugin's own submit can bypass its prompt.submit hook. Claim the exact
    // notice here, while idle, then submit as the plugin (never asUser).
    const turn = crypto.randomUUID()
    const reply = await call($, s, { event: 'accept', turn, id: notice })
    if (!reply.context || session !== s.session) return
    if (revision !== s.revision || s.busy) {
      // A status check can race a claim without superseding its envelope.
      // The ledger ignores retries for claims superseded by actual corrections.
      await call($, s, { event: 'retry', turn })
      return
    }
    if (reply.info) $.ui.toast(reply.info)
    const text = 'BRG_NOTICE_' + notice + '\n' + reply.context
    if (reply.active) s.pending = { turn, text, marker: 'BRG_NOTICE_' + notice }
    let dropped
    try {
      dropped = (await $.prompt.submit({ text }))?.drop
    } catch {
      dropped = true
    }
    if (s.session !== session) return
    if (dropped && s.running?.turn !== turn) {
      if (s.pending?.turn === turn) s.pending = null
      await call($, s, { event: 'retry', turn })
      if (revision === s.revision) {
        reset(s)
        $.ui.toast('BRG 自动投递未成功，请发送 BRG 收取。')
      }
    } else if (!reply.active) {
      await call($, s, { event: 'delivered', turn })
    }
  } catch {
    if (revision === s.revision) {
      reset(s)
      $.ui.toast(unavailable)
    }
  } finally {
    s.polling = false
  }
}

async function restore($, s) {
  const session = await $.session.id()
  if (s.session === session && s.paired) return
  reset(s)
  s.session = session
  try {
    await call($, s, { event: 'status' })
  } catch {
    reset(s)
  }
}

export function register(on, options) {
  const s = { node: options?.node_path || 'node', revision: 0, generation: 0, submitting: 0 }

  on('session.start', async ($, e, next) => {
    if ((await $.session.surfaces()).includes('desktop')) await restore($, s)
    return next(e)
  })
  on('session.attach', async ($, e, next) => {
    if (e.surface === 'desktop') await restore($, s)
    return next(e)
  })
  on('session.end', ($, e, next) => {
    reset(s)
    return next(e)
  })
  on('session.state', ($, e, next) => {
    s.busy = e.status !== 'idle'
    return next(e)
  })
  on('session.stop', async ($, e, next) => {
    if (s.paired && e.source === 'user') {
      s.revision++
      unbind(s)
      try {
        if (s.session === await $.session.id()) await call($, s, { event: 'interrupt' })
      } catch {
        reset(s)
        $.ui.toast(unavailable)
      }
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // Desktop uses SDK prompts. Exclude bare -p runs and machine notifications.
    if (!['composer', 'sdk', 'bridge'].includes(e.origin?.kind) || e.isMeta || e.command) return next(e)
    const control = controlName(e)
    if (!s.paired && !control) return next(e)
    // Retire a matching turn before yielding to the host. A simultaneous
    // turn.complete must never forward an answer to an ordinary user prompt.
    if (!control) unbind(s)
    s.revision++
    s.submitting++
    const turn = crypto.randomUUID()
    let reply, session, generation = s.generation
    try {
      if (!(await $.session.surfaces()).includes('desktop')) return next(e)
      session = await $.session.id()
      if (control && generation !== s.generation) return { drop: 'BRG 讨论已被本地输入打断。' }
      if (s.session !== session) {
        reset(s)
        if (!control) return next(e)
        s.session = session
        generation = s.generation
      }
      reply = await call($, s, { event: 'prompt', turn, text: control ? e.text : '', nativeInterjections: true })
    } catch {
      reset(s)
      if (control) return { drop: unavailable }
      $.ui.toast(unavailable)
      return next(e)
    } finally {
      s.submitting--
    }
    // Only explicit commands may be consumed or acquire discussion context.
    // A legacy helper may still return routed or context for local input.
    if (!control) {
      if (reply.info && !reply.routed && !reply.context) $.ui.toast(reply.info)
      return next(e)
    }
    if (reply.context && generation !== s.generation) {
      // The helper may have claimed this turn after the local prompt
      // already paused the room. Invalidate only the late claim.
      try {
        if (reply.active && s.session === session) await call($, s, { event: 'interrupt', turn })
      } catch {
        $.ui.toast(unavailable)
      }
      return { drop: 'BRG 讨论已被本地输入打断。' }
    }
    if (!reply.active) unbind(s)
    if (!reply.context || !['讨论', '继续', '收取'].includes(control)) return { drop: reply.info || unavailable }
    if (reply.info) $.ui.toast(reply.info)
    // Submitting mid-turn queues a new prompt. Never attribute an old turn's
    // answer to the new prompt or a subagent's answer to the foreground.
    if (reply.active) s.pending = { turn, text: e.text }
    const result = await next({ ...e, context: [...(e.context ?? []), reply.context] })
    if (result?.drop && s.pending?.turn === turn) {
      s.pending = null
      await call($, s, { event: 'interrupt', turn })
    }
    return result
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined && s.pending) {
      const p = s.pending
      if (e.text === p.text || (p.marker && (e.text?.includes(p.marker) || (!e.text && s.polling)))) {
        s.running = { turnId: e.turnId, turn: p.turn }
        s.pending = null
      }
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined || !s.running || s.running.turnId !== e.turnId) return next(e)
    const { turn } = s.running
    const { generation } = s
    s.running = null
    if (s.session !== await $.session.id()) reset(s)
    else if (generation === s.generation && !s.pending) {
      try {
        const done = e.reason === 'answer' && !e.isAborted && e.answer?.trim()
        const reply = await call($, s, done ? { event: 'finish', turn, text: e.answer }
          : { event: 'interrupt', turn })
        if (reply.info) $.ui.toast(reply.info)
      } catch {
        reset(s)
        $.ui.toast(unavailable)
      }
    }
    return next(e)
  })
}

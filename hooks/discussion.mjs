// Claude Code Desktop mod. Only the paired Desktop conversation polls.
// Arguments never carry prompt text. The Node helper receives JSON on stdin.
const command = /^BRG\s+(配对|加入|讨论|暂停|继续|断开|状态|收取)(?:\s+[\s\S]*)?$/i
const unavailable = 'BRG 讨论暂时不可用，请检查插件的 Node.js 路径后发送 BRG 状态。'

function reset(s) {
  s.timer?.cancel()
  s.timer = s.session = s.pending = s.running = null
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
  if (!s.paired || s.busy || s.polling || s.pending || s.running) return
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
  const s = { node: options?.node_path || 'node', revision: 0 }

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
    if (s.paired && e.source === 'user' && s.session === await $.session.id()) {
      s.revision++
      s.running = s.pending = null
      await call($, s, { event: 'interrupt' })
    }
    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    // Desktop uses SDK prompts. Exclude bare -p runs and machine notifications.
    if (!['composer', 'sdk', 'bridge'].includes(e.origin.kind) || e.isMeta || e.command) return next(e)
    const control = command.test(e.text.trim())
    if (!s.paired && !control) return next(e)
    if (!(await $.session.surfaces()).includes('desktop')) return next(e)
    const session = await $.session.id()
    if (s.session !== session) {
      reset(s)
      if (!control) return next(e)
      s.session = session
    }
    s.revision++
    const turn = crypto.randomUUID()
    let reply
    try {
      reply = await call($, s, { event: 'prompt', turn, text: e.text })
    } catch {
      reset(s)
      if (control) return { drop: unavailable }
      $.ui.toast(unavailable)
      return next(e)
    }
    if (!reply.active || reply.routed) s.pending = s.running = null
    if ((control || reply.routed) && !reply.context && reply.info) return { drop: reply.info }
    if (reply.info) $.ui.toast(reply.info)
    if (!reply.context) return next(e)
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
      if (e.text === p.text || (p.marker && (e.text.includes(p.marker) || (!e.text && s.polling)))) {
        s.running = { turnId: e.turnId, turn: p.turn }
        s.pending = null
      }
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined || !s.running || s.running.turnId !== e.turnId) return next(e)
    const { turn } = s.running
    s.running = null
    if (s.session !== await $.session.id()) reset(s)
    else if (!s.pending) {
      try {
        const done = e.reason === 'answer' && !e.isAborted && e.answer.trim()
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

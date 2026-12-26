/**
 * prompt-questionnaire — Host half.
 *
 * A per-session mode in which the AI asks one complete requirements
 * questionnaire (through the built-in `ask_user_question` tool) before making
 * anything, then starts the real work after the user submits the answers.
 *
 * How the state works:
 * - The switch is a session command (`/qnaire`). The command registry records
 *   `command/run` events in the session log, so folding those events gives a
 *   durable per-session switch that survives resume and restart and is shared
 *   by every handler of the same session.
 * - The Web switch calls the same command through two small authenticated
 *   routes (`/prompt-questionnaire/state` and `/toggle`), so a button click,
 *   a typed command and the prompt policy can never disagree.
 * - A brand-new blank session may exist before its Agent is live. A toggle on
 *   such a session is remembered in a small pending map and made durable as a
 *   command as soon as `agent/created` fires for it.
 * - The system-prompt section's text provider runs at every prompt assembly
 *   and reads the current switch value, so switching takes effect from the
 *   next model step without a reload.
 */

/** Stable plugin name, matching the Loader row name in cordis.patch.yml. */
export const name = 'prompt-questionnaire'

/** Prompt registry, command registry and live-Agent registry are required. */
export const inject = ['systemPrompt', 'commands', 'agents']

/** Slash-command name, without the leading slash. */
export const COMMAND_NAME = 'qnaire'

/** Globally unique system-prompt section name. */
export const SECTION_NAME = 'prompt-questionnaire:policy'

/** Default number of questions requested in one questionnaire. */
export const DEFAULT_MAX_QUESTIONS = 6

/** Inclusive bounds for the configurable question count. */
export const MIN_QUESTIONS = 2
export const MAX_QUESTIONS = 10

/** Default placement: after persona guidance and the common late sections. */
export const DEFAULT_ORDER = 10600

/** Web switch routes; both are authenticated by the Host web server. */
export const STATE_ROUTE = '/prompt-questionnaire/state'
export const TOGGLE_ROUTE = '/prompt-questionnaire/toggle'

const MAX_BODY_BYTES = 16 * 1024
const PENDING_LIMIT = 64

const USAGE_TEXT = '用法：/qnaire [on | off | status]，留空则切换。'

/** Unwrap a volatile config reference; plain values pass through. */
function unwrap(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/**
 * Normalize the plugin row config. The plugin deliberately avoids a hard
 * dependency on a schema package, so wrong types fall back to defaults and
 * numbers are clamped to sensible bounds instead of breaking activation.
 * @param raw - the row's config object (may be undefined).
 * @returns normalized `{ maxQuestions, order, prompt }`.
 */
export function normalizeOptions(raw) {
  const options = raw !== null && typeof raw === 'object' ? raw : {}
  const rawMax = Number(unwrap(options.maxQuestions))
  const maxQuestions = Number.isFinite(rawMax)
    ? Math.min(MAX_QUESTIONS, Math.max(MIN_QUESTIONS, Math.round(rawMax)))
    : DEFAULT_MAX_QUESTIONS
  const rawOrder = Number(unwrap(options.order))
  const order = Number.isFinite(rawOrder) ? rawOrder : DEFAULT_ORDER
  const rawPrompt = unwrap(options.prompt)
  const prompt = typeof rawPrompt === 'string' ? rawPrompt.trim() : ''
  return { maxQuestions, order, prompt }
}

/**
 * Parse one `/qnaire` argument.
 * @param raw - the command's rawInput (text following the command name).
 * @returns true (on), false (off), 'toggle', 'status', or null when invalid.
 */
export function parseDirective(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (value === '' || value === 'toggle' || value === '切换') return 'toggle'
  if (value === 'on' || value === '开' || value === '开启' || value === '启用') return true
  if (value === 'off' || value === '关' || value === '关闭' || value === '禁用') return false
  if (value === 'status' || value === '状态') return 'status'
  return null
}

/**
 * Fold the session log into the per-session switch value.
 * Only `command/run` records for this plugin's command participate.
 * @param events - the session's events, oldest first.
 * @param ignoreCommandId - optional in-flight command id to exclude (the
 *   registry appends `command/run` before invoking the handler, so a toggling
 *   handler must not count its own toggle twice).
 * @returns whether the questionnaire mode is on.
 */
export function foldSwitch(events, ignoreCommandId) {
  let on = false
  if (!events || typeof events[Symbol.iterator] !== 'function') return on
  for (const event of events) {
    if (!event || event.type !== 'command/run') continue
    const data = event.data
    if (!data || data.name !== COMMAND_NAME) continue
    if (ignoreCommandId !== undefined && data.commandId === ignoreCommandId) continue
    const directive = parseDirective(data.args)
    if (directive === true || directive === false) on = directive
    else if (directive === 'toggle') on = !on
  }
  return on
}

/**
 * Build the built-in questionnaire policy placed in the system prompt.
 * @param rawOptions - the plugin config or normalized options.
 * @returns the policy text (the custom `prompt` replaces it when non-empty).
 */
export function buildPolicy(rawOptions) {
  const { maxQuestions, prompt } = normalizeOptions(rawOptions)
  if (prompt) return prompt
  return [
    '## Prompt questionnaire mode (active)',
    '',
    'The user has turned on “Prompt questionnaire” (提示词问卷) in the DeepSeek Harness composer for this conversation. This standing instruction stays in force until the switch is turned off. For the requests it covers, it takes precedence over any other clarification guidance that asks for only one question at a time or that skips questions.',
    '',
    '### New production requests',
    'When a new user instruction asks you to produce, build, create, write, design, rewrite, edit, generate, plan, or substantially analyze a deliverable:',
    `1. Before making anything, issue ONE complete questionnaire with a single ask_user_question call. Put the whole set in that call's questions array — never ask a single question per turn, and never split the set across several calls.`,
    `2. Ask up to ${maxQuestions} questions; use ${maxQuestions} when that many are genuinely useful, and fewer only when more would be redundant or irrelevant. Every question must be able to change what you make. Skip what the request, attachments, workspace, or earlier answers already make clear. Do not ask for permission to start.`,
    '3. Make every question concrete, short, and easy to answer: a unique id, a short header, and the question. Whenever a closed choice fits, offer 2–4 specific options. Put the recommended default first and end its label with " (Recommended)". Set multi_select to true only when several answers can apply. Omit options only for genuinely open questions.',
    '4. Choose only the relevant unknowns, for example: goal and success criteria; audience; deliverable format and scope; content, features, or structure; visual style, voice, or references; technical constraints; important boundaries and anything to avoid. Prioritize the few decisions that most affect the result.',
    '5. Write one short sentence in the user\'s language immediately before the call (for example: “为了按你的想法来，先确认几个关键问题：”). Then call the tool and wait.',
    '6. Until the user submits the questionnaire, do not write or edit files, run build or modification commands, gather material for the deliverable, or give a draft or final answer. A brief read-only inspection to ask better questions is allowed.',
    '',
    '### After the answers are submitted',
    '- Treat every submitted answer, including custom text, as the authoritative brief.',
    '- An answer item with empty selected and no custom means the user skipped that question: do not ask it again, do not treat the skip as permission, and use a sensible default. Mention the assumption briefly if it matters.',
    '- In at most two sentences, confirm the key direction, then start the real work in the same turn. Do not ask for another confirmation and do not send a second questionnaire for the same request, unless the answers create a material contradiction you cannot resolve.',
    '- If the tool returns pending (for example {"pending":true,...}), end the turn and wait. When the user\'s submitted answers arrive, continue as above: do not start early and do not ask again.',
    '',
    '### When not to use the questionnaire',
    '- Do not ask a questionnaire for conversational replies, explanations, factual questions, status checks, or follow-up revisions to a deliverable you already made (for example “make it shorter” or “change the color”).',
    '- If the user explicitly waives it for this request (“直接做”, “不用问卷”, “跳过问卷”, “just build it”, “skip the questionnaire”), obey and start immediately.',
    '- If ask_user_question is unavailable, send ONE concise numbered questionnaire as a normal message and stop; continue once the user replies.',
  ].join('\n')
}

/** Read a JSON request body with a bounded size. */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    let failed = false
    req.on('data', (chunk) => {
      if (failed) return
      data += chunk
      if (data.length > MAX_BODY_BYTES) {
        failed = true
        reject(new Error('request body too large'))
        try { req.destroy() } catch { /* already gone */ }
      }
    })
    req.on('end', () => {
      if (failed) return
      if (data.length === 0) return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch {
        reject(new Error('invalid JSON body'))
      }
    })
    req.on('error', (error) => { if (!failed) { failed = true; reject(error) } })
  })
}

/** Write one JSON response. */
function respondJson(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/** Message for the command's success result. */
function stateText(on) {
  return on
    ? '提示词问卷已开启：下一条新的制作指令会先收到一份需求问卷，提交答案后再开始制作。'
    : '提示词问卷已关闭：AI 会直接开始制作。'
}

/**
 * Plugin entry.
 * @param ctx - Cordis context.
 * @param config - the plugin row's configuration.
 */
export function apply(ctx, config) {
  const options = normalizeOptions(config)
  const policy = buildPolicy(options)

  let logger
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger('prompt-questionnaire') : ctx.logger
  } catch {
    logger = undefined
  }

  /** Desired switch values for sessions whose Agent is not live yet. */
  const pending = new Map()
  let disposed = false

  /** Remember a pending value, keeping the map bounded and easily readable. */
  function rememberPending(sessionId, on) {
    pending.delete(sessionId)
    pending.set(sessionId, on)
    while (pending.size > PENDING_LIMIT) {
      pending.delete(pending.keys().next().value)
    }
  }

  /** Return the live Agent for a session id, if any. */
  function liveAgent(sessionId) {
    try {
      return ctx.agents.get(sessionId)
    } catch {
      return undefined
    }
  }

  /** Fold the log of one session. A malformed log means off, never a crash. */
  function readLog(session, ignoreCommandId) {
    try {
      return foldSwitch(session.ownEvents(), ignoreCommandId)
    } catch {
      return false
    }
  }

  /** Effective switch value: pending draft choice first, then the session log. */
  function readState(sessionId) {
    if (pending.has(sessionId)) return pending.get(sessionId) === true
    const agent = liveAgent(sessionId)
    return agent ? readLog(agent.session) : false
  }

  /** Text provider evaluated at every prompt assembly. */
  function policyText(assembly) {
    const session = assembly && assembly.session
    if (!session) return ''
    try {
      // Subagents cannot ask the user; never leave them waiting on a questionnaire.
      if (session.header && session.header.origin === 'subagent') return ''
      const sessionId = session.id
      const on = pending.has(sessionId)
        ? pending.get(sessionId) === true
        : foldSwitch(session.ownEvents())
      return on ? policy : ''
    } catch {
      return ''
    }
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: SECTION_NAME,
    order: options.order,
    complete: false,
    interpolate: false,
    text: policyText,
  }), 'prompt-questionnaire: system-prompt section')

  ctx.effect(() => ctx.commands.register({
    name: COMMAND_NAME,
    description: '提示词问卷：开启后 AI 先发一份需求问卷，提交答案后再开始制作（on | off | status）',
    input: { hint: 'on | off | status' },
    recordInput: true,
    handler: (invocation) => {
      const directive = parseDirective(invocation.rawInput)
      if (directive === null) return { kind: 'error', text: USAGE_TEXT }
      const agent = invocation.agent
      if (directive === 'status') {
        const current = pending.has(agent.id)
          ? pending.get(agent.id) === true
          : readLog(agent.session, invocation.commandId)
        return {
          kind: 'success',
          text: current
            ? '提示词问卷当前已开启：新的制作指令会先收到一份需求问卷，提交答案后再开始制作。'
            : '提示词问卷当前已关闭：AI 会直接开始制作。',
        }
      }
      // The registry has already appended this command's own `command/run`.
      // Ignore it so `/qnaire` (toggle) flips the state from before this run.
      const previous = readLog(agent.session, invocation.commandId)
      const next = directive === 'toggle' ? !previous : directive
      pending.delete(agent.id)
      return { kind: 'success', text: stateText(next) }
    },
  }), 'prompt-questionnaire: /qnaire command')

  /**
   * Make a pending blank-draft choice durable once its Agent is live.
   * @param agent - the newly created live Agent.
   */
  async function drainPending(agent) {
    if (disposed || !agent || !pending.has(agent.id)) return
    let lastDesired
    try {
      lastDesired = pending.get(agent.id)
      const current = readLog(agent.session)
      if (current === lastDesired) {
        pending.delete(agent.id)
        return
      }
      const execution = await ctx.commands.execute(
        agent,
        `/${COMMAND_NAME} ${lastDesired ? 'on' : 'off'}`,
        [],
        new AbortController().signal,
      )
      if (execution === undefined || execution.result.kind !== 'success') {
        logger?.warn?.('[prompt-questionnaire] could not persist a pending switch for ' + agent.id)
        return
      }
      if (pending.get(agent.id) === lastDesired) pending.delete(agent.id)
    } catch (error) {
      logger?.warn?.('[prompt-questionnaire] could not persist a pending switch: ' + String(error?.message ?? error))
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    if (pending.has(agent.id)) void drainPending(agent)
  })

  ctx.effect(() => () => {
    disposed = true
    pending.clear()
  }, 'prompt-questionnaire: pending cleanup')

  // The switch routes exist only where a web server exists; the command and
  // prompt section still work in other DSH surfaces.
  ctx.inject(['webServer'], (web) => {
    web.effect(() => {
      const sessionIdOf = (body) =>
        typeof body?.sessionId === 'string' && body.sessionId.length > 0 && body.sessionId.length <= 256
          ? body.sessionId
          : undefined

      const disposeState = web.webServer.register({
        kind: 'exact',
        path: STATE_ROUTE,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            respondJson(res, 405, { ok: false, error: 'method-not-allowed' })
            return
          }
          let body
          try {
            body = await readJsonBody(req)
          } catch {
            respondJson(res, 400, { ok: false, error: 'bad-request' })
            return
          }
          const sessionId = sessionIdOf(body)
          if (sessionId === undefined) {
            respondJson(res, 400, { ok: false, error: 'invalid-session-id' })
            return
          }
          respondJson(res, 200, { ok: true, on: readState(sessionId) })
        },
      })

      const disposeToggle = web.webServer.register({
        kind: 'exact',
        path: TOGGLE_ROUTE,
        handler: async (req, res) => {
          if (req.method !== 'POST') {
            respondJson(res, 405, { ok: false, error: 'method-not-allowed' })
            return
          }
          let body
          try {
            body = await readJsonBody(req)
          } catch {
            respondJson(res, 400, { ok: false, error: 'bad-request' })
            return
          }
          const sessionId = sessionIdOf(body)
          if (sessionId === undefined) {
            respondJson(res, 400, { ok: false, error: 'invalid-session-id' })
            return
          }
          if (body.on !== undefined && typeof body.on !== 'boolean') {
            respondJson(res, 400, { ok: false, error: 'invalid-on' })
            return
          }

          const agent = liveAgent(sessionId)
          if (agent === undefined) {
            const next = typeof body.on === 'boolean' ? body.on : !readState(sessionId)
            rememberPending(sessionId, next)
            respondJson(res, 200, { ok: true, on: next })
            return
          }

          const line = typeof body.on === 'boolean'
            ? `/${COMMAND_NAME} ${body.on ? 'on' : 'off'}`
            : `/${COMMAND_NAME} toggle`
          try {
            const execution = await ctx.commands.execute(agent, line, [], new AbortController().signal)
            if (execution === undefined || execution.result.kind !== 'success') {
              respondJson(res, 500, {
                ok: false,
                error: 'command-failed',
                text: execution?.result?.text,
              })
              return
            }
            respondJson(res, 200, { ok: true, on: readLog(agent.session) })
          } catch (error) {
            respondJson(res, 500, { ok: false, error: String(error?.message ?? error) })
          }
        },
      })

      return () => {
        disposeState()
        disposeToggle()
      }
    }, 'prompt-questionnaire: web switch routes')
  })

  logger?.info?.(
    '[prompt-questionnaire] ready: switch per session with /qnaire on|off|status or the composer switch '
      + '(questions=' + options.maxQuestions + ', order=' + options.order + ')',
  )
}

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  apply,
  buildPolicy,
  foldSwitch,
  normalizeOptions,
  parseDirective,
  COMMAND_NAME,
  SECTION_NAME,
  STATE_ROUTE,
  TOGGLE_ROUTE,
  DEFAULT_MAX_QUESTIONS,
  DEFAULT_ORDER,
  MAX_QUESTIONS,
  MIN_QUESTIONS,
} from '../index.js'

/**
 * A minimal Cordis-shaped context. It implements exactly the calls the Host
 * half makes, including the command lifecycle order the real registry uses
 * (`command/run` appended BEFORE the handler runs).
 */
class FakeCtx {
  constructor(agents = []) {
    this.agentMap = new Map(agents.map(agent => [agent.id, agent]))
    this.sections = []
    this.commandDefs = []
    this.routes = new Map()
    this.listeners = new Map()
    this.effects = []
    this.logs = []
    this.commandSeq = 0
    this.contexts = 0

    const self = this
    this.logger = () => ({
      info: message => self.logs.push(message),
      warn: message => self.logs.push(message),
    })
    this.systemPrompt = {
      section(definition) {
        self.sections.push(definition)
        return () => {
          const index = self.sections.indexOf(definition)
          if (index >= 0) self.sections.splice(index, 1)
        }
      },
    }
    this.agents = {
      get: id => self.agentMap.get(id),
      list: () => Array.from(self.agentMap.values()),
    }
    this.commands = {
      register(definition) {
        self.commandDefs.push(definition)
        return () => {
          const index = self.commandDefs.indexOf(definition)
          if (index >= 0) self.commandDefs.splice(index, 1)
        }
      },
      async execute(agent, line, attachments, signal) {
        const body = line.startsWith('/') ? line.slice(1) : ''
        const name = body.split(/\s/, 1)[0]
        const definition = self.commandDefs.find(entry => entry.name === name)
        if (!definition) return undefined
        // The real parser keeps everything after the command name, including
        // the separator whitespace.
        const rawInput = line.slice(1 + name.length)
        const commandId = name + '-cmd-' + (++self.commandSeq)
        const events = agent.session.ownEvents()
        events.push({
          type: 'command/run',
          seq: events.length,
          data: { commandId, name, args: rawInput, source: { kind: 'user' } },
        })
        const invocation = {
          commandId,
          agent,
          rawInput,
          attachments: attachments ?? [],
          signal: signal ?? new AbortController().signal,
        }
        const result = await definition.handler(invocation)
        events.push({
          type: 'command/done',
          seq: events.length,
          data: {
            commandId,
            kind: result.kind,
            ...(result.text === undefined ? {} : { text: result.text }),
          },
        })
        return { commandId, result }
      },
    }
    this.webServer = {
      register(route) {
        if (self.routes.has(route.path)) throw new Error('duplicate route ' + route.path)
        self.routes.set(route.path, route)
        return () => self.routes.delete(route.path)
      },
    }
  }

  effect(callback) {
    const disposer = callback()
    this.effects.push(disposer)
    return disposer
  }

  on(event, listener) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set())
    this.listeners.get(event).add(listener)
    return () => this.listeners.get(event)?.delete(listener)
  }

  emit(event, payload) {
    for (const listener of this.listeners.get(event) ?? []) listener(payload)
  }

  inject(_dependencies, callback) {
    this.contexts += 1
    return callback(this)
  }

  /** Run every effect disposer once, newest first, like plugin unload. */
  dispose() {
    for (const disposer of [...this.effects].reverse()) {
      if (typeof disposer === 'function') disposer()
    }
    this.effects = []
  }
}

function makeAgent(id, options = {}) {
  const events = options.events ?? []
  const agent = {
    id,
    events,
    session: {
      id,
      header: { origin: options.origin },
      ownEvents: () => events,
    },
  }
  return agent
}

function makeHarness(options = {}) {
  const agents = options.agents ?? []
  const ctx = new FakeCtx(agents)
  apply(ctx, options.config ?? {})
  return ctx
}

/** Invoke a registered Node-style route handler with a JSON body. */
async function callRoute(route, payload, method = 'POST', rawBody) {
  const req = new EventEmitter()
  req.method = method
  req.destroy = () => {}
  let endResponse
  const finished = new Promise(resolve => { endResponse = resolve })
  const res = {
    statusCode: 0,
    headers: undefined,
    body: '',
    writeHead(status, headers) { this.statusCode = status; this.headers = headers },
    end(chunk) {
      this.body = String(chunk ?? '')
      endResponse()
    },
  }
  const returned = route.handler(req, res)
  queueMicrotask(() => {
    if (rawBody !== undefined) req.emit('data', rawBody)
    else if (payload !== undefined) req.emit('data', JSON.stringify(payload))
    req.emit('end')
  })
  await returned
  await finished
  let body
  try { body = res.body === '' ? undefined : JSON.parse(res.body) } catch { body = res.body }
  return { status: res.statusCode, body, headers: res.headers }
}

const flush = () => new Promise(resolve => setImmediate(resolve))

function stateOf(ctx, agent) {
  const definition = ctx.sections.find(section => section.name === SECTION_NAME)
  assert.ok(definition, 'the policy section is registered')
  return definition.text({ session: agent.session })
}

test('parseDirective accepts the documented forms and rejects junk', () => {
  assert.equal(parseDirective(''), 'toggle')
  assert.equal(parseDirective('  toggle '), 'toggle')
  assert.equal(parseDirective('切换'), 'toggle')
  assert.equal(parseDirective(' on '), true)
  assert.equal(parseDirective('ON'), true)
  assert.equal(parseDirective('开启'), true)
  assert.equal(parseDirective('off'), false)
  assert.equal(parseDirective('关闭'), false)
  assert.equal(parseDirective('status'), 'status')
  assert.equal(parseDirective('状态'), 'status')
  assert.equal(parseDirective('banana'), null)
  assert.equal(parseDirective(undefined), 'toggle')
})

test('foldSwitch only folds this command and honours the current-command exclusion', () => {
  assert.equal(foldSwitch(undefined), false)
  assert.equal(foldSwitch([]), false)
  const events = [
    { type: 'command/run', data: { commandId: 'x1', name: 'other', args: ' on' } },
    { type: 'command/run', data: { commandId: 'c1', name: COMMAND_NAME, args: ' on' } },
    { type: 'command/run', data: { commandId: 'c2', name: COMMAND_NAME, args: ' ' } },
    { type: 'command/done', data: { commandId: 'c2', kind: 'success' } },
    { type: 'command/run', data: { commandId: 'c3', name: COMMAND_NAME, args: ' status' } },
    { type: 'command/run', data: { commandId: 'c4', name: COMMAND_NAME, args: ' bad' } },
  ]
  // on, then toggle => off; status and invalid input do not change anything.
  assert.equal(foldSwitch(events), false)
  // Ignoring the toggle command gives the state before it: on.
  assert.equal(foldSwitch(events, 'c2'), true)
  // Ignoring the first "on" leaves only the later toggle: off -> on.
  assert.equal(foldSwitch(events, 'c1'), true)
})

test('normalizeOptions applies defaults, clamps and a custom prompt', () => {
  assert.deepEqual(normalizeOptions(undefined), {
    maxQuestions: DEFAULT_MAX_QUESTIONS,
    order: DEFAULT_ORDER,
    prompt: '',
  })
  assert.equal(normalizeOptions({ maxQuestions: 100 }).maxQuestions, MAX_QUESTIONS)
  assert.equal(normalizeOptions({ maxQuestions: 1 }).maxQuestions, MIN_QUESTIONS)
  assert.equal(normalizeOptions({ maxQuestions: 4.6 }).maxQuestions, 5)
  assert.equal(normalizeOptions({ maxQuestions: 'nope' }).maxQuestions, DEFAULT_MAX_QUESTIONS)
  assert.equal(normalizeOptions({ order: 'nope' }).order, DEFAULT_ORDER)
  assert.equal(normalizeOptions({ prompt: '  Use this.  ' }).prompt, 'Use this.')
  assert.equal(normalizeOptions({ prompt: 42 }).prompt, '')
})

test('buildPolicy describes one complete ask_user_question questionnaire and then work', () => {
  const text = buildPolicy({})
  for (const fragment of [
    'Prompt questionnaire mode (active)',
    'single ask_user_question call',
    'questions array',
    'never split the set across several calls',
    'up to 6 questions',
    ' (Recommended)',
    'multi_select to true only when several answers can apply',
    'Before making anything',
    'do not write or edit files',
    'After the answers are submitted',
    'start the real work in the same turn',
    'do not send a second questionnaire for the same request',
    '{"pending":true,...}',
    'follow-up revisions',
    '直接做',
    'ask_user_question is unavailable',
    'takes precedence over any other clarification guidance',
  ]) {
    assert.ok(text.includes(fragment), 'missing policy fragment: ' + fragment)
  }
  assert.ok(buildPolicy({ maxQuestions: 9 }).includes('up to 9 questions'))
  assert.equal(buildPolicy({ prompt: 'Only my words.' }), 'Only my words.')
})

test('the section starts quiet and /qnaire switches the prompt per session', async () => {
  const a = makeAgent('session-a')
  const b = makeAgent('session-b')
  const ctx = makeHarness({ agents: [a, b] })
  const section = ctx.sections.find(entry => entry.name === SECTION_NAME)
  assert.equal(section.order, DEFAULT_ORDER)
  assert.equal(section.interpolate, false)
  assert.equal(section.complete, false)
  // A context without a session never gets the policy.
  assert.equal(section.text({}), '')

  assert.equal(stateOf(ctx, a), '')
  assert.equal(stateOf(ctx, b), '')

  const on = await ctx.commands.execute(a, '/qnaire on', [], new AbortController().signal)
  assert.equal(on.result.kind, 'success')
  assert.match(on.result.text, /已开启/)
  assert.match(stateOf(ctx, a), /Prompt questionnaire mode \(active\)/)
  assert.equal(stateOf(ctx, b), '')
  assert.equal(a.events.filter(event => event.type === 'command/run').length, 1)

  const status = await ctx.commands.execute(a, '/qnaire status', [], new AbortController().signal)
  assert.equal(status.result.kind, 'success')
  assert.match(status.result.text, /当前已开启/)
  assert.match(stateOf(ctx, a), /Prompt questionnaire mode/)

  // No-argument toggle must flip from the previous value, not count its own
  // command/run twice.
  const toggled = await ctx.commands.execute(a, '/qnaire', [], new AbortController().signal)
  assert.equal(toggled.result.kind, 'success')
  assert.match(toggled.result.text, /已关闭/)
  assert.equal(stateOf(ctx, a), '')
  const again = await ctx.commands.execute(a, '/qnaire', [], new AbortController().signal)
  assert.match(again.result.text, /已开启/)
  assert.match(stateOf(ctx, a), /Prompt questionnaire mode/)

  const bad = await ctx.commands.execute(a, '/qnaire banana', [], new AbortController().signal)
  assert.equal(bad.result.kind, 'error')
  assert.match(bad.result.text, /用法/)
  assert.match(stateOf(ctx, a), /Prompt questionnaire mode/)

  const off = await ctx.commands.execute(a, '/qnaire off', [], new AbortController().signal)
  assert.equal(off.result.kind, 'success')
  assert.equal(stateOf(ctx, a), '')
  assert.equal(stateOf(ctx, b), '')
})

test('subagent-origin sessions never receive the questionnaire policy', async () => {
  const sub = makeAgent('session-sub', { origin: 'subagent' })
  const ctx = makeHarness({ agents: [sub] })
  await ctx.commands.execute(sub, '/qnaire on', [], new AbortController().signal)
  assert.equal(stateOf(ctx, sub), '')
})

test('custom prompt replaces the built-in section text', async () => {
  const a = makeAgent('session-custom')
  const ctx = makeHarness({ agents: [a], config: { prompt: 'CUSTOM QUESTIONNAIRE RULES' } })
  assert.equal(stateOf(ctx, a), '')
  await ctx.commands.execute(a, '/qnaire on', [], new AbortController().signal)
  assert.equal(stateOf(ctx, a), 'CUSTOM QUESTIONNAIRE RULES')
})

test('web state/toggle routes share the command state and validate input', async () => {
  const a = makeAgent('session-web')
  const ctx = makeHarness({ agents: [a] })
  const stateRoute = ctx.routes.get(STATE_ROUTE)
  const toggleRoute = ctx.routes.get(TOGGLE_ROUTE)
  assert.ok(stateRoute && toggleRoute)
  assert.equal(stateRoute.kind, 'exact')
  assert.equal(toggleRoute.kind, 'exact')
  assert.equal(stateRoute.auth, undefined, 'uses the Host default (authenticated)')
  assert.equal(toggleRoute.auth, undefined)

  let res = await callRoute(stateRoute, { sessionId: a.id })
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { ok: true, on: false })

  res = await callRoute(toggleRoute, { sessionId: a.id, on: true })
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { ok: true, on: true })
  assert.match(stateOf(ctx, a), /Prompt questionnaire mode/)

  res = await callRoute(stateRoute, { sessionId: a.id })
  assert.deepEqual(res.body, { ok: true, on: true })

  // Missing `on` means flip.
  res = await callRoute(toggleRoute, { sessionId: a.id })
  assert.deepEqual(res.body, { ok: true, on: false })
  assert.equal(stateOf(ctx, a), '')

  // Only this session's state changed.
  const b = makeAgent('session-other')
  ctx.agentMap.set(b.id, b)
  res = await callRoute(stateRoute, { sessionId: b.id })
  assert.deepEqual(res.body, { ok: true, on: false })

  res = await callRoute(stateRoute, { sessionId: 'unknown-session' })
  assert.deepEqual(res.body, { ok: true, on: false })

  res = await callRoute(toggleRoute, { sessionId: a.id, on: 'yes' })
  assert.equal(res.status, 400)
  assert.equal(res.body.ok, false)
  assert.equal(res.body.error, 'invalid-on')

  res = await callRoute(stateRoute, { sessionId: '' })
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'invalid-session-id')

  res = await callRoute(toggleRoute, undefined, 'GET')
  assert.equal(res.status, 405)
  assert.equal(res.body.error, 'method-not-allowed')

  res = await callRoute(stateRoute, undefined, 'POST', '{')
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'bad-request')

  res = await callRoute(stateRoute, undefined, 'POST', '')
  assert.equal(res.status, 400)
  assert.equal(res.body.error, 'invalid-session-id')
})

test('a choice made on a blank draft becomes durable when its Agent is created', async () => {
  const ctx = makeHarness({ agents: [] })
  const toggleRoute = ctx.routes.get(TOGGLE_ROUTE)
  const stateRoute = ctx.routes.get(STATE_ROUTE)
  const blank = makeAgent('session-blank')

  let res = await callRoute(toggleRoute, { sessionId: blank.id, on: true })
  assert.deepEqual(res.body, { ok: true, on: true })
  res = await callRoute(stateRoute, { sessionId: blank.id })
  assert.deepEqual(res.body, { ok: true, on: true })

  ctx.agentMap.set(blank.id, blank)
  ctx.emit('agent/created', { agent: blank })
  await flush()
  await flush()

  const runs = blank.events.filter(event => event.type === 'command/run')
  assert.equal(runs.length, 1)
  assert.equal(runs[0].data.name, COMMAND_NAME)
  assert.equal(runs[0].data.args.trim(), 'on')
  assert.match(stateOf(ctx, blank), /Prompt questionnaire mode/)
  res = await callRoute(stateRoute, { sessionId: blank.id })
  assert.deepEqual(res.body, { ok: true, on: true })
})

test('toggling a blank draft twice before it starts flips it back cleanly', async () => {
  const ctx = makeHarness({ agents: [] })
  const toggleRoute = ctx.routes.get(TOGGLE_ROUTE)
  const blank = makeAgent('session-blank-2')

  let res = await callRoute(toggleRoute, { sessionId: blank.id, on: true })
  assert.equal(res.body.on, true)
  res = await callRoute(toggleRoute, { sessionId: blank.id })
  assert.deepEqual(res.body, { ok: true, on: false })

  ctx.agentMap.set(blank.id, blank)
  ctx.emit('agent/created', { agent: blank })
  await flush()
  await flush()

  // The pending value already matches the log's default (off), so no command
  // is needed and the policy stays off.
  assert.equal(blank.events.filter(event => event.type === 'command/run').length, 0)
  assert.equal(stateOf(ctx, blank), '')
  res = await callRoute(ctx.routes.get(STATE_ROUTE), { sessionId: blank.id })
  assert.deepEqual(res.body, { ok: true, on: false })
})

test('plugin unload releases the routes and sections it registered', async () => {
  const a = makeAgent('session-dispose')
  const ctx = makeHarness({ agents: [a] })
  await ctx.commands.execute(a, '/qnaire on', [], new AbortController().signal)
  assert.equal(ctx.routes.size, 2)
  assert.equal(ctx.sections.length, 1)
  ctx.dispose()
  // The outer effect disposes the child (web routes) effect first or last;
  // find and call any remaining disposer that was stored through inject.
  for (const disposer of [...ctx.effects]) {
    if (typeof disposer === 'function') disposer()
  }
  assert.equal(ctx.routes.size, 0)
  assert.equal(ctx.sections.length, 0)
})

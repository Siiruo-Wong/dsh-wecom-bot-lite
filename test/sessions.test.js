/**
 * SessionManager 的配置生效行为测试。
 *
 * 覆盖三类字段的真实语义:
 * - provider/model/maxTokens:释放句柄后,下一条消息 resume 必须带上新值;
 * - workspace/sessionIdPrefix:换会话(下一条消息换成新 sessionId);
 * - maxQueueDepth 等运行时字段:保存后立刻按新值判定。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionManager } from '../src/sessions.js'

/** 静默 logger。 */
const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
}

/**
 * 造一个假 ctx:只提供 agents,事件订阅返回空 disposer。
 * @param {object} agents - 假 agents 服务
 * @returns {object} ctx
 */
function makeCtx(agents) {
  return {
    get: (name) => (name === 'agents' ? agents : undefined),
    on: () => () => {},
  }
}

/**
 * 造一个假 agents 服务,记录每次 create/resume 及其句柄释放情况。
 * @returns {{ api: object, calls: object[] }} 服务与调用记录
 */
function makeAgents() {
  const registry = new Map()
  const persisted = new Set()
  const calls = []

  const publish = (sessionId, agentOptions) => {
    const agent = {
      id: sessionId,
      session: { id: sessionId },
      options: agentOptions,
      followup() {},
      cancel() {},
    }
    registry.set(sessionId, agent)
    const handle = {
      agent,
      disposed: false,
      async dispose() {
        handle.disposed = true
        if (registry.get(sessionId) === agent) registry.delete(sessionId)
      },
    }
    return handle
  }

  const api = {
    get: (id) => registry.get(id),
    async create(options) {
      persisted.add(options.sessionId)
      const handle = publish(options.sessionId, options.agentOptions)
      calls.push({ kind: 'create', opts: options, handle })
      return handle
    },
    async resume(options) {
      if (!persisted.has(options.resumeSessionId)) throw new Error('session not found')
      const handle = publish(options.resumeSessionId, options.agentOptions)
      calls.push({ kind: 'resume', opts: options, handle })
      return handle
    },
  }
  return { api, calls }
}

/** 一份插件配置。 */
function makeConfig(overrides = {}) {
  return {
    provider: 'bilibili-deepseek',
    model: 'deepseek-v4-flash',
    maxTokens: 0,
    workspace: '/tmp/a',
    taskPrefix: '',
    inputLimitChars: 4000,
    maxQueueDepth: 3,
    promptTimeoutMs: 1_000_000,
    sessionIdPrefix: 'wecom-lite',
    ...overrides,
  }
}

/**
 * 造一条空闲会话运行态。
 * @param {string} sessionId - 会话 id
 * @param {string} token - 会话号
 * @returns {object} state
 */
function makeState(sessionId, token) {
  return {
    sessionId,
    token,
    agent: undefined,
    handle: undefined,
    queue: [],
    busy: false,
    current: null,
    events: [],
    timer: null,
    heartbeat: null,
    finishing: false,
    timedOut: false,
  }
}

/**
 * 把手工造出来的 state 登记进管理器(evictAll/rotateAll 走的是 mgr.states)。
 * @param {SessionManager} mgr - 管理器
 * @param {object} state - 会话运行态
 * @returns {object} 同一个 state
 */
function track(mgr, state) {
  mgr.states.set(state.sessionId, state)
  return state
}

/** 让 void 的异步清理跑完。 */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

test('复用活 agent;改模型后 evict 再 resume 带新模型', async () => {
  const { api, calls } = makeAgents()
  const mgr = new SessionManager(makeCtx(api), makeConfig(), logger, {
    sendFinal() {},
    sendProgress() {},
  })
  const state = track(mgr, makeState('wecom-lite:1', '1'))

  const first = await mgr.ensureAgent(state)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'create')
  assert.equal(calls[0].opts.agentOptions.model, 'deepseek-v4-flash')

  const again = await mgr.ensureAgent(state)
  assert.equal(again, first, '同一会话必须复用活 agent')
  assert.equal(calls.length, 1, '复用时不能重复建会话')

  mgr.setConfig(makeConfig({ model: 'deepseek-v4.1-flash' }))
  await mgr.evictAll()
  assert.equal(calls[0].handle.disposed, true, '改模型必须释放旧句柄')

  await mgr.ensureAgent(state)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].kind, 'resume', '释放后应 resume 而不是新建,保留上下文')
  assert.equal(calls[1].opts.agentOptions.model, 'deepseek-v4.1-flash')
  assert.equal(calls[1].opts.agentOptions.provider, 'bilibili-deepseek')
})

test('maxTokens 变化同样会带进 resume 的 agentOptions', async () => {
  const { api, calls } = makeAgents()
  const mgr = new SessionManager(makeCtx(api), makeConfig(), logger, {
    sendFinal() {},
    sendProgress() {},
  })
  const state = track(mgr, makeState('wecom-lite:2', '2'))
  await mgr.ensureAgent(state)

  mgr.setConfig(makeConfig({ maxTokens: 102_400 }))
  await mgr.evictAll()
  await mgr.ensureAgent(state)

  assert.equal(calls.at(-1).opts.agentOptions.maxTokens, 102_400)
})

test('跑轮中的会话不会被中途释放,收尾后才释放', async () => {
  const { api, calls } = makeAgents()
  const mgr = new SessionManager(makeCtx(api), makeConfig(), logger, {
    sendFinal() {},
    sendProgress() {},
  })
  const state = track(mgr, makeState('wecom-lite:3', '3'))
  await mgr.ensureAgent(state)

  state.busy = true
  await mgr.evictAll()
  assert.equal(calls[0].handle.disposed, false, '忙时不能拆会话')

  state.busy = false
  mgr.applyPendingReset(state)
  await tick()
  assert.equal(calls[0].handle.disposed, true, '收尾后必须释放')
})

test('rotateAll 丢弃空闲会话,忙的等队列跑完再丢弃', async () => {
  const { api, calls } = makeAgents()
  const mgr = new SessionManager(makeCtx(api), makeConfig(), logger, {
    sendFinal() {},
    sendProgress() {},
  })
  const idle = track(mgr, makeState('wecom-lite:4', '4'))
  const busy = track(mgr, makeState('wecom-lite:5', '5'))
  await mgr.ensureAgent(idle)
  await mgr.ensureAgent(busy)
  busy.busy = true
  busy.queue.push({ id: 'q', text: 'x', target: { reqId: 'r' } })

  await mgr.rotateAll()
  assert.equal(mgr.states.has('wecom-lite:4'), false, '空闲会话应被丢掉')
  assert.equal(mgr.states.has('wecom-lite:5'), true, '忙会话先留着')
  assert.equal(busy.rotatePending, true)

  busy.busy = false
  busy.queue.length = 0
  mgr.applyPendingReset(busy)
  await tick()
  assert.equal(mgr.states.has('wecom-lite:5'), false, '跑完后应丢弃')
  assert.equal(calls[1].handle.disposed, true)
})

test('maxQueueDepth 改小后立即按新值限流', async () => {
  const { api } = makeAgents()
  const mgr = new SessionManager(makeCtx(api), makeConfig({ maxQueueDepth: 3 }), logger, {
    sendFinal(target, text) {
      replies.push(text)
    },
    sendProgress() {},
  })
  const replies = []
  // 跳过真实 agent 驱动:只要 pump 占住 busy 即可
  mgr.ensureAgent = async (state) => {
    state.agent = { id: state.sessionId, followup() {}, cancel() {} }
    return state.agent
  }

  mgr.enqueue('1', 'first', { reqId: 'r1' })
  await tick()
  mgr.enqueue('1', 'second', { reqId: 'r2' })
  assert.equal(mgr.states.get('wecom-lite:1').queue.length, 1)

  mgr.setConfig(makeConfig({ maxQueueDepth: 1 }))
  mgr.enqueue('1', 'third', { reqId: 'r3' })
  assert.match(replies.at(-1), /消息太多/)
})

test('sessionIdPrefix 变更后,下一条消息用新前缀', async () => {
  const { api } = makeAgents()
  const mgr = new SessionManager(makeCtx(api), makeConfig({ maxQueueDepth: 3 }), logger, {
    sendFinal() {},
    sendProgress() {},
  })
  mgr.ensureAgent = async (state) => {
    state.agent = { id: state.sessionId, followup() {}, cancel() {} }
    return state.agent
  }

  mgr.setConfig(makeConfig({ sessionIdPrefix: 'wecom-lite2' }))
  mgr.enqueue('9', 'hi', { reqId: 'r' })
  await tick()
  assert.equal(mgr.states.has('wecom-lite2:9'), true)
})

/**
 * 配置生效语义的单元测试(node --test)。
 *
 * 目标:把"保存之后哪些字段要换 agent、哪些要换会话、哪些就地生效"钉死,
 * 避免以后又出现"改了配置重启还是旧值"。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  AGENT_KEYS,
  SESSION_KEYS,
  anyChanged,
  planConfigUpdate,
} from '../src/config.js'

/** 一份完整快照,便于按字段覆盖。 */
function base() {
  return {
    botId: 'bot-1',
    botSecret: 'secret-1',
    provider: 'bilibili-deepseek',
    model: 'deepseek-v4-flash',
    workspace: '/tmp/a',
    maxTokens: 0,
    taskPrefix: 'p',
    scene: undefined,
    wsUrl: 'wss://openws.work.weixin.qq.com',
    heartbeatIntervalMs: 30_000,
    reconnectBaseDelayMs: 1_000,
    maxReconnectAttempts: 999_999,
    maxAuthFailureAttempts: 5,
    requestTimeoutMs: 10_000,
    thinkingHint: '思考中',
    inputLimitChars: 4000,
    replyLimitBytes: 16_000,
    maxQueueDepth: 3,
    promptTimeoutMs: 1_800_000,
    sessionIdPrefix: 'wecom-lite',
    ignoreNonText: true,
  }
}

test('没有任何变化时不触发任何动作', () => {
  const prev = base()
  const plan = planConfigUpdate(prev, { ...prev })
  assert.deepEqual(plan, { rebuildConnection: false, evictAgents: false, rotateSessions: false })
})

test('模型变化:释放 agent,但不重建连接、不换会话', () => {
  const prev = base()
  const plan = planConfigUpdate(prev, { ...prev, model: 'deepseek-v4.1-flash' })
  assert.equal(plan.evictAgents, true)
  assert.equal(plan.rebuildConnection, false)
  assert.equal(plan.rotateSessions, false)
})

test('provider / maxTokens 变化同样只释放 agent', () => {
  const prev = base()
  for (const patch of [{ provider: 'kimi-coding' }, { maxTokens: 102_400 }]) {
    const plan = planConfigUpdate(prev, { ...prev, ...patch })
    assert.equal(plan.evictAgents, true, JSON.stringify(patch))
    assert.equal(plan.rotateSessions, false, JSON.stringify(patch))
  }
})

test('workspace / sessionIdPrefix 变化:换会话(隐含释放 agent)', () => {
  const prev = base()
  for (const patch of [{ workspace: '/tmp/b' }, { sessionIdPrefix: 'wecom-lite2' }]) {
    const plan = planConfigUpdate(prev, { ...prev, ...patch })
    assert.equal(plan.rotateSessions, true, JSON.stringify(patch))
    assert.equal(plan.evictAgents, false, '换会话已经包含释放 agent')
    assert.equal(plan.rebuildConnection, false, JSON.stringify(patch))
  }
})

test('botId 变化:重建连接 + 换会话', () => {
  const prev = base()
  const plan = planConfigUpdate(prev, { ...prev, botId: 'bot-2' })
  assert.equal(plan.rebuildConnection, true)
  assert.equal(plan.rotateSessions, true)
})

test('凭据 / 连接参数变化:只重建连接', () => {
  const prev = base()
  for (const patch of [
    { botSecret: 'secret-2' },
    { wsUrl: 'wss://example.invalid' },
    { heartbeatIntervalMs: 15_000 },
    { maxReconnectAttempts: 3 },
    { requestTimeoutMs: 5_000 },
  ]) {
    const plan = planConfigUpdate(prev, { ...prev, ...patch })
    assert.equal(plan.rebuildConnection, true, JSON.stringify(patch))
    assert.equal(plan.evictAgents, false, JSON.stringify(patch))
    assert.equal(plan.rotateSessions, false, JSON.stringify(patch))
  }
})

test('运行时字段本来就就地生效:不触发任何重建', () => {
  const prev = base()
  for (const patch of [
    { taskPrefix: 'q' },
    { inputLimitChars: 500 },
    { replyLimitBytes: 8_000 },
    { maxQueueDepth: 1 },
    { promptTimeoutMs: 60_000 },
    { thinkingHint: '稍等' },
    { ignoreNonText: false },
  ]) {
    const plan = planConfigUpdate(prev, { ...prev, ...patch })
    assert.deepEqual(plan, { rebuildConnection: false, evictAgents: false, rotateSessions: false }, JSON.stringify(patch))
  }
})

test('anyChanged 用 Object.is 比较,0 与空串算变化', () => {
  assert.equal(anyChanged({ a: 0 }, { a: '' }, ['a']), true)
  assert.equal(anyChanged({ a: 0 }, { a: -0 }, ['a']), true, 'Object.is 认为 0 与 -0 不同')
  assert.equal(anyChanged({ a: undefined }, {}, ['a']), false)
  assert.deepEqual(AGENT_KEYS, ['provider', 'model', 'maxTokens'])
  assert.deepEqual(SESSION_KEYS, ['workspace', 'sessionIdPrefix', 'botId'])
})

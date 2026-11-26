/**
 * LongConn 的"保存即生效"测试。
 *
 * 这三个字段以前缓存在构造函数里的 cfg 快照上,改完要等重建长连接(甚至重启)
 * 才生效;现在它们从 getter 实时读取,下一个消息立刻用新值。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { LongConn } from '../src/longconn.js'

/** 静默 logger。 */
const logger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
}

/**
 * 一份长连接配置。
 * @param {object} [overrides] - 覆盖字段
 * @returns {object} 配置
 */
function makeConfig(overrides = {}) {
  return {
    botId: 'bot',
    botSecret: 'secret',
    scene: undefined,
    wsUrl: 'wss://example.invalid',
    heartbeatIntervalMs: 30_000,
    reconnectBaseDelayMs: 1_000,
    maxReconnectAttempts: 1,
    maxAuthFailureAttempts: 1,
    requestTimeoutMs: 1_000,
    thinkingHint: '思考中',
    replyLimitBytes: 16_000,
    ignoreNonText: true,
    ...overrides,
  }
}

/**
 * 造一条不联网的长连接:client.replyStream 换成记录器。
 * @param {object} cfg - 配置对象(测试中可变)
 * @returns {{ conn: LongConn, sent: object[], received: object[] }} 连接与记录
 */
function makeConn(cfg) {
  const sent = []
  const received = []
  const conn = new LongConn(() => cfg, logger, {
    onText: (event) => received.push(event),
  })
  conn.client.replyStream = async (headers, streamId, content, finish) => {
    sent.push({ headers, streamId, content, finish })
  }
  conn.client.disconnect = () => {}
  return { conn, sent, received }
}

test('replyLimitBytes 改小后,下一条回复立刻按新上限截断', async () => {
  const cfg = makeConfig({ replyLimitBytes: 16_000 })
  const { conn, sent } = makeConn(cfg)

  cfg.replyLimitBytes = 3_000
  await conn.sendFinal({ reqId: 'r1' }, 'x'.repeat(8_000))

  assert.equal(sent.length, 1)
  assert.ok(Buffer.byteLength(sent[0].content) <= 3_000, '回复必须被截到新上限内')
  assert.equal(sent[0].finish, true)
})

test('thinkingHint 改文案后,下一个消息立刻用新占位文案', () => {
  const cfg = makeConfig({ thinkingHint: '旧的思考中' })
  const { conn, sent, received } = makeConn(cfg)

  cfg.thinkingHint = '🤔 新的提示'
  conn.onTextFrame({ headers: { req_id: 'r2' }, body: { text: { content: '你好' }, from: { userid: 'u1' } } })

  assert.equal(sent.at(-1).content, '🤔 新的提示')
  assert.equal(sent.at(-1).finish, false)
  assert.equal(received.at(-1).text, '你好')
  assert.equal(received.at(-1).conversationKey, 'user:u1')
})

test('thinkingHint 清空后不再发占位消息', () => {
  const cfg = makeConfig({ thinkingHint: '占位' })
  const { conn, sent } = makeConn(cfg)

  cfg.thinkingHint = ''
  conn.onTextFrame({ headers: { req_id: 'r3' }, body: { text: { content: 'hi' }, from: { userid: 'u1' } } })

  assert.equal(sent.length, 0, '空文案表示关闭占位')
})

test('ignoreNonText 翻转后立刻生效', () => {
  const cfg = makeConfig({ ignoreNonText: true })
  const { conn, sent } = makeConn(cfg)

  conn.onNonTextFrame('message.image', { headers: { req_id: 'r4' } })
  assert.equal(sent.length, 0, '默认静默忽略')

  cfg.ignoreNonText = false
  conn.onNonTextFrame('message.image', { headers: { req_id: 'r5' } })
  assert.equal(sent.length, 1)
  assert.match(sent[0].content, /仅支持文本/)
  assert.equal(sent[0].finish, true)
})

test('回复超长时带上截断标记', async () => {
  const cfg = makeConfig({ replyLimitBytes: 200 })
  const { conn, sent } = makeConn(cfg)

  await conn.sendFinal({ reqId: 'r6' }, '中'.repeat(500))
  const body = sent[0].content
  assert.ok(Buffer.byteLength(body) <= 200)
  assert.match(body, /内容过长已截断/)
})

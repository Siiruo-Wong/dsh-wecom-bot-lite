/**
 * 端到端(进程内)回归测试:真实 index.js + sessions.js + longconn.js,
 * 只把 cordis / schemastery / 企微 SDK 换成桩。
 *
 * 覆盖用户报的问题:"改模型保存/重启后还是旧模型",以及其他参数:
 * - provider/model/maxTokens 保存后,下一条消息 resume 必须带新值;
 * - workspace 保存后,下一条消息换新会话(headless 下验证 cwd);
 * - thinkingHint / replyLimitBytes 保存后立刻生效,不需要重连;
 * - 凭据变化仍然重建长连接。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { register } from 'node:module'

process.env.DSH_HOME = mkdtempSync(join(tmpdir(), 'wecom-lite-e2e-'))
register('./loader.mjs', import.meta.url)

const { WecomBotLite } = await import('../src/index.js')

/** 让若干层 void 异步跑完。 */
async function settle() {
  for (let i = 0; i < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * 假 agents 服务:create 记入持久化,resume 只命中已持久化的 id。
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
      /** 收到的用户消息 */
      messages: [],
      followup(message) {
        agent.messages.push(message)
      },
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

/**
 * 假宿主上下文:事件总线 + 服务查询 + effect/inject 直通。
 * @param {object} agents - 假 agents 服务
 * @returns {object} ctx
 */
function makeCtx(agents, extra = {}) {
  const listeners = new Map()
  const settings = { describe: () => [] }
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    settings,
    get(name) {
      if (name === 'agents') return agents
      if (name === 'settings') return settings
      return extra[name]
    },
    on(event, fn) {
      const set = listeners.get(event) ?? new Set()
      set.add(fn)
      listeners.set(event, set)
      return () => set.delete(fn)
    },
    emit(event, ...args) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
    },
    effect(fn) {
      fn()
      return () => {}
    },
    inject(_deps, callback) {
      callback(this)
    },
  }
}

/** 一份插件配置。 */
function makeConfig() {
  return {
    botId: 'bot-1',
    botSecret: 'secret-1',
    provider: 'bilibili-deepseek',
    model: 'deepseek-v4-flash',
    workspace: '/tmp/ws-a',
    maxTokens: 0,
    taskPrefix: '',
    thinkingHint: '旧提示',
    replyLimitBytes: 16_000,
    ignoreNonText: true,
  }
}

/**
 * 跑完一轮:发消息 → 等 agent 建好 → 模拟回到 idle(触发回复)。
 * @param {WecomBotLite} plugin - 插件实例
 * @param {object} ctx - 宿主上下文
 * @param {object} calls - agents 调用记录
 * @param {string} text - 消息
 * @param {string} reqId - 请求 id
 * @returns {Promise<object>} 本轮使用的 handle
 */
async function runTurn(plugin, ctx, calls, text, reqId) {
  plugin.handleText('user:u1', text, { reqId })
  await settle()
  const handle = calls.at(-1).handle
  ctx.emit('agent/status', { agent: handle.agent, status: 'idle' })
  await settle()
  return handle
}

test('改模型保存后,下一条消息 resume 带新模型(用户报的那个 bug)', async () => {
  const { api, calls } = makeAgents()
  const ctx = makeCtx(api)
  const cfg = makeConfig()
  const plugin = new WecomBotLite(ctx, cfg)
  plugin.start()

  await runTurn(plugin, ctx, calls, '第一条', 'r1')
  assert.equal(calls[0].kind, 'create')
  assert.equal(calls[0].opts.agentOptions.model, 'deepseek-v4-flash')

  // 模拟设置页保存
  cfg.model = 'deepseek-v4.1-flash'
  cfg.maxTokens = 102_400
  ctx.emit('loader/volatile-update', [['model'], ['maxTokens']])
  await settle()
  assert.equal(calls[0].handle.disposed, true, '保存模型后必须释放旧 agent')

  await runTurn(plugin, ctx, calls, '第二条', 'r2')
  const latest = calls.at(-1)
  assert.equal(latest.kind, 'resume', '应 resume 旧会话,保留上下文')
  assert.equal(latest.opts.agentOptions.model, 'deepseek-v4.1-flash')
  assert.equal(latest.opts.agentOptions.maxTokens, 102_400)
})

test('改工作目录保存后,下一条消息换新会话(新 cwd 才可能生效)', async () => {
  const { api, calls } = makeAgents()
  const ctx = makeCtx(api)
  const cfg = makeConfig()
  const plugin = new WecomBotLite(ctx, cfg)
  plugin.start()

  await runTurn(plugin, ctx, calls, '旧工作区', 'r1')
  assert.equal(calls[0].opts.meta.cwd, '/tmp/ws-a')

  cfg.workspace = '/tmp/ws-b'
  ctx.emit('loader/volatile-update', [['workspace']])
  await settle()
  assert.equal(calls[0].handle.disposed, true, '换会话必须释放旧 agent')

  await runTurn(plugin, ctx, calls, '新工作区', 'r2')
  const latest = calls.at(-1)
  assert.equal(latest.kind, 'create', '新工作目录要开新会话,不能 resume 旧 cwd')
  assert.equal(latest.opts.meta.cwd, '/tmp/ws-b')
  assert.equal(latest.opts.sessionId, 'wecom-lite:2', '会话号应轮换')
})

test('thinkingHint 保存后立即生效,不重建长连接', async () => {
  const { api, calls } = makeAgents()
  const ctx = makeCtx(api)
  const cfg = makeConfig()
  const plugin = new WecomBotLite(ctx, cfg)
  plugin.start()

  const client = plugin.conn.client
  cfg.thinkingHint = '新提示'
  ctx.emit('loader/volatile-update', [['thinkingHint']])
  await settle()

  client.handlers.get('message.text')({
    headers: { req_id: 'r9' },
    body: { text: { content: '你好' }, from: { userid: 'u1' } },
  })
  await settle()

  assert.equal(client.sent[0].content, '新提示')
  assert.equal(client.sent[0].finish, false)
  assert.equal(plugin.conn.client, client, '改占位文案不应重建连接')
})

test('凭据变化仍然重建长连接', async () => {
  const { api } = makeAgents()
  const ctx = makeCtx(api)
  const cfg = makeConfig()
  const plugin = new WecomBotLite(ctx, cfg)
  plugin.start()

  const before = plugin.conn
  cfg.botSecret = 'secret-2'
  ctx.emit('loader/volatile-update', [['botSecret']])
  await settle()

  assert.notEqual(plugin.conn, before, '必须换新连接')
  assert.equal(plugin.conn.client.options.secret, 'secret-2')
  assert.equal(before.started, false, '旧连接要关掉')
})

test('清空凭据后停止长连接', async () => {
  const { api } = makeAgents()
  const ctx = makeCtx(api)
  const cfg = makeConfig()
  const plugin = new WecomBotLite(ctx, cfg)
  plugin.start()

  cfg.botSecret = ''
  ctx.emit('loader/volatile-update', [['botSecret']])
  await settle()

  assert.equal(plugin.conn, undefined)
})

test('保存无关字段(前缀/占位文案)不重建 agent', async () => {
  const { api, calls } = makeAgents()
  const ctx = makeCtx(api)
  const cfg = makeConfig()
  const plugin = new WecomBotLite(ctx, cfg)
  plugin.start()

  await runTurn(plugin, ctx, calls, '第一条', 'r1')
  const created = calls.length

  cfg.taskPrefix = '角色设定'
  cfg.thinkingHint = '再想想'
  ctx.emit('loader/volatile-update', [['taskPrefix'], ['thinkingHint']])
  await settle()

  assert.equal(calls[0].handle.disposed, false, '无关字段不应释放 agent')
  assert.equal(calls.length, created, '无关字段不应重建 agent')
})

test('同一个模型重复保存是幂等的,不会反复重建', async () => {
  const { api, calls } = makeAgents()
  const ctx = makeCtx(api)
  const cfg = makeConfig()
  const plugin = new WecomBotLite(ctx, cfg)
  plugin.start()

  await runTurn(plugin, ctx, calls, '第一条', 'r1')
  cfg.model = 'deepseek-v4-flash'
  ctx.emit('loader/volatile-update', [['model']])
  await settle()

  assert.equal(calls[0].handle.disposed, false)
  assert.equal(calls.length, 1)
})

test('跑轮中保存模型:不打断本轮,收尾后新消息才换模型', async () => {
  const { api, calls } = makeAgents()
  const ctx = makeCtx(api)
  const cfg = makeConfig()
  const plugin = new WecomBotLite(ctx, cfg)
  plugin.start()

  plugin.handleText('user:u1', '长任务', { reqId: 'r1' })
  await settle()
  assert.equal(calls.length, 1)

  cfg.model = 'deepseek-v4.1-flash'
  ctx.emit('loader/volatile-update', [['model']])
  await settle()
  assert.equal(calls[0].handle.disposed, false, '跑轮中不能拆 agent')

  ctx.emit('agent/status', { agent: calls[0].handle.agent, status: 'idle' })
  await settle()

  plugin.handleText('user:u1', '下一条', { reqId: 'r2' })
  await settle()
  assert.equal(calls.at(-1).kind, 'resume')
  assert.equal(calls.at(-1).opts.agentOptions.model, 'deepseek-v4.1-flash')
})

/**
 * 假附件服务:记录每次入库的图片并返回引用。
 * @returns {object} 附件服务
 */
function makeAttachments() {
  const saved = []
  return {
    saved,
    async saveImages(inputs) {
      return inputs.map((input, index) => {
        const ref = {
          attachmentId: `att-${saved.length + index}`,
          mediaType: input.mediaType,
          bytes: input.data.length,
          width: 1,
          height: 1,
          name: input.name,
        }
        saved.push({ input, ref })
        return ref
      })
    },
  }
}

/**
 * 假 llm 服务:只回答模型接受哪些模态。
 * @param {string[]} modalities - 输入模态
 * @returns {object} llm 服务
 */
function makeLlm(modalities) {
  const llm = {
    modalities,
    calls: 0,
    async resolveModelInfo() {
      llm.calls += 1
      return { inputModalities: llm.modalities }
    },
  }
  return llm
}

test('图片消息:下载解密后作为附件送进会话', async () => {
  const { api, calls } = makeAgents()
  const attachments = makeAttachments()
  const llm = makeLlm(['text', 'image'])
  const ctx = makeCtx(api, { attachments, llm })
  const cfg = makeConfig()
  const plugin = new WecomBotLite(ctx, cfg)
  plugin.start()

  plugin.conn.client.handlers.get('message.image')({
    headers: { req_id: 'r-img' },
    body: { msgtype: 'image', from: { userid: 'u1' }, image: { url: 'https://example.test/a.jpg', aeskey: 'key-1' } },
  })
  await settle()

  assert.deepEqual(plugin.conn.client.downloads, [{ url: 'https://example.test/a.jpg', aesKey: 'key-1' }])
  assert.equal(attachments.saved.length, 1)
  assert.equal(attachments.saved[0].input.mediaType, 'image/png', '按魔数识别格式,不信扩展名')

  const agent = calls.at(-1).handle.agent
  const message = agent.messages.at(-1)
  assert.deepEqual(message.content[0], { type: 'text', text: '（用户发来一张图片，请结合图片内容回答。）' })
  assert.equal(message.content[1].type, 'image')
  assert.equal(message.content[1].attachment.attachmentId, 'att-0')
})

test('图文混排:文字当正文,图片作为附件', async () => {
  const { api, calls } = makeAgents()
  const attachments = makeAttachments()
  const llm = makeLlm(['text', 'image'])
  const ctx = makeCtx(api, { attachments, llm })
  const plugin = new WecomBotLite(ctx, makeConfig())
  plugin.start()

  plugin.conn.client.handlers.get('message.mixed')({
    headers: { req_id: 'r-mix' },
    body: {
      msgtype: 'mixed',
      from: { userid: 'u1' },
      mixed: {
        msg_item: [
          { msgtype: 'text', text: { content: '这张图里是什么' } },
          { msgtype: 'image', image: { url: 'https://example.test/b.png', aeskey: 'key-2' } },
        ],
      },
    },
  })
  await settle()

  const agent = calls.at(-1).handle.agent
  const message = agent.messages.at(-1)
  assert.deepEqual(message.content[0], { type: 'text', text: '这张图里是什么' })
  assert.equal(message.content[1].type, 'image')
})

test('模型不吃图片时直接回提示,不再没反应', async () => {
  const { api, calls } = makeAgents()
  const attachments = makeAttachments()
  const llm = makeLlm(['text'])
  const ctx = makeCtx(api, { attachments, llm })
  const plugin = new WecomBotLite(ctx, makeConfig())
  plugin.start()

  plugin.conn.client.handlers.get('message.image')({
    headers: { req_id: 'r-noimg' },
    body: { msgtype: 'image', from: { userid: 'u1' }, image: { url: 'https://example.test/c.jpg', aeskey: 'key-3' } },
  })
  await settle()

  assert.equal(calls.length, 0, '不支持图片时不应拉起 agent')
  const last = plugin.conn.client.sent.at(-1)
  assert.equal(last.finish, true)
  assert.match(last.content, /只吃文字/)
  assert.match(last.content, /input: \[text, image\]/)
})

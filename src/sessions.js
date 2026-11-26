/**
 * 会话管理:一条企微会话(私聊用户 / 群)对应一条 dsh agent 会话。
 *
 * - 会话 id 用 `${sessionIdPrefix}:${conversationKey}`,持久化后重启可 resume 续上上下文;
 * - 每条会话一个 FIFO 队列 + 深度上限,同一会话串行、不同会话并行;
 * - 通过 `session/event` 收集本轮事件,`agent/status` 回到 idle 时收尾;
 * - 单轮超时只中止当轮(`agent.cancel`),不销毁会话、不丢上下文;
 * - 处理超过 7 分钟时自动发"仍在处理",维持企微回复窗口。
 */
import { randomUUID } from 'node:crypto'
import { errMessage } from './util.js'

/** 会话创建冲突特征(重启后同 id 再 create 会撞持久化日志) */
const SESSION_COLLISION_RE = /already exists|persisted log|id collision|does not match this live session|refusing to materialize/i

/** 开始发送"仍在处理"的时长 */
const HEARTBEAT_START_MS = 7 * 60_000
/** "仍在处理"的间隔 */
const HEARTBEAT_INTERVAL_MS = 150_000
/** 超过这个时长的心跳附上「回复 #N 继续」指引 */
const HEARTBEAT_WINDOW_HINT_MS = 10 * 60_000

/**
 * 构造一条用户消息(与 dsh-llm 的 UserMessage 形状一致)。
 * @param {string} text - 文本
 * @param {object[]} [images] - 图片附件引用(ImageAttachmentRef)
 * @returns {object} 消息
 */
export function buildUserMessage(text, images = []) {
  const content = []
  if (text) content.push({ type: 'text', text })
  for (const attachment of images) content.push({ type: 'image', attachment })
  if (content.length === 0) content.push({ type: 'text', text: '' })
  return {
    id: randomUUID(),
    role: 'user',
    content,
    source: { kind: 'user' },
  }
}

/**
 * 从本轮事件里取最后一条 assistant 文本、结束原因与错误消息。
 * @param {Array<object>} events - session/event 事件列表
 * @returns {{ text: string, reason?: string, errorMessage?: string }} 提取结果
 */
export function lastAssistantText(events) {
  let text = ''
  let reason
  let errorMessage
  for (const event of events) {
    if (event?.type === 'turn/end') {
      reason = event.data?.reason?.kind
      const error = event.data?.reason?.error
      if (error && typeof error.message === 'string') errorMessage = error.message
      continue
    }
    if (event?.type !== 'assistant/message') continue
    const data = event.data
    const message = data && typeof data === 'object' && 'message' in data && data.message !== null && typeof data.message === 'object'
      ? data.message
      : data
    const content = message !== null && typeof message === 'object' && Array.isArray(message.content) ? message.content : []
    const parts = []
    for (const block of content) {
      if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
    if (parts.length > 0) text = parts.join('')
  }
  return { text, reason, errorMessage }
}

export class SessionManager {
  /**
   * @param {object} ctx - cordis 上下文(需含 agents 服务)
   * @param {object} cfg - 插件配置
   * @param {object} logger - logger
   * @param {{ sendFinal: Function, sendProgress: Function }} sender - 回复通道
   */
  constructor(ctx, cfg, logger, sender) {
    this.ctx = ctx
    this.cfg = cfg
    this.logger = logger
    this.sender = sender
    /** sessionId → 运行态 */
    this.states = new Map()
    /** 解析过的 agent 预设 */
    this.preset = null
    /** 所有会话都空闲时的回调(用于把"换会话"延迟到本轮收尾后) */
    this.onIdle = undefined
    this.disposers = [
      ctx.on('session/event', (session, event) => this.onSessionEvent(session, event)),
      ctx.on('agent/status', (payload) => this.onAgentStatus(payload)),
    ]
  }

  /**
   * 热更新运行配置（设置命名空间变更时调用）；只影响之后派发的消息。
   * @param {object} cfg - 新的插件配置
   */
  setConfig(cfg) {
    this.cfg = cfg
  }

  /** 清空内存中的会话运行态(不销毁 agent 句柄);bot 切换时使用。 */
  reset() {
    for (const state of this.states.values()) this.clearTimers(state)
    this.states.clear()
  }

  /** @returns {number} 正在跑轮的会话数 */
  busyCount() {
    let count = 0
    for (const state of this.states.values()) if (state.busy) count += 1
    return count
  }

  /**
   * 释放一条会话的 agent 句柄:下一轮会重新 resume/create,带上最新配置。
   * 不销毁会话日志,上下文仍在。
   * @param {object} state - 会话运行态
   */
  async disposeHandle(state) {
    const handle = state.handle
    const agent = state.agent
    state.handle = undefined
    state.agent = undefined
    try {
      if (handle !== undefined) await handle.dispose()
      else if (agent !== undefined && typeof agent.dispose === 'function') await agent.dispose()
    } catch (error) {
      this.logger.warn(`[wecom-bot-lite] 释放会话 ${state.sessionId} 的 agent 失败: ${errMessage(error)}`)
    }
  }

  /**
   * 释放所有空闲会话的 agent(忙的等本轮收尾后再释放),让配置变更在
   * 下一条消息上生效。agent 的 provider/model/maxTokens 只在这一刻之后重建。
   * @returns {Promise<Array<PromiseSettledResult<void>>>} 释放结果
   */
  evictAll() {
    const jobs = []
    for (const state of this.states.values()) {
      if (state.busy) {
        state.evictPending = true
        continue
      }
      jobs.push(this.disposeHandle(state))
    }
    return Promise.allSettled(jobs)
  }

  /**
   * 丢弃所有空闲会话(连同 agent 句柄),下一个消息按新会话 id 重建。
   * 用于 workspace / sessionIdPrefix / botId 这类固化在会话头里的配置。
   * 忙的会话标记 rotatePending,等本轮收尾再丢弃。
   * @returns {Promise<Array<PromiseSettledResult<void>>>} 释放结果
   */
  rotateAll() {
    const jobs = []
    for (const [id, state] of [...this.states]) {
      if (state.busy) {
        state.rotatePending = true
        continue
      }
      this.clearTimers(state)
      this.states.delete(id)
      jobs.push(this.disposeHandle(state))
    }
    return Promise.allSettled(jobs)
  }

  /** 释放监听与定时器。 */
  dispose() {
    for (const dispose of this.disposers.splice(0)) {
      try {
        dispose()
      } catch {
        /* ignore */
      }
    }
    for (const state of this.states.values()) {
      this.clearTimers(state)
    }
    this.states.clear()
  }

  /**
   * 入队一条用户消息并尝试派发。
   * @param {string} sessionToken - 会话号(同时用于拼 sessionId)
   * @param {string} text - 用户文本
   * @param {{ reqId: string }} target - 回复目标
   * @param {object[]} [images] - 图片附件引用
   */
  enqueue(sessionToken, text, target, images = []) {
    const sessionId = `${this.cfg.sessionIdPrefix}:${sessionToken}`
    let state = this.states.get(sessionId)
    if (!state) {
      state = {
        sessionId,
        token: sessionToken,
        agent: null,
        agentId: undefined,
        queue: [],
        busy: false,
        current: null,
        events: [],
        timer: null,
        heartbeat: null,
        finishing: false,
        timedOut: false,
      }
      this.states.set(sessionId, state)
    }
    if (state.queue.length >= this.cfg.maxQueueDepth) {
      void this.sender.sendFinal(target, `📎 会话 #${state.token}\n\n⚠️ 你的消息太多了，请等这轮跑完再发。`)
      return
    }
    state.queue.push({ id: randomUUID(), text, target, images })
    void this.pump(state)
  }

  /**
   * 派发队列里的下一条。
   * @param {object} state - 会话运行态
   */
  async pump(state) {
    if (state.busy) return
    const next = state.queue.shift()
    if (!next) return
    state.busy = true
    state.current = next
    state.events = []
    state.timedOut = false
    state.finishing = false
    state.turnStartedAt = Date.now()
    try {
      const agent = await this.ensureAgent(state)
      state.agent = agent
      agent.followup(buildUserMessage(next.text, next.images))
      state.timer = setTimeout(() => this.onTimeout(state), this.cfg.promptTimeoutMs)
      state.timer.unref?.()
      this.startHeartbeat(state)
    } catch (error) {
      this.logger.warn(`[wecom-bot-lite] 会话 ${state.sessionId} 派发失败: ${errMessage(error)}`)
      state.busy = false
      state.current = null
      state.agent = undefined
      state.handle = undefined
      void this.sender.sendFinal(next.target, `📎 会话 #${state.token}\n\n❌ 无法启动 dsh 会话：${errMessage(error)}`)
      void this.pump(state)
    }
  }

  /**
   * 拿到可用的 agent:优先复用活句柄 → 再 resume 持久化会话 → 最后新建。
   * @param {object} state - 会话运行态
   * @returns {Promise<object>} agent
   */
  async ensureAgent(state) {
    const agents = this.ctx.get('agents')
    if (agents === undefined) throw new Error('dsh agents 服务不可用')
    // 句柄还在、且仍登记在注册表里 → 直接复用(这是"改了模型不生效"的那条路径)
    if (state.agent && state.handle !== undefined && agents.get(state.agent.id) === state.agent) return state.agent

    state.agent = undefined
    state.handle = undefined
    const live = agents.get(state.sessionId)
    if (live) {
      // 外部已建、拿不到 disposer:只能直接复用;配置变更时由 evictAll 兜底
      state.agent = live
      return live
    }

    if (typeof agents.resume === 'function') {
      try {
        const handle = await agents.resume(await this.resumeOptions(state.sessionId))
        // 关键:resume 会把当前 provider/model/maxTokens 重新写进 request/header,
        // 所以只要句柄是新的,模型变更就真的生效了。
        this.adopt(state, handle)
        this.logger.info(`[wecom-bot-lite] 会话 ${state.sessionId} 已 resume 续接(model=${this.cfg.model || 'host-default'})`)
        return handle.agent
      } catch (error) {
        this.logger.debug(`[wecom-bot-lite] 会话 ${state.sessionId} resume 未命中: ${errMessage(error)}`)
      }
    }

    try {
      return this.adopt(state, await this.createAgent(state, state.sessionId)).agent
    } catch (error) {
      if (!SESSION_COLLISION_RE.test(errMessage(error))) throw error
      const alt = `${state.sessionId}#${Date.now().toString(36)}`
      this.logger.warn(`[wecom-bot-lite] 会话 ${state.sessionId} 创建冲突,改用 ${alt} 重试`)
      return this.adopt(state, await this.createAgent(state, alt)).agent
    }
  }

  /**
   * 记住 agent 句柄:只有句柄在手,配置变更时才能把它释放掉。
   * @param {object} state - 会话运行态
   * @param {{ agent: object, dispose: Function }} handle - agents.create/resume 返回句柄
   * @returns {object} 同一个句柄
   */
  adopt(state, handle) {
    state.handle = handle
    state.agent = handle.agent
    state.agentId = handle.agent.id
    this.setTitle(handle.agent, state.token)
    return handle
  }

  /**
   * 新建一条 agent 会话。
   * @param {object} state - 会话运行态
   * @param {string} sessionId - 会话 id
   * @returns {Promise<object>} agent 句柄(含 disposer)
   */
  async createAgent(state, sessionId) {
    const preset = await this.resolvePreset()
    const agents = this.ctx.get('agents')
    if (agents === undefined) throw new Error('dsh agents 服务不可用')
    return agents.create({
      sessionId,
      meta: { cwd: this.cfg.workspace, ...(preset.agentPreset ? { agentPreset: preset.agentPreset } : {}) },
      agentOptions: this.agentOptions(),
      ...(preset.setup ? { setup: preset.setup } : {}),
    })
  }

  /**
   * resume 参数:从持久化头部恢复 cwd/预设,这里只覆盖模型选择。
   * @param {string} sessionId - 会话 id
   * @returns {Promise<object>} resume 参数
   */
  async resumeOptions(sessionId) {
    const preset = await this.resolvePreset()
    return {
      resumeSessionId: sessionId,
      agentOptions: this.agentOptions(),
      ...(preset.setup ? { setup: preset.setup } : {}),
    }
  }

  /** @returns {object} agentOptions */
  agentOptions() {
    return {
      ...(this.cfg.provider ? { provider: this.cfg.provider } : {}),
      ...(this.cfg.model ? { model: this.cfg.model } : {}),
      ...(this.cfg.maxTokens ? { maxTokens: this.cfg.maxTokens } : {}),
    }
  }

  /**
   * 解析部署默认 agent 预设(与 GUI 会话一致的 persona/工具目录)。
   * 无预设服务时退化为无预设创建。
   * @returns {Promise<{ agentPreset?: string, setup?: Function }>} 预设
   */
  async resolvePreset() {
    if (this.preset) return this.preset
    const presets = this.ctx.get?.('agentPresets')
    if (!presets || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') {
      this.preset = {}
      return this.preset
    }
    try {
      const resolved = await presets.resolve(undefined)
      this.preset = {
        agentPreset: resolved.id,
        setup: async (agentCtx) => {
          await presets.mount(agentCtx, resolved.id)
        },
      }
    } catch (error) {
      this.logger.warn(`[wecom-bot-lite] agent 预设解析失败,按无预设创建: ${errMessage(error)}`)
      this.preset = {}
    }
    return this.preset
  }

  /**
   * 收集本轮事件。
   * @param {{ id?: string }} session - 会话
   * @param {object} event - 事件
   */
  onSessionEvent(session, event) {
    const id = typeof session?.id === 'string' ? session.id : ''
    if (!id) return
    const state = this.states.get(id)
    if (!state || !state.busy) return
    state.events.push(event)
    if (state.events.length > 1000) state.events.splice(0, state.events.length - 1000)
  }

  /**
   * agent 回到 idle:本轮结束,收尾并回复。
   * @param {{ agent?: object, status?: string }} payload - 状态负载
   */
  onAgentStatus(payload) {
    const id = payload?.agent?.session?.id ?? payload?.agent?.id
    if (!id || payload?.status !== 'idle') return
    const state = this.states.get(id)
    if (!state || !state.busy) return
    void this.finish(state)
  }

  /**
   * 收尾本轮:取最后一条 assistant 文本并回复。
   * @param {object} state - 会话运行态
   */
  async finish(state) {
    if (state.finishing) return
    state.finishing = true
    const prompt = state.current
    state.current = null
    state.busy = false
    this.clearTimers(state)
    const timedOut = state.timedOut
    state.timedOut = false
    if (!prompt) {
      // 空收尾也要把 finishing 复位,否则这条会话以后永远不会再 finish
      state.finishing = false
      this.applyPendingReset(state)
      void this.pump(state)
      if (this.busyCount() === 0) this.onIdle?.()
      return
    }

    const { text, reason, errorMessage } = lastAssistantText(state.events)
    const note = timedOut
      ? `\n\n(⏱️ 本轮超时已中止，会话上下文保留；回复 #${state.token} 继续即可)`
      : reason === 'error'
        ? `\n\n(⚠️ 本轮出错${errorMessage ? `：${errorMessage}` : ''})`
        : reason === 'max-tokens'
          ? '\n\n(⚠️ 已达输出上限，回复可能不完整)'
          : ''
    const body = text || '(模型没有返回文本)'
    try {
      await this.sender.sendFinal(prompt.target, `📎 会话 #${state.token}\n\n${body}${note}`)
    } catch (error) {
      this.logger.error(`[wecom-bot-lite] 回复发送失败: ${errMessage(error)}`)
    }
    state.finishing = false
    this.applyPendingReset(state)
    void this.pump(state)
    if (this.busyCount() === 0) this.onIdle?.()
  }

  /**
   * 本轮收尾后执行保存期间排队的"释放 agent / 换会话"。
   * 队列没跑完时保持 rotatePending,等全部消息跑完再换。
   * @param {object} state - 会话运行态
   */
  applyPendingReset(state) {
    if (state.rotatePending === true && state.queue.length === 0) {
      state.rotatePending = false
      this.clearTimers(state)
      this.states.delete(state.sessionId)
      void this.disposeHandle(state)
      return
    }
    if (state.evictPending === true) {
      state.evictPending = false
      void this.disposeHandle(state)
    }
  }

  /**
   * 单轮超时:中止当轮并收尾,会话保留。
   * @param {object} state - 会话运行态
   */
  onTimeout(state) {
    state.timer = null
    if (!state.busy || !state.current) return
    this.logger.warn(`[wecom-bot-lite] 会话 ${state.sessionId} 单轮超时(${this.cfg.promptTimeoutMs}ms),中止当轮`)
    state.timedOut = true
    try {
      state.agent?.cancel?.({ kind: 'user' })
    } catch (error) {
      this.logger.warn(`[wecom-bot-lite] 中止当轮失败: ${errMessage(error)}`)
    }
    void this.finish(state)
  }

  /**
   * 长任务心跳:超过 7 分钟时提示"仍在处理",维持回复窗口。
   * @param {object} state - 会话运行态
   */
  startHeartbeat(state) {
    this.stopHeartbeat(state)
    const timer = setTimeout(() => {
      if (!state.busy || !state.current) return
      void this.sender.sendProgress(state.current.target, this.heartbeatText(state))
      state.heartbeat = setInterval(() => {
        if (!state.busy || !state.current) return
        void this.sender.sendProgress(state.current.target, this.heartbeatText(state))
      }, HEARTBEAT_INTERVAL_MS)
      state.heartbeat.unref?.()
    }, HEARTBEAT_START_MS)
    timer.unref?.()
    state.heartbeatTimer = timer
  }

  /**
   * 心跳文案:超过 10 分钟附上「回复 #N 继续」的引导。
   * @param {object} state - 会话运行态
   * @returns {string} 提示文本
   */
  heartbeatText(state) {
    const elapsed = Date.now() - (state.turnStartedAt ?? Date.now())
    const hint = elapsed >= HEARTBEAT_WINDOW_HINT_MS
      ? `（若迟迟未收到结论，可回复 #${state.token} 继续）`
      : ''
    return `⏳ 仍在处理，请稍候…${hint}`
  }

  /**
   * 给会话设置显式标题「企微 #N」;服务缺失时静默降级。
   * @param {object} agent - agent 句柄
   * @param {string} token - 会话号
   */
  setTitle(agent, token) {
    if (agent === undefined || token === undefined) return
    try {
      const titles = this.ctx.get('sessionTitle')
      if (!titles || typeof titles.rename !== 'function') return
      titles.rename(agent.session, `企微 #${token}`)
    } catch (error) {
      this.logger.debug(`[wecom-bot-lite] 会话标题设置失败(#${token}): ${errMessage(error)}`)
    }
  }

  /**
   * 停止该会话的心跳。
   * @param {object} state - 会话运行态
   */
  stopHeartbeat(state) {
    if (state.heartbeatTimer) {
      clearTimeout(state.heartbeatTimer)
      state.heartbeatTimer = null
    }
    if (state.heartbeat) {
      clearInterval(state.heartbeat)
      state.heartbeat = null
    }
  }

  /**
   * 清掉该会话的全部定时器。
   * @param {object} state - 会话运行态
   */
  clearTimers(state) {
    if (state.timer) {
      clearTimeout(state.timer)
      state.timer = null
    }
    this.stopHeartbeat(state)
  }
}

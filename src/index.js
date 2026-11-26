/**
 * dsh-wecom-bot-lite — 企业微信智能机器人插件(长连接模式)。
 *
 * 收到企微文本消息 → 驱动一条 dsh agent 会话(工具调用、文件/命令都可用) →
 * 把最终答复回推企微。同一会话(私聊用户 / 群)复用同一个 sessionId,多轮上下文自然延续;
 * 会话持久化,应用重启后自动 resume。
 *
 * 设置面:可编辑字段在 Config 里声明为 volatile,深链设置页通过
 * `ctx.configForms` 写入 profile patch;Host 在 `loader/volatile-update` 时热更新。
 * 一次保存之后做什么,取决于字段语义(见 config.js):
 * - 凭据/地址/心跳/重连/超时 → 重建长连接;
 * - provider/model/maxTokens → 释放活着的 agent 句柄,下条消息 resume 时带新值(上下文保留);
 * - workspace/sessionIdPrefix/botId → 会话头固化,只能轮换会话号换新会话;
 * - 前缀/入站上限/队列深度/单轮超时/占位文案/回复上限/忽略非文本 → 本来就地生效。
 * 启动阶段不强制要求 `agents` 已就位,也绝不因为配置缺失而抛错。
 */
import { join } from 'node:path'
import { Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { createTeeLogger, resolveDshHome } from './log.js'
import { planConfigUpdate } from './config.js'
import { LongConn } from './longconn.js'
import { SessionManager } from './sessions.js'
import { SessionRegistry, parseMessage } from './session-state.js'
import { errMessage } from './util.js'

/** 只发图片、不带文字时给模型的一句占位说明 */
const IMAGE_CAPTION = '（用户发来一张图片，请结合图片内容回答。）'

/** 读取 volatile 引用(0.2.x)或普通值(旧运行时)的统一入口。 */
function readField(value, fallback) {
  if (value === undefined || value === null) return fallback
  return typeof value.get === 'function' ? value.get() : value
}

/**
 * 插件主体。
 *
 * 不再用 `static inject = ['agents']`:那会让 Host 条目在 agents 服务缺失时
 * 一直 pending。这里在 init 里开一个可选子 fiber,条目本身始终能激活,
 * 插件配置错误最多只影响机器人自身,不会拖垮应用启动。
 */
export class WecomBotLite extends Service {
  static Config = z.object({
    // ── GUI 可编辑(volatile:保存后不重启即可生效) ──────────────────────
    /** 智能机器人 ID */
    botId: z.string().default('').volatile(),
    /** 智能机器人 Secret(只写不回显;值不会通过设置接口返回浏览器) */
    botSecret: z.string().default('').volatile(),
    /** dsh agent 的 provider;空串表示跟随宿主默认 */
    provider: z.string().default('').volatile(),
    /** dsh agent 的 model;空串表示跟随宿主默认 */
    model: z.string().default('').volatile(),
    /** agent 工作目录;空串表示使用进程工作目录 */
    workspace: z.string().default('').volatile(),
    /** 单次请求输出上限;0 表示不限制 */
    maxTokens: z.natural().default(0).volatile(),
    /** 拼在每条消息前的人设/约束 */
    taskPrefix: z.string().default('').volatile(),

    // ── 装配配置(卡片只读回显;需要修改请编辑 cordis.patch.yml 后重启) ──
    /** 长连接认证场景值(可选) */
    scene: z.natural(),
    /** 长连接地址,私有化部署才需要改 */
    wsUrl: z.string().default('wss://openws.work.weixin.qq.com'),
    heartbeatIntervalMs: z.natural().default(30_000),
    reconnectBaseDelayMs: z.natural().default(1_000),
    /** 断线最大重连次数;默认近乎无限 */
    maxReconnectAttempts: z.natural().default(999_999),
    maxAuthFailureAttempts: z.natural().default(5),
    requestTimeoutMs: z.natural().default(10_000),
    /** 收到消息后先回的占位文案;空串关闭 */
    thinkingHint: z.string().default('🤔 正在思考,请稍候…'),
    /** 单条入站文本最大字符数 */
    inputLimitChars: z.natural().default(4000),
    /** 单条回复最大字节数(不超过企微 20480 上限) */
    replyLimitBytes: z.natural().default(16_000),
    /** 每会话排队深度,超出提示繁忙 */
    maxQueueDepth: z.natural().default(3),
    /** 单轮任务超时(默认 30 分钟);超时只中止当轮,会话保留 */
    promptTimeoutMs: z.natural().default(1_800_000),
    /** 会话 id 前缀,避免与 GUI 会话冲突 */
    sessionIdPrefix: z.string().default('wecom-lite'),
    /** 非文本消息是否静默忽略 */
    ignoreNonText: z.boolean().default(true),
  })

  /**
   * @param {object} ctx - cordis 上下文
   * @param {object} config - 已校验的插件配置(volatile 字段是引用对象)
   */
  constructor(ctx, config) {
    super(ctx, 'wecomBotLite')
    this.config = config
    this.logger = createTeeLogger(ctx.logger, join(resolveDshHome(), 'logs', 'wecom-bot-lite.log'))
    /** 当前生效的纯值配置 */
    this.cfg = this.snapshot()
    /** 会话号注册表(按 botId 隔离) */
    this.registry = this.createRegistry(this.cfg.botId)
    /** 当前长连接;没有凭据或未启动时为 undefined */
    this.conn = undefined
    /** agents 到达后的启动标记 */
    this.started = false
    /** 有会话在跑轮时被推迟的会话轮换 */
    this.pendingRotation = false
    this.sessions = new SessionManager(ctx, this.cfg, this.logger, {
      sendFinal: (target, text) => this.conn?.sendFinal(target, text),
      sendProgress: (target, text) => this.conn?.sendProgress(target, text),
    })
    // 跑轮结束后再补做被推迟的会话轮换
    this.sessions.onIdle = () => {
      if (this.pendingRotation) this.requestRotation()
    }
  }

  /**
   * 创建会话号注册表;持久化失败只记日志。
   * @param {string} botId - 当前机器人 ID
   * @returns {SessionRegistry} 注册表
   */
  createRegistry(botId) {
    return new SessionRegistry(botId, (error) => {
      this.logger.warn(`[wecom-bot-lite] 会话号持久化失败: ${errMessage(error)}`)
    })
  }

  /**
   * 把 cordis 配置采样成纯值;volatile 字段实时读 `.get()`。
   * @returns {object} 当前运行配置
   */
  snapshot() {
    const config = this.config ?? {}
    // 卡片里清空数字框会写空串,这里统一成 0,避免"空串 vs 0"被当成配置变化
    const rawMaxTokens = Number(readField(config.maxTokens, 0))
    return {
      botId: readField(config.botId, ''),
      botSecret: readField(config.botSecret, ''),
      provider: readField(config.provider, ''),
      model: readField(config.model, ''),
      workspace: readField(config.workspace, '') || process.cwd(),
      maxTokens: Number.isFinite(rawMaxTokens) && rawMaxTokens > 0 ? Math.floor(rawMaxTokens) : 0,
      taskPrefix: readField(config.taskPrefix, ''),
      scene: readField(config.scene, undefined),
      wsUrl: readField(config.wsUrl, 'wss://openws.work.weixin.qq.com'),
      heartbeatIntervalMs: readField(config.heartbeatIntervalMs, 30_000),
      reconnectBaseDelayMs: readField(config.reconnectBaseDelayMs, 1_000),
      maxReconnectAttempts: readField(config.maxReconnectAttempts, 999_999),
      maxAuthFailureAttempts: readField(config.maxAuthFailureAttempts, 5),
      requestTimeoutMs: readField(config.requestTimeoutMs, 10_000),
      thinkingHint: readField(config.thinkingHint, '🤔 正在思考,请稍候…'),
      inputLimitChars: readField(config.inputLimitChars, 4000),
      replyLimitBytes: readField(config.replyLimitBytes, 16_000),
      maxQueueDepth: readField(config.maxQueueDepth, 3),
      promptTimeoutMs: readField(config.promptTimeoutMs, 1_800_000),
      sessionIdPrefix: readField(config.sessionIdPrefix, 'wecom-lite'),
      ignoreNonText: readField(config.ignoreNonText, true),
    }
  }

  /**
   * 采样配置并落到运行态:按字段语义决定重建连接 / 释放 agent / 轮换会话。
   * 已在跑的那一轮不会被保存打断。
   */
  refresh() {
    const prev = this.cfg
    const next = this.snapshot()
    this.cfg = next
    this.sessions.setConfig(next)

    // 一次保存要做什么,由字段语义决定:
    // - provider/model/maxTokens 只作用于新 agent → 释放活着的句柄
    // - workspace/sessionIdPrefix/botId 固化在会话头 → 只能换新会话
    // - 其余字段(前缀/入站上限/队列深度/单轮超时/占位文案/回复上限/忽略非文本)本来就地生效
    const plan = planConfigUpdate(prev, next)
    if (prev.botId !== next.botId) this.registry = this.createRegistry(next.botId)
    if (plan.rotateSessions) this.requestRotation()
    else if (plan.evictAgents) void this.sessions.evictAll()

    if (!next.botId || !next.botSecret) {
      if (this.conn) {
        this.conn.dispose()
        this.conn = undefined
        this.logger.info('[wecom-bot-lite] 凭据已清空,长连接已停止')
      } else {
        this.logger.info('[wecom-bot-lite] 尚未配置 botId / botSecret,等待 GUI 配置')
      }
      return
    }

    if (this.conn && !plan.rebuildConnection) return
    this.rebuildConn()
  }

  /**
   * 轮换会话:配置改了只能靠"换新会话"生效的字段时调用。
   * 有会话正在跑轮就等它收尾(见 onIdle),不打断正在进行的任务。
   */
  requestRotation() {
    if (this.sessions.busyCount() > 0) {
      this.pendingRotation = true
      return
    }
    this.pendingRotation = false
    this.registry.rotateAll()
    void this.sessions.rotateAll()
    this.logger.info('[wecom-bot-lite] 会话头配置(cwd/前缀/botId)已变更,已轮换会话号,下条消息走新会话')
  }

  /** 按当前配置重建长连接。启动失败只记录日志,不向外抛。 */
  rebuildConn() {
    const old = this.conn
    this.conn = new LongConn(() => this.cfg, this.logger, {
      onText: ({ conversationKey, text, target }) => {
        try {
          this.handleText(conversationKey, text, target)
        } catch (error) {
          this.logger.warn(`[wecom-bot-lite] 处理消息失败: ${errMessage(error)}`)
          void this.conn?.sendFinal(target, `❌ 处理消息失败：${errMessage(error)}`)
        }
      },
      onMedia: ({ conversationKey, text, images, target }) => {
        void this.handleImages(conversationKey, text, images, target).catch((error) => {
          this.logger.warn(`[wecom-bot-lite] 处理图片失败: ${errMessage(error)}`)
          void this.conn?.sendFinal(target, `❌ 图片处理失败：${errMessage(error)}`)
        })
      },
    })
    if (old !== undefined) {
      try {
        old.dispose()
      } catch (error) {
        this.logger.warn(`[wecom-bot-lite] 旧连接关闭失败: ${errMessage(error)}`)
      }
    }
    try {
      this.conn.start()
      this.logger.info(`[wecom-bot-lite] 已启动(workspace=${this.cfg.workspace}, model=${this.cfg.model || 'host-default'}, provider=${this.cfg.provider || 'host-default'}, maxTokens=${this.cfg.maxTokens || 0}, replyLimitBytes=${this.cfg.replyLimitBytes})`)
    } catch (error) {
      this.logger.error(`[wecom-bot-lite] 长连接启动失败: ${errMessage(error)}`)
    }
  }

  /**
   * 解析会话号指令并派发。
   * - `/new` / `#new`:分配新会话号;后面有正文就顺带执行
   * - `#N`:切到本企微会话拥有的会话号;后面有正文就顺带执行
   * - 其余:续接当前会话号
   * @param {string} conversationKey - 私聊/群键
   * @param {string} rawText - 原始消息
   * @param {{ reqId: string }} target - 回复目标
   * @param {object[]} [images] - 已入库的图片附件引用
   */
  handleText(conversationKey, rawText, target, images = []) {
    const parsed = parseMessage(rawText)
    if (parsed.kind === 'new') {
      const token = this.registry.allocate(conversationKey)
      this.logger.info(`[wecom-bot-lite] 新建会话 #${token}(${conversationKey})`)
      if (parsed.rest.length === 0 && images.length === 0) {
        void this.conn?.sendFinal(target, `✅ 已新建会话 #${token}\n\n直接发消息即可开始;之后发 #${token} 可回到这个会话。`)
        return
      }
      this.dispatch(conversationKey, token, parsed.rest || IMAGE_CAPTION, target, images)
      return
    }
    if (parsed.kind === 'switch') {
      const switched = this.registry.switchTo(conversationKey, parsed.token)
      if (!switched.ok) {
        void this.conn?.sendFinal(target, `❌ 会话 #${parsed.token} 不存在,或不属于当前对话。`)
        return
      }
      this.logger.info(`[wecom-bot-lite] 切换到会话 #${parsed.token}(${conversationKey})`)
      if (parsed.rest.length === 0 && images.length === 0) {
        void this.conn?.sendFinal(target, `✅ 已切换到会话 #${parsed.token}`)
        return
      }
      this.dispatch(conversationKey, parsed.token, parsed.rest || IMAGE_CAPTION, target, images)
      return
    }
    if (parsed.rest.length === 0 && images.length === 0) {
      void this.conn?.sendFinal(target, '请输入要处理的内容。')
      return
    }
    this.dispatch(conversationKey, this.registry.ensure(conversationKey), parsed.rest || IMAGE_CAPTION, target, images)
  }

  /**
   * 图片 / 图文混排:先确认模型能不能读图,再把图片存成附件交给会话。
   * 模型不支持时直接回一句人话,不再"没反应"。
   * @param {string} conversationKey - 私聊/群键
   * @param {string} text - 附带文字(可为空)
   * @param {Array<{data: Uint8Array, mediaType: string, name?: string}>} images - 图片
   * @param {{ reqId: string }} target - 回复目标
   */
  async handleImages(conversationKey, text, images, target) {
    const caption = String(text ?? '').trim() || IMAGE_CAPTION
    const { provider, model } = this.cfg
    const llm = this.ctx.get('llm')
    if (typeof llm?.resolveModelInfo === 'function' && provider && model) {
      try {
        const info = await llm.resolveModelInfo(provider, model)
        if (info?.inputModalities !== undefined && !info.inputModalities.includes('image')) {
          this.logger.info(`[wecom-bot-lite] 模型 ${provider}/${model} 不接受图片输入,已提示用户`)
          void this.conn?.sendFinal(
            target,
            `📎 当前模型 ${provider} / ${model} 只吃文字,读不了图片。\n\n` +
              '换一个声明了图片输入的模型(profile 里给该 model 加 input: [text, image])后,再发一次图片即可。',
          )
          return
        }
      } catch (error) {
        this.logger.debug(`[wecom-bot-lite] 查询模型能力失败,按支持图片处理: ${errMessage(error)}`)
      }
    }

    const attachments = this.ctx.get('attachments')
    if (typeof attachments?.saveImages !== 'function') {
      void this.conn?.sendFinal(target, '📎 当前运行环境没有附件服务,图片转不给模型。')
      return
    }
    let refs
    try {
      refs = await attachments.saveImages(
        images.map((image) => ({ data: image.data, mediaType: image.mediaType, name: image.name })),
      )
    } catch (error) {
      this.logger.warn(`[wecom-bot-lite] 图片入库失败: ${errMessage(error)}`)
      void this.conn?.sendFinal(target, `❌ 图片处理失败：${errMessage(error)}`)
      return
    }
    this.handleText(conversationKey, caption, target, refs)
  }

  /**
   * 把正文交给会话管理器。
   * @param {string} conversationKey - 私聊/群键
   * @param {string} token - 会话号
   * @param {string} text - 去掉指令后的正文
   * @param {{ reqId: string }} target - 回复目标
   * @param {object[]} [images] - 图片附件引用
   */
  dispatch(conversationKey, token, text, target, images = []) {
    const task = [this.cfg.taskPrefix, text.slice(0, this.cfg.inputLimitChars)].filter(Boolean).join('\n')
    this.logger.info(
      `[wecom-bot-lite] 收到消息(${conversationKey}, #${token}, ${text.length} 字${images.length > 0 ? `, ${images.length} 张图` : ''})`,
    )
    this.sessions.enqueue(token, task, target, images)
  }

  /**
   * agents 服务就位后启动。放在可选子 fiber 里,缺少 agents 时本条目仍然 ACTIVE,
   * 不会被启动审计判为 pending。
   */
  start() {
    if (this.started) return
    this.started = true
    this.ctx.on('loader/volatile-update', () => {
      try {
        this.refresh()
      } catch (error) {
        this.logger.warn(`[wecom-bot-lite] 热更新配置失败: ${errMessage(error)}`)
      }
    })
    this.refresh()
    this.ctx.effect(() => async () => {
      this.conn?.dispose()
      this.conn = undefined
      this.sessions.dispose()
    }, 'wecom-bot-lite.lifecycle')
    // 自检:确认设置服务把本条目当作可编辑表单提供(不影响任何行为)。
    this.ctx.inject(['settings'], (settingsCtx) => {
      try {
        const descriptor = settingsCtx.settings.describe().find((row) => row.ns === 'wecom-bot-lite')
        const schema = descriptor?.schema
        const root = schema?.refs?.[schema.uid] ?? schema
        const fields = Object.keys(root?.dict ?? {})
        this.logger.info(descriptor
          ? `[wecom-bot-lite] 设置页已提供(可编辑: ${fields.join(', ')})`
          : '[wecom-bot-lite] 设置页未提供(settings 未发现该条目)')
      } catch (error) {
        this.logger.warn(`[wecom-bot-lite] 设置页自检失败: ${errMessage(error)}`)
      }
    })
  }

  /** 插件挂载:等待 agents 服务,绝不因缺失或异常阻断应用启动。 */
  async [Service.init]() {
    this.ctx.inject(['agents'], () => {
      try {
        this.start()
      } catch (error) {
        this.logger.error(`[wecom-bot-lite] 启动失败(不影响其它插件): ${errMessage(error)}`)
      }
    })
  }
}

export default WecomBotLite

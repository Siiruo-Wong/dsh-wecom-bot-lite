/**
 * 企微智能机器人长连接通道。
 *
 * 认证/心跳/指数退避重连全部交给官方 `@wecom/aibot-node-sdk` 的 WSClient,
 * 这里只做三件事:
 * - 把 SDK 事件翻译成插件回调(文本消息、非文本消息、连接状态);
 * - 收到文本消息时先发一条"思考中"占位(finish:false),让用户知道在跑;
 * - 任务完成后在同一个 streamId 上原位刷新为最终答案(finish:true);
 *   若原流已超龄/被服务端拒绝,则换一条新流补发,避免答复整条丢失。
 */
import AiBot from '@wecom/aibot-node-sdk'
import { fitUtf8, errMessage } from './util.js'

/** 企微流式消息单帧 content 上限(官方:20480 字节) */
const STREAM_CONTENT_MAX_BYTES = 20480
/** 占位流允许原位刷新的最大年龄:超过就换新流,不赌旧流还活着 */
const STREAM_REFRESH_MAX_AGE_MS = 5 * 60_000

/** 直接忽略/提示的非文本消息类型(SDK 事件名);图片和图文混排走 onMediaFrame */
const NON_TEXT_EVENTS = ['message.voice', 'message.file', 'message.video']

/** 图片魔数 → media type(附件服务只认这四种) */
const IMAGE_MAGIC = [
  { type: 'image/png', test: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
  { type: 'image/jpeg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { type: 'image/gif', test: (b) => b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 },
  { type: 'image/webp', test: (b) => b.length > 12 && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP' },
]

/**
 * 从字节流(和文件名)判断图片格式。
 * @param {Uint8Array} bytes - 图片字节
 * @param {string} [filename] - 服务端给的文件名
 * @returns {string} media type
 */
function sniffImageType(bytes, filename) {
  for (const rule of IMAGE_MAGIC) {
    if (bytes.length >= 4 && rule.test(bytes)) return rule.type
  }
  const name = String(filename ?? '').toLowerCase()
  if (name.endsWith('.png')) return 'image/png'
  if (name.endsWith('.gif')) return 'image/gif'
  if (name.endsWith('.webp')) return 'image/webp'
  return 'image/jpeg'
}

/**
 * 从帧体里抽出图片与附带文字(支持 image 与 mixed 两种消息)。
 * @param {object} body - 帧体
 * @returns {{ images: Array<{url: string, aeskey?: string}>, text: string }} 抽取结果
 */
function extractMedia(body) {
  const images = []
  let text = ''
  const addImage = (image) => {
    if (image && typeof image.url === 'string' && image.url.length > 0) images.push(image)
  }
  if (body?.msgtype === 'image') addImage(body.image)
  if (body?.msgtype === 'mixed') {
    for (const item of body.mixed?.msg_item ?? []) {
      if (item?.msgtype === 'text') {
        const part = item.text?.content?.trim()
        if (part) text = text ? `${text}\n${part}` : part
      } else if (item?.msgtype === 'image') {
        addImage(item.image)
      }
    }
  }
  return { images, text }
}

/**
 * 私聊/群会话键。
 * @param {object} body - 帧体
 * @returns {string} 会话键
 */
function conversationKeyOf(body) {
  return typeof body?.chatid === 'string' && body.chatid.length > 0
    ? `chat:${body.chatid}`
    : `user:${body?.from?.userid ?? 'unknown'}`
}

export class LongConn {
  /**
   * @param {() => object} config - 读取"当前生效配置"的函数(实时,不是快照)
   * @param {object} logger - logger
   * @param {{ onText: Function, onMedia?: Function, onNonText?: Function }} handlers - 上层回调
   */
  constructor(config, logger, handlers) {
    // 存的是 getter 而不是快照:设置页改 replyLimitBytes / thinkingHint /
    // ignoreNonText 之后不用重建长连接,下一个消息直接用新值。
    this.config = config
    const cfg = config()
    this.logger = logger
    this.handlers = handlers
    /** reqId → { streamId, createdAt } */
    this.streams = new Map()
    this.streamSeq = 0
    this.cleanups = []
    this.started = false

    this.client = new AiBot.WSClient({
      botId: cfg.botId,
      secret: cfg.botSecret,
      ...(cfg.scene !== undefined ? { scene: cfg.scene } : {}),
      wsUrl: cfg.wsUrl,
      heartbeatInterval: cfg.heartbeatIntervalMs,
      reconnectInterval: cfg.reconnectBaseDelayMs,
      maxReconnectAttempts: cfg.maxReconnectAttempts,
      maxAuthFailureAttempts: cfg.maxAuthFailureAttempts,
      requestTimeout: cfg.requestTimeoutMs,
      logger,
    })
  }

  /** 建立连接并开始监听(幂等)。 */
  start() {
    if (this.started) return
    this.started = true
    this.listen('connected', () => this.logger.info('[wecom-bot-lite] 长连接已建立'))
    this.listen('authenticated', () => this.logger.info('[wecom-bot-lite] 长连接认证成功'))
    this.listen('disconnected', (reason) => this.logger.warn(`[wecom-bot-lite] 长连接断开: ${String(reason)}`))
    this.listen('reconnecting', (attempt) => this.logger.warn(`[wecom-bot-lite] 长连接重连中(第 ${String(attempt)} 次)`))
    this.listen('error', (error) => this.logger.error(`[wecom-bot-lite] 长连接错误: ${errMessage(error)}`))
    this.listen('message.text', (frame) => this.onTextFrame(frame))
    this.listen('message.image', (frame) => void this.onMediaFrame(frame))
    this.listen('message.mixed', (frame) => void this.onMediaFrame(frame))
    for (const event of NON_TEXT_EVENTS) {
      this.listen(event, (frame) => this.onNonTextFrame(event, frame))
    }
    this.client.connect()
  }

  /** 断开连接并清理监听(幂等)。 */
  dispose() {
    this.started = false
    for (const remove of this.cleanups.splice(0)) {
      try {
        remove()
      } catch {
        /* ignore */
      }
    }
    this.streams.clear()
    try {
      this.client.disconnect()
    } catch (error) {
      this.logger.warn(`[wecom-bot-lite] 断开连接时出错: ${errMessage(error)}`)
    }
  }

  /** @returns {object} 当前生效配置 */
  cfg() {
    return this.config()
  }

  /**
   * 发送进度提示(仍在处理),保持流活跃。
   * @param {{ reqId: string }} target - 回复目标
   * @param {string} text - 提示文本
   */
  async sendProgress(target, text) {
    if (!target?.reqId) return
    const streamId = this.streamIdFor(target.reqId)
    try {
      await this.client.replyStream({ headers: { req_id: target.reqId } }, streamId, text, false)
    } catch (error) {
      this.logger.debug(`[wecom-bot-lite] 进度发送失败: ${errMessage(error)}`)
    }
  }

  /**
   * 发送最终答复(结束流)。
   * @param {{ reqId: string }} target - 回复目标
   * @param {string} content - 答复文本
   */
  async sendFinal(target, content) {
    if (!target?.reqId) {
      this.logger.warn('[wecom-bot-lite] 回复目标缺少 reqId,已丢弃')
      return
    }
    const cap = Math.min(this.cfg().replyLimitBytes, STREAM_CONTENT_MAX_BYTES)
    const body = fitUtf8(content, cap)
    const reqId = target.reqId
    const entry = this.streams.get(reqId)
    const fresh = entry !== undefined && Date.now() - entry.createdAt < STREAM_REFRESH_MAX_AGE_MS
    const streamId = fresh ? entry.streamId : this.nextStreamId()

    try {
      await this.client.replyStream({ headers: { req_id: reqId } }, streamId, body, true)
      this.streams.delete(reqId)
      return
    } catch (error) {
      this.logger.warn(`[wecom-bot-lite] 最终回复发送失败(stream=${streamId}): ${errMessage(error)},改用新流补发`)
    }

    // 补发:换一条全新的流,不依赖过期/被拒的旧流
    try {
      await this.client.replyStream({ headers: { req_id: reqId } }, this.nextStreamId(), body, true)
      this.streams.delete(reqId)
    } catch (error) {
      this.logger.error(`[wecom-bot-lite] 最终回复补发仍失败: ${errMessage(error)}`)
    }
  }

  /**
   * 收到文本消息帧:登记占位流 → 发"思考中" → 交给上层。
   * @param {object} frame - SDK 帧
   */
  onTextFrame(frame) {
    const reqId = frame?.headers?.req_id
    const content = frame?.body?.text?.content
    if (!reqId || typeof content !== 'string' || content.length === 0) return

    const streamId = this.nextStreamId()
    this.streams.set(reqId, { streamId, createdAt: Date.now() })
    const hint = this.cfg().thinkingHint
    if (hint) {
      void this.client
        .replyStream({ headers: { req_id: reqId } }, streamId, hint, false)
        .catch((error) => this.logger.debug(`[wecom-bot-lite] 思考占位发送失败: ${errMessage(error)}`))
    }

    this.handlers.onText({ conversationKey: conversationKeyOf(frame.body), text: content, target: { reqId } })
  }

  /**
   * 收到图片 / 图文混排:先发"思考中",下载并解密图片后交给上层。
   * 下载失败会直接回一条错误,不让用户干等。
   * @param {object} frame - SDK 帧
   */
  async onMediaFrame(frame) {
    const reqId = frame?.headers?.req_id
    if (!reqId) return
    const body = frame?.body ?? {}
    const { images, text } = extractMedia(body)
    if (images.length === 0) {
      this.onNonTextFrame(`message.${String(body.msgtype ?? 'unknown')}`, frame)
      return
    }

    const streamId = this.nextStreamId()
    this.streams.set(reqId, { streamId, createdAt: Date.now() })
    const hint = this.cfg().thinkingHint
    if (hint) {
      void this.client
        .replyStream({ headers: { req_id: reqId } }, streamId, hint, false)
        .catch((error) => this.logger.debug(`[wecom-bot-lite] 思考占位发送失败: ${errMessage(error)}`))
    }

    const loaded = []
    try {
      for (const image of images) {
        const { buffer, filename } = await this.client.downloadFile(image.url, image.aeskey)
        loaded.push({ data: buffer, mediaType: sniffImageType(buffer, filename), name: filename })
      }
    } catch (error) {
      this.logger.warn(`[wecom-bot-lite] 图片下载/解密失败: ${errMessage(error)}`)
      void this.client
        .replyStream({ headers: { req_id: reqId } }, streamId, `❌ 图片读取失败：${errMessage(error)}`, true)
        .catch((sendError) => this.logger.debug(`[wecom-bot-lite] 图片错误提示发送失败: ${errMessage(sendError)}`))
      return
    }

    try {
      this.handlers.onMedia?.({
        conversationKey: conversationKeyOf(body),
        text,
        images: loaded,
        target: { reqId },
      })
    } catch (error) {
      this.logger.warn(`[wecom-bot-lite] 图片消息处理失败: ${errMessage(error)}`)
      void this.sendFinal({ reqId }, `❌ 图片处理失败：${errMessage(error)}`)
    }
  }

  /**
   * 收到非文本消息:按配置忽略或提示。
   * @param {string} event - SDK 事件名
   * @param {object} frame - SDK 帧
   */
  onNonTextFrame(event, frame) {
    const reqId = frame?.headers?.req_id
    if (!reqId || this.cfg().ignoreNonText) {
      this.logger.debug(`[wecom-bot-lite] 忽略非文本消息 ${event}`)
      return
    }
    void this.client
      .replyStream({ headers: { req_id: reqId } }, this.nextStreamId(), '目前仅支持文本消息。', true)
      .catch((error) => this.logger.debug(`[wecom-bot-lite] 非文本提示发送失败: ${errMessage(error)}`))
  }

  /**
   * 取该 reqId 的占位流;超龄则换新流。
   * @param {string} reqId - 请求 id
   * @returns {string} streamId
   */
  streamIdFor(reqId) {
    const entry = this.streams.get(reqId)
    if (entry && Date.now() - entry.createdAt < STREAM_REFRESH_MAX_AGE_MS) return entry.streamId
    const streamId = this.nextStreamId()
    this.streams.set(reqId, { streamId, createdAt: Date.now() })
    return streamId
  }

  /** @returns {string} 新的流 id */
  nextStreamId() {
    this.streamSeq += 1
    return `stream_${Date.now().toString(36)}_${this.streamSeq}`
  }

  /**
   * 注册监听并登记清理。
   * @param {string} event - 事件名
   * @param {Function} handler - 处理函数
   */
  listen(event, handler) {
    this.client.on(event, handler)
    this.cleanups.push(() => this.client.removeListener?.(event, handler))
  }
}

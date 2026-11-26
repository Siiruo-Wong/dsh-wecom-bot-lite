/**
 * 测试用的企微 SDK 桩:不联网,把 replyStream 的调用记下来。
 */

/** 1x1 PNG 的魔数片段,足够让格式嗅探认出 png */
export const FAKE_PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')

export class WSClient {
  /**
   * @param {object} options - SDK 配置
   */
  constructor(options) {
    this.options = options
    /** 事件名 → 处理函数 */
    this.handlers = new Map()
    /** 发出的流式消息 */
    this.sent = []
    /** 下载请求记录 */
    this.downloads = []
    this.connected = false
  }

  on(event, handler) {
    this.handlers.set(event, handler)
  }

  removeListener() {}

  connect() {
    this.connected = true
  }

  disconnect() {
    this.connected = false
  }

  /**
   * 假的下载+解密:直接返回一段 png 魔数。
   * @param {string} url - 下载地址
   * @param {string} [aesKey] - 解密密钥
   * @returns {Promise<{buffer: Buffer, filename: string}>} 图片
   */
  async downloadFile(url, aesKey) {
    this.downloads.push({ url, aesKey })
    return { buffer: FAKE_PNG, filename: 'image.png' }
  }

  /**
   * 记录一条流式回复。
   * @param {object} headers - 请求头
   * @param {string} streamId - 流 id
   * @param {string} content - 内容
   * @param {boolean} finish - 是否结束
   * @returns {Promise<void>} 完成
   */
  async replyStream(headers, streamId, content, finish) {
    this.sent.push({ headers, streamId, content, finish })
  }
}

export default { WSClient }

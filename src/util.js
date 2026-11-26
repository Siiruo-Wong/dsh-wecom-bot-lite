/**
 * 通用小工具:UTF-8 安全截断、错误消息归一化。
 */

/** 附加在截断内容末尾的可见标记 */
export const TRUNCATION_MARKER = '\n\n…（内容过长已截断，完整版见 dsh 会话记录）'

/**
 * 按 UTF-8 字节上限截断,不切断多字节字符。
 * @param {string} text - 原文本
 * @param {number} maxBytes - 字节上限
 * @returns {string} 截断后的文本
 */
export function truncateUtf8(text, maxBytes) {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let size = 0
  let out = ''
  for (const char of text) {
    const len = Buffer.byteLength(char, 'utf8')
    if (size + len > maxBytes) break
    size += len
    out += char
  }
  return out
}

/**
 * 把文本适配到单条消息的字节上限,截断时附可见标记。
 * @param {string} text - 原文本
 * @param {number} maxBytes - 字节上限
 * @returns {string} 适配后的文本
 */
export function fitUtf8(text, maxBytes) {
  if (maxBytes <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const markerBytes = Buffer.byteLength(TRUNCATION_MARKER, 'utf8')
  const budget = maxBytes - markerBytes
  if (budget < 32) return truncateUtf8(text, maxBytes)
  return truncateUtf8(text, budget) + TRUNCATION_MARKER
}

/**
 * 把任意抛出值转成一行可读消息。
 * @param {unknown} error - 抛出值
 * @returns {string} 错误消息
 */
export function errMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** 睡眠指定毫秒。 */
export function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

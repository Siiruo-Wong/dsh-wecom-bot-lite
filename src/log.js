/**
 * 日志:宿主 logger + 落盘 tee（$DSH_HOME/logs/wecom-bot-lite.log）。
 * 宿主 GUI 里看不到控制台输出,排查握手/重连问题时落盘日志是唯一线索。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * 解析 DSH home（与宿主一致:$DSH_HOME 优先,回退 ~/.dsh）。
 * @returns {string} home 绝对路径
 */
export function resolveDshHome() {
  const fromEnv = process.env.DSH_HOME
  return fromEnv && fromEnv.length > 0 ? fromEnv : join(homedir(), '.dsh')
}

/**
 * 把一行写进日志文件;写失败只吞掉,日志问题不能影响机器人主链路。
 * @param {string} file - 日志文件路径
 * @param {string} level - 级别
 * @param {unknown[]} args - 参数
 */
function writeLine(file, level, args) {
  try {
    const text = args
      .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'string' ? a : safeJson(a)))
      .join(' ')
    appendFileSync(file, `${new Date().toISOString()} [${level}] ${text}\n`)
  } catch {
    /* 落盘失败忽略 */
  }
}

/**
 * 安全序列化:循环引用/大对象不至于把日志写炸。
 * @param {unknown} value - 任意值
 * @returns {string} 文本
 */
function safeJson(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/**
 * 构造一个同时写宿主 logger 与文件的 logger。
 * @param {{ info: Function, warn: Function, error: Function, debug?: Function }} host - 宿主 logger
 * @param {string} file - 落盘文件路径
 * @returns {object} logger
 */
export function createTeeLogger(host, file) {
  try {
    mkdirSync(dirname(file), { recursive: true })
  } catch {
    /* 目录已存在或不可写 */
  }
  const make = (level) => (message, ...args) => {
    const fn = host?.[level] ?? host?.info
    try {
      fn?.(message, ...args)
    } catch {
      /* 宿主 logger 异常忽略 */
    }
    writeLine(file, level, [message, ...args])
  }
  return {
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
    debug: make('debug'),
  }
}

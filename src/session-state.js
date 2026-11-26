/**
 * 会话号:每个企微会话(私聊用户 / 群)有一个当前会话号;
 * 发 `/new` 分配新号,发 `#N` 切到同会话下已有的号。
 *
 * 状态持久化在 `$DSH_HOME/wecom-lite/state-<botId hash>.json`:
 * - `seq` 全局递增(按 bot 隔离);
 * - `owners[token]` 记录会话号归属,防止跨会话猜号续接;
 * - `current[conversationKey]` 记录每个企微会话当前的号。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveDshHome } from './log.js'

/** `#` + 数字;数字后要求非数字或结尾,允许 `#7继续` */
const TOKEN_RE = /^\s*#(\d+)(?=\D|$)/
/** `/new` 或 `#new`,独立成词 */
const NEW_RE = /^\s*(?:\/new|#new)(?=\s|$)/i

/**
 * 去掉企微群聊里拼在开头的 @提及。
 * @param {string} text - 原始消息
 * @returns {string} 去掉 @提及后的文本
 */
export function stripLeadingMention(text) {
  return text.replace(/^@[^\s@，,。]+[\s，,。]*/, '')
}

/**
 * 解析一条消息里的会话号指令。
 * @param {string} text - 原始消息
 * @returns {{ kind: 'new'|'switch'|'text', token?: string, rest: string }} 解析结果
 */
export function parseMessage(text) {
  const stripped = stripLeadingMention(text)
  const create = NEW_RE.exec(stripped)
  if (create !== null) {
    return {
      kind: 'new',
      rest: stripped.slice(create[0].length).replace(/^[\s，,。、]+/, ''),
    }
  }
  const matched = TOKEN_RE.exec(stripped)
  if (matched !== null) {
    return {
      kind: 'switch',
      token: String(Number.parseInt(matched[1], 10)),
      rest: stripped.slice(matched[0].length).replace(/^[\s，,。、]+/, ''),
    }
  }
  return { kind: 'text', rest: stripped }
}

/**
 * 会话号注册表。一个 botId 一份状态,进程重启后继续递增。
 */
export class SessionRegistry {
  /**
   * @param {string} botId - 当前机器人 ID(状态按 bot 隔离)
   * @param {(error: unknown) => void} [onError] - 持久化失败回调
   */
  constructor(botId, onError) {
    this.dir = join(resolveDshHome(), 'wecom-lite')
    const key = createHash('sha1').update(String(botId || 'default')).digest('hex').slice(0, 16)
    this.file = join(this.dir, `state-${key}.json`)
    this.onError = onError
    this.state = { seq: 0, owners: {}, current: {} }
    try {
      const raw = JSON.parse(readFileSync(this.file, 'utf8'))
      if (raw !== null && typeof raw === 'object') {
        if (Number.isInteger(raw.seq) && raw.seq >= 0) this.state.seq = raw.seq
        if (raw.owners !== null && typeof raw.owners === 'object') this.state.owners = raw.owners
        if (raw.current !== null && typeof raw.current === 'object') this.state.current = raw.current
      }
    } catch {
      /* 首次运行或文件损坏:从空状态开始 */
    }
  }

  /** 落盘;失败只回调,不影响会话。 */
  save() {
    try {
      mkdirSync(this.dir, { recursive: true })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, JSON.stringify(this.state), 'utf8')
      renameSync(tmp, this.file)
    } catch (error) {
      this.onError?.(error)
    }
  }

  /**
   * 某个企微会话当前的会话号。
   * @param {string} conversationKey - 私聊/群键
   * @returns {string|undefined} 会话号
   */
  current(conversationKey) {
    const token = this.state.current[conversationKey]
    return typeof token === 'string' ? token : undefined
  }

  /**
   * 分配一个新会话号,并设为该企微会话的当前号。
   * @param {string} conversationKey - 私聊/群键
   * @returns {string} 新会话号
   */
  allocate(conversationKey) {
    const token = String(++this.state.seq)
    this.state.owners[token] = conversationKey
    this.state.current[conversationKey] = token
    this.save()
    return token
  }

  /**
   * 取当前会话号;没有就分配一个。
   * @param {string} conversationKey - 私聊/群键
   * @returns {string} 会话号
   */
  ensure(conversationKey) {
    return this.current(conversationKey) ?? this.allocate(conversationKey)
  }

  /**
   * 会话号的归属会话。
   * @param {string} token - 会话号
   * @returns {string|undefined} 归属的企微会话键
   */
  owner(token) {
    return this.state.owners[token]
  }

  /**
   * 把某个企微会话切换到指定会话号。只允许切到本会话拥有的号。
   * @param {string} conversationKey - 私聊/群键
   * @param {string} token - 会话号
   * @returns {{ ok: boolean }} 是否切换成功
   */
  switchTo(conversationKey, token) {
    if (this.owner(token) !== conversationKey) return { ok: false }
    this.state.current[conversationKey] = token
    this.save()
    return { ok: true }
  }

  /**
   * 清掉所有「当前会话号」指向:下一个消息会分配新号,从而拿到新的 sessionId。
   * 用于 workspace / sessionIdPrefix 这类固化在会话头里的配置变更;
   * 已分配过的号与归属保留,`#N` 仍可切回旧会话。
   * @returns {string[]} 被清掉的会话键
   */
  rotateAll() {
    const keys = Object.keys(this.state.current)
    this.state.current = {}
    this.save()
    return keys
  }
}

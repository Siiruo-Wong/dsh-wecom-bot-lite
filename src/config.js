/**
 * 配置生效语义:一次保存之后,哪些参数能"就地"生效,哪些必须换 agent / 换会话。
 *
 * 分三类:
 * - 连接类(凭据、地址、心跳、重连、超时):只影响 WSClient,重建长连接即可;
 * - agent 类(provider / model / maxTokens):在 agents.create / agents.resume 时
 *   通过 agentOptions 交给 agent,并固化在会话的 request/header 里。活着的 agent
 *   不会自己改,必须先释放句柄,下一条消息 resume 时才带上新值;
 * - 会话头类(workspace / sessionIdPrefix / botId):cwd 和会话 id 在会话创建时
 *   写进持久化头部,resume 也沿用旧值。想真正生效只能换一条新会话。
 *
 * 纯函数,方便单测;不要在这里读 ctx 或 IO。
 */

/** 只影响长连接的字段(变化 → 重建连接)。 */
export const CONNECTION_KEYS = [
  'botId',
  'botSecret',
  'wsUrl',
  'scene',
  'heartbeatIntervalMs',
  'reconnectBaseDelayMs',
  'maxReconnectAttempts',
  'maxAuthFailureAttempts',
  'requestTimeoutMs',
]

/** 交给 agentOptions 的字段(变化 → 释放活着的 agent,下条消息按新值重建)。 */
export const AGENT_KEYS = ['provider', 'model', 'maxTokens']

/** 固化在会话头里的字段(变化 → 换新会话,否则 resume 会沿用旧值)。 */
export const SESSION_KEYS = ['workspace', 'sessionIdPrefix', 'botId']

/**
 * 判断一组键里是否有值变化。
 * @param {object} prev - 变更前配置
 * @param {object} next - 变更后配置
 * @param {readonly string[]} keys - 关注字段
 * @returns {boolean} 是否有变化
 */
export function anyChanged(prev, next, keys) {
  return keys.some((key) => !Object.is(prev?.[key], next?.[key]))
}

/**
 * 根据前后两份配置算出需要执行的动作。
 * @param {object} prev - 变更前配置快照
 * @param {object} next - 变更后配置快照
 * @returns {{ rebuildConnection: boolean, evictAgents: boolean, rotateSessions: boolean }} 动作
 */
export function planConfigUpdate(prev, next) {
  const rotateSessions = anyChanged(prev, next, SESSION_KEYS)
  return {
    rebuildConnection: anyChanged(prev, next, CONNECTION_KEYS),
    // 换会话本身也会释放 agent,不必重复标记
    evictAgents: !rotateSessions && anyChanged(prev, next, AGENT_KEYS),
    rotateSessions,
  }
}

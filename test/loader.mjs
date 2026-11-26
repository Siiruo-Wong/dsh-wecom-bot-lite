/**
 * 模块解析钩子:把插件的三个外部依赖换成测试桩。
 * - @deepseek-ai/cordis / @deepseek-ai/schemastery 指向 app.asar 内的包,
 *   plain node 解析不了,这里用最小桩替代;
 * - @wecom/aibot-node-sdk 换成不联网的假 WSClient,便于断言发出的流。
 */

/** 说明符 → 桩文件 */
const MAP = new Map([
  ['@deepseek-ai/cordis', './stubs/cordis.mjs'],
  ['@deepseek-ai/schemastery', './stubs/schemastery.mjs'],
  ['@wecom/aibot-node-sdk', './stubs/wecom-sdk.mjs'],
])

/**
 * @param {string} specifier - 被导入的模块
 * @param {object} context - 解析上下文
 * @param {(specifier: string, context: object) => Promise<object>} next - 默认解析
 * @returns {Promise<object>} 解析结果
 */
export async function resolve(specifier, context, next) {
  const stub = MAP.get(specifier)
  if (stub !== undefined) {
    return { url: new URL(stub, import.meta.url).href, shortCircuit: true }
  }
  return next(specifier, context)
}

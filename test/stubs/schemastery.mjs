/**
 * 测试用的 schemastery 桩:只提供链式调用,不校验。
 */

/**
 * 造一个任意链式调用都返回自身的占位 schema。
 * @returns {object} 占位 schema
 */
function chain() {
  const schema = {
    default: () => schema,
    volatile: () => schema,
    required: () => schema,
    min: () => schema,
    max: () => schema,
    step: () => schema,
    description: () => schema,
  }
  return schema
}

export default {
  string: chain,
  natural: chain,
  boolean: chain,
  number: chain,
  object: chain,
}

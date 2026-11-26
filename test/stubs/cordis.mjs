/**
 * 测试用的最小 cordis 桩:插件只用到 Service 基类与 Service.init 符号。
 */

/** 插件初始化符号(形态与 cordis 一致)。 */
const init = Symbol.for('dsh.service.init')

export class Service {
  static init = init

  /**
   * @param {object} ctx - 宿主上下文
   * @param {string} [name] - 服务名
   */
  constructor(ctx, name) {
    this.ctx = ctx
    if (name) ctx[name] = this
  }
}

export default Service

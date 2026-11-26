# dsh-wecom-bot-lite

企业微信智能机器人插件（长连接模式），跑在 DeepSeek Harness 里：企微里私聊机器人或群里 @ 它，
驱动一条 dsh agent 会话（能调工具、读写文件、跑命令），跑完把答复回推企微。

- 纯 ESM，**没有构建步骤**，改了源码重启 DSH 就生效
- 配置语义有单测钉着：`node --test`（覆盖"保存后哪些换 agent、哪些换会话、哪些就地生效"）
- 协议层用官方 `@wecom/aibot-node-sdk`（认证/心跳/指数退避重连都交给它）
- 会话按「私聊用户 / 群」隔离，默认续当前会话；回复带 `📎 会话 #N`，重启后 `resume` 续上
- 单轮超时只中止当轮，不销毁会话、不丢上下文
- 长任务超过 7 分钟自动发「仍在处理」，避免企微回复窗口过期
- **侧边栏 Plugins → 企业微信机器人** 有原生配置页，保存即生效
- 插件自身故障不会拖垮应用启动（见文末「启动韧性」）

## 会话号

- 每个私聊/群默认续当前会话；每条最终回复以 `📎 会话 #N` 开头
- 发 `/new`（或 `#new`）新建一个会话并分配递增号；`/new 你好` 可以直接带正文开始
- 发 `#N` 切换到该会话；只允许切到**当前企微会话拥有的号**，跨会话会被拒绝
- 会话号、归属和当前指向持久化在 `$DSH_HOME/wecom-lite/state-<botId hash>.json`，重启不归零
- GUI 里的会话标题会显示为「企微 #N」

## 图形界面配置（推荐）

1. 打开 DSH 桌面端，点侧边栏 **Plugins**。
2. 在 **Installed plugins** 里点 **企业微信机器人**，进入 bundle 详情页。
3. 配置表单在描述下方；填 `Bot ID` / `Bot Secret`，按需填模型和工作目录，点 **保存**。

> 这是第三方 bundle 的规范配置位（`plugins.bundle.config`，按 package 名 keyed），
> 和官方内置插件的 `plugins.item`（Built-in plugin settings）分开；不会混进官方分组。

保存后（各字段生效方式不同，别混着记）：

| 字段 | 保存后发生什么 |
|---|---|
| `botId` / `botSecret` / `wsUrl` / 心跳 / 重连 / 超时 | 立即重建长连接，不用重启 |
| `provider` / `model` / `maxTokens` | 释放当前 agent 句柄；下一条消息 `resume` 时带上新值，**上下文保留**，不用开新会话 |
| `workspace` / `sessionIdPrefix` | 会话头里固化，只能换新会话：清空当前会话号指向，下一条消息分配新的 `#N`（旧会话仍可用 `#N` 切回） |
| `taskPrefix` / `inputLimitChars` / `maxQueueDepth` / `promptTimeoutMs` / `thinkingHint` / `replyLimitBytes` | 就地生效，下一条消息立刻按新值执行 |

> 正在跑的那一轮不会被配置保存打断：需要换 agent / 换会话的变更会等本轮收尾后执行。

- 所有字段都会回显；Secret 明文显示实际值，清空并保存表示移除

**模型下拉**：Provider / Model 是下拉框，数据来自 `session.modelCatalog`
（与聊天里的模型选择器同源），选项与聊天模型选择器完全一致；
留空表示跟随部署默认，第一项会显示默认的 `Provider / Model` 名称。
模型目录变化（登录、改 key、改模型配置）会自动刷新。

配置写入当前 profile 的 `cordis.patch.yml` 里 `wecom-bot-lite` 的 `config` 覆盖行，
由 DSH 的设置服务统一管理，和官方插件配置页走同一条链路。

## 安装与 profile

插件是一个 **bundle**：`cordis.patch.yml` 只负责插入 `wecom-bot-lite` 条目，
配置值全部由 profile patch 的 `config` 覆盖提供。因此：

- 即使 profile patch 被重置，条目仍在（不会整块消失），只是回到未配置状态
- `~/.dsh/cordis.patch.yml`（home 级）不再需要插入项，也不会再和 `dsh web` 抢长连接

把包加入某个 profile：

```sh
dsh plugin --profile desktop add /Users/yakin/Documents/effect_all_project/tools/dsh-wecom-bot-lite
```

并在该 profile 的 `package.json` 的 `dsh.profile.bundles` 里加入：

```json
"dsh-wecom-bot-lite"
```

> 本机开发时，`node_modules/@deepseek-ai/{cordis,schemastery}` 指向桌面端 0.2.x 自带的
> 同版本包（`/Applications/DeepSeek Harness.app/.../app.asar/dsh/node_modules/...`），
> 避免插件解析到旧的本地源码依赖。换机器或换安装位置时，把这两个软链重新指到
> 对应版本的 DSH 安装目录即可。

配置文件方式（等价于 GUI 写入的内容）：

```yaml
# ~/.dsh/profiles/desktop/cordis.patch.yml
- id: wecom-bot-lite
  name: dsh-wecom-bot-lite
  config:
    botId: <企微后台 → 智能机器人>
    botSecret: <同上>
    provider: deepseek-official   # 可省略，省略则用部署默认
    model: deepseek-flash         # 可省略
    workspace: /path/to/workdir   # agent 的工作目录
```

### 可编辑字段（GUI / volatile）

| 键 | 说明 |
|---|---|
| `botId` / `botSecret` | 企微长连接凭据；Secret 明文回显 |
| `provider` / `model` | 留空跟随部署默认；保存后下一轮消息生效（重建 agent，上下文保留） |
| `workspace` | agent 工作目录；留空用进程工作目录；cwd 按会话固化，改动会换新会话 |
| `maxTokens` | 单次输出上限；`0` 不限制 |
| `taskPrefix` | 拼在每条用户消息前的人设/约束 |

### 装配字段（配置文件；不在卡片里展示）

| 键 | 默认值 | 说明 |
|---|---|---|
| `wsUrl` | `wss://openws.work.weixin.qq.com` | 私有化部署才改 |
| `scene` | — | 长连接认证场景值（可选） |
| `heartbeatIntervalMs` | `30000` | 心跳间隔 |
| `reconnectBaseDelayMs` | `1000` | 重连基础延迟（指数退避） |
| `maxReconnectAttempts` | `999999` | 断线最大重连次数 |
| `maxAuthFailureAttempts` | `5` | 认证失败重试上限 |
| `requestTimeoutMs` | `10000` | 请求超时 |
| `thinkingHint` | `🤔 正在思考,请稍候…` | 占位文案，空串关闭 |
| `inputLimitChars` | `4000` | 单条入站文本上限 |
| `replyLimitBytes` | `16000` | 单条回复字节上限（≤20480） |
| `maxQueueDepth` | `3` | 每会话排队深度 |
| `promptTimeoutMs` | `1800000` | 单轮超时（30 分钟） |
| `sessionIdPrefix` | `wecom-lite` | 会话 id 前缀，避免与 GUI 会话撞 |
| `ignoreNonText` | `true` | 语音/文件/视频静默忽略（图片和图文混排不走这个开关，见下节） |

## 启动韧性

DSH 0.2.x 的 web boot 会把**任何**未激活的浏览器条目视为致命错误（`web boot: 1 entry did not activate`）。
本插件因此遵守两条规则：

1. **浏览器半边不声明必需服务**：模块级 `inject = []`，用 `ctx.inject([...])` 开可选子 fiber。
   服务没来、插件被禁用、配置页注册失败，都只会让子 fiber 等待或记录警告，条目本身始终 ACTIVE。
2. **apply 内全量兜底**：任何异常在浏览器端被吞吐并 `console.warn`，不会冒泡成 boot 失败。

Host 侧同样不阻塞启动：不再用 `static inject = ['agents']`，而是在可选子 fiber 里等 `agents`；
没有凭据时只打日志、不建连接；长连接启动失败也只记录错误。Host 条目本身不属于启动必需集合。

## 排错

日志：`$DSH_HOME/logs/wecom-bot-lite.log`

| 现象 | 排查 |
|---|---|
| 没有日志文件 | 插件没被加载：确认 profile 依赖和 `dsh.profile.bundles` 都包含 `dsh-wecom-bot-lite`，重启过 DSH |
| 配置页不出现 | profile patch 里没有 `wecom-bot-lite` 的 `config` 行；或 home patch 还残留同名 insert |
| `WS_AUTH_FAILURE_EXHAUSTED` | botId/botSecret 不对或已重置 |
| 连接反复断开 | 同一个 botId 是否还有另一条长连接（比如 `dsh web` 也挂了机器人） |
| 收到消息但没回复 | 看日志里是否有 `会话 ... 派发失败`，多半是 provider/model 写错 |
| 改了模型/目录没生效 | 先确认桌面端重启过（新插件代码要重启才加载）；再看日志 `已启动(... model=...)` 是否是新值 |
| 启动报 `entry did not activate` | 用 `dsh-wecom-bot-lite` 0.2.0+；旧版浏览器半边引用已移除的 `settingsScope` |

### 图片消息

企微发来的图片（含图文混排）会走完整链路：长连接收到 `message.image` → 用 SDK 的
`downloadFile(url, aeskey)` 下载并 AES 解密 → 魔数识别 png/jpeg/webp/gif → 存进
`ctx.attachments` → 作为 `{ type: 'image', attachment }` 块和文字一起送进会话。

前提是**当前模型声明了图片输入**：pi-ai provider 的 model 条目里加

```yaml
models:
  - id: deepseek-v4.1-flash
    name: DeepSeek V4.1 Flash
    input: ["text", "image"]
```

没声明时插件会先查 `llm.resolveModelInfo()`，直接回一句"当前模型只吃文字"，不再没反应。
语音/文件/视频仍按 `ignoreNonText` 处理。

## 0.2.1 变更（配置生效修复）

| 字段 | 修复前 | 修复后 |
|---|---|---|
| `provider` / `model` / `maxTokens` | 只有新会话生效；活着的 agent 一直用旧模型 | 保存即释放 agent 句柄，下一条消息 `resume` 带新值（上下文保留） |
| `workspace` / `sessionIdPrefix` / `botId` | 只有新会话生效；resume 沿用旧 cwd / 旧 id | 轮换会话号，下一条消息用新会话（旧会话仍可 `#N` 切回） |
| `thinkingHint` / `replyLimitBytes` / `ignoreNonText` | 缓存在长连接里，要等重连/重启 | 长连接实时读配置，保存即生效 |
| 正在跑的一轮 | —— | 不打断，变更排到本轮收尾后执行 |

另外：

- 删除 `profiles/web` 里残留的 `dsh-wecom-bot` 插入（和 desktop 抢同一个 botId，且把 provider/model 写死在 patch 里）
- 新增 `test/`：`node --test` 共 31 个用例，钉住"哪些换 agent、哪些换会话、哪些就地生效"

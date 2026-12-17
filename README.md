# dsh-deepseek-usage

DeepSeek Harness（DSH）插件，用于在界面中实时显示 DeepSeek API 账户余额与每轮对话花费，帮助用户掌握账户额度与使用成本。

## 功能特性

### 侧边栏余额

- 在 DSH 侧边栏底部（「设置」入口旁）实时显示 DeepSeek API 余额，默认每 60 秒自动刷新。
- 点击余额条目可展开余额明细，查看充值余额与赠送余额，并支持手动刷新。
- 侧边栏收窄为图标栏时，余额以彩色状态点显示。

### 对话花费

- 在每轮对话底部的信息栏中显示**本轮花费**（人民币），数据来源于会话日志中 provider 上报的实际 usage，而非界面估算。
- 同一行显示**任务总花费**，汇总当前会话全部已计价轮次的花费。
- 两个胶囊均可点击展开费用明细，当前展开的胶囊会高亮显示；同一行同时只展开一个面板。
- 明细面板右上角提供「关闭」按钮，也可按 `Esc` 关闭。

### 费用明细

明细面板以「项目 / tokens / 单价」三列展示：

- **本轮花费明细**：未命中输入、缓存命中输入、缓存写入、输出、其中思考的 tokens 与单价，以及模型、时段（高峰价 / 低谷价）、步数、搜索请求次数与计费方式。
- **任务总花费明细**：汇总整场会话的 tokens、金额、步数、已计价轮次与搜索请求；各轮单价一致时显示具体单价，不一致时显示「多档」；时段全部相同时显示「高峰价」或「低谷价」，混合时显示「高峰+低谷」；模型去重后依次列出。

## 界面说明

每轮对话底部显示：

```
本轮花费 ¥0.6111    任务总花费 ¥0.7345
```

「本轮花费」展开后的示例：

```
项目          tokens      单价
未命中输入    196,882     ¥2 / 百万
缓存命中输入  1,251,840   ¥0.04 / 百万
缓存写入      0           ¥2 / 百万
输出          20,902      ¥8 / 百万
其中思考      4,096
模型          deepseek-flash  高峰价
步数          7
搜索请求      3 次        ¥5 / 千次
```

「任务总花费」展开后显示整场会话的汇总表格，包含上述全部项目，并额外显示模型列表、时段、「已计价轮次」以及搜索请求合计。搜索请求不在按次计费窗口内时，单价列显示「按 token 计费」。

## 环境要求

| 项目 | 要求 |
|---|---|
| 操作系统 | Windows / macOS / Linux 均可 |
| DSH | 版本 `0.2.2-rc.1` 及以上、`0.3.0` 以下（`engines.dsh: ^0.2.2-rc.1`）；需要带 Web 界面的 profile（`desktop` 或 `web`），headless / SDK profile 不生效 |
| Node.js | ≥ 22.19 |
| DeepSeek 凭据 | 官方 provider 的 API Key，保存在 `~/.dsh/.credentials.yaml` 的 `DEEPSEEK_API_KEY`，或同名环境变量 |
| 模型渠道 | 仅支持官方 DeepSeek（`deepseek-official`） |
| 依赖 | 零运行时依赖：宿主侧不 import 第三方包，浏览器侧仅使用 DSH 提供的 `react` |

## 安装

包名为 **`@blackthunder2191026/dsh-deepseek-usage`**。以下命令以 `desktop` profile 为例，请按实际情况替换 profile 名称。

### 从 npm 安装（推荐）

```sh
npx @deepseek-ai/dsh plugin --profile desktop add @blackthunder2191026/dsh-deepseek-usage
```

### 从插件市场安装

在 DSH 插件市场中搜索 `dsh-deepseek-usage`，或直接粘贴完整包名 `@blackthunder2191026/dsh-deepseek-usage` 后安装。

### 从 GitHub 源码安装

```sh
npx @deepseek-ai/dsh plugin --profile desktop add github:BlackThunder2191026/dsh-deepseek-usage
```

pnpm 默认会拦截 Git 依赖的构建脚本。本插件没有编译步骤，但提供了安装钩子 `tools/prepare.mjs` 用于检查包文件完整性；若安装时被拦截，可在该 profile 的 `pnpm-workspace.yaml` 中添加：

```yaml
allowBuilds:
  '@blackthunder2191026/dsh-deepseek-usage': true
```

### 从 GitHub Releases 安装

从 [Releases](https://github.com/BlackThunder2191026/dsh-deepseek-usage/releases) 下载 `blackthunder2191026-dsh-deepseek-usage-<版本>.tgz`，在下载目录执行：

```sh
npx @deepseek-ai/dsh plugin --profile desktop add ./blackthunder2191026-dsh-deepseek-usage-<版本>.tgz
```

> 使用 tarball 安装后请保留该 `.tgz` 文件，profile 的 `package.json` 会以 `file:` 方式引用它。

### 从旧版本升级

旧版本包名为不带 scope 的 `dsh-deepseek-usage`，DSH 会将其视为不同插件，请先移除旧包再安装新包：

```sh
npx @deepseek-ai/dsh plugin --profile desktop remove dsh-deepseek-usage
npx @deepseek-ai/dsh plugin --profile desktop add @blackthunder2191026/dsh-deepseek-usage
```

### 重启 DSH

安装或升级完成后，需要重启 DSH 使插件生效。

## 验证安装

安装并重启 DSH 后，打开 DSH 的 Web 界面，侧边栏底部应出现余额条目，任意一轮对话结束后该轮底部应出现「本轮花费」和「任务总花费」。

宿主侧路由 `/deepseek-usage/summary` 会先经过 DSH Connection 的 Host/Origin 与浏览器会话校验（较旧宿主用 `connection.requestRejection`，较新宿主用 `connection.admit`）。因此未登录的普通 `curl` 会得到 401，这是预期行为，也说明路由不再对任意本地请求开放：

```sh
curl -i "http://127.0.0.1:<端口>/deepseek-usage/summary?debug=1"
```

需要查看返回体时，请在已登录 DSH 界面的浏览器控制台执行同源查询：

```js
fetch('/deepseek-usage/summary?debug=1').then((r) => r.json())
```

正常情况下返回 `{"ok":true,...,"balance":{...}}`；带 `debug=1` 时还会返回折叠诊断信息，包括是否找到会话、读取的事件数与计算出的轮次数。`debug.diagnostics.reason` 为 `ok` 表示链路正常。

## 配置

插件在 profile 的 `cordis.patch.yml` 中以行 id `deepseek-usage` 注册。配置以整段替换方式生效，需要完整重述所需字段：

```yaml
- id: deepseek-usage
  name: '@blackthunder2191026/dsh-deepseek-usage'
  config:
    apiKeyEnv: DEEPSEEK_API_KEY   # 凭据引用名，同时作为环境变量名
    baseURL: https://api.deepseek.com
    currency: CNY                 # 余额币种；价目表也使用该币种，不做换算
    balanceTtlMs: 30000           # 余额缓存时长
    defaultModel: deepseek-flash  # 价目表未包含的模型使用此配置
    maxTurns: 300                 # 单次返回的最大轮次数
    models:                       # 单位：元 / 百万 tokens（官方中文定价页）
      deepseek-flash:
        hit:    { peak: 0.04, offPeak: 0.02 }
        miss:   { peak: 2,    offPeak: 1 }
        output: { peak: 8,    offPeak: 4 }
      deepseek-v4-pro:
        hit:    { peak: 0.3,  offPeak: 0.15 }
        miss:   { peak: 9,    offPeak: 4.5 }
        output: { peak: 27,   offPeak: 13.5 }
    search:                       # 单位：元 / 千次成功请求（仅按次计费窗口内）
      perThousand: 5              # 设为 0 则不计搜索请求费
```

当 DeepSeek 调整价格时，请对照官方中文定价页 <https://api-docs.deepseek.com/zh-cn/quick_start/pricing/> 更新 `models` 与 `search`。

## 计费口径

- 数据来自会话日志中 provider 真实上报的 usage（`assistant/message.usage`）。
- 每轮花费按以下方式计算（价格单位为元 / 百万 tokens）：

  ```
  花费(CNY) = 未命中输入 × miss价
            + (缓存命中输入 + 缓存写入) × hit价
            + 输出 × output价
            + 窗口内搜索请求次数 / 1000 × 搜索价
  ```

  其中缓存写入按缓存未命中价计算。价目表直接采用 DeepSeek 官方中文定价页，以人民币计价，不做任何汇率换算。

### 单价表（单位：元 / 百万 tokens）

| 模型 | 缓存命中（高峰 / 低谷） | 缓存未命中（高峰 / 低谷） | 输出（高峰 / 低谷） |
|---|---:|---:|---:|
| `deepseek-flash` | 0.04 / 0.02 | 2 / 1 | 8 / 4 |
| `deepseek-v4-pro` | 0.3 / 0.15 | 9 / 4.5 | 27 / 13.5 |

### 高峰与低谷时段

- 高峰时段：北京时间周一至周五 09:00–12:00 与 14:00–18:00（即 01:00–04:00 与 06:00–10:00 UTC）。
- 其余时段（含周末）为低谷时段，费率为高峰时段的一半。
- 中国法定节假日无法自动识别，节假日期间将按高峰价计算，结果会略偏高。

### 搜索请求计费

- 独立 Search / Fetch API 按 5 元 / 1,000 次成功请求计费。
- 模型调用触发的服务端搜索 / 抓取请求：官方规定 2026-11-01 00:00 至 2026-11-18 12:00（北京时间）按次计费，自 2026-11-18 12:00 起不再按次收费，其结果并入上下文并随模型 Token 用量计费。
- 本插件只对上述时间窗口内会话日志中的 `web/deepseek-search-llm-request` 事件加收请求费；窗口之后搜索请求行的单价列显示「按 token 计费」。

### 计价时点与安全

- 只有已经结束的轮次才会计价；进行中的轮次显示「花费统计中…」，结束后自动出现金额。
- API Key 仅在宿主侧通过 `ctx.credentials` 读取，不会下发到浏览器；浏览器只请求同源的 `/deepseek-usage/summary`。
- `/deepseek-usage/summary` 在读取余额或会话数据前先调用 `ctx.connection.requestRejection(req)`（宿主没有该方法时退回 `admit(req)`），执行 DSH 宿主的 Host/Origin 与浏览器认证校验；未通过返回 401/403，缺少准入服务时以 503 失败关闭，不会返回任何余额或轮次数据。

## 常见问题

| 现象 | 处理方式 |
|---|---|
| 插件市场提示只能安装已发布到 npm 的插件 | 确认安装的是 `@blackthunder2191026/dsh-deepseek-usage` 的 npm 版本，或改用命令行从 npm 安装 |
| 界面出现两套余额栏 | 旧包 `dsh-deepseek-usage` 与新包同时存在，移除旧包后重启 DSH |
| 侧边栏没有余额 | 确认 profile 带有 Web 界面且宿主侧正常加载；访问 `?debug=1` 检查路由是否有响应 |
| 余额显示不可用 | 确认已配置 `DEEPSEEK_API_KEY`，且使用官方 DeepSeek provider |
| 每轮显示「本轮进行中，结束后计价」 | 该轮尚未结束，属于正常状态；若轮次结束后仍显示「本轮未计价」，请反馈完整提示文案 |
| 启动时报 `declares no dsh.bundle` | 包安装不完整，请重新安装 |
| 安装时报 ENOENT 并指向某个 `.tgz` | profile 引用的 tarball 已被删除；重新下载该文件或重新安装 |
| 修改代码或配置后不生效 | 宿主侧改动需要重启 DSH；浏览器侧改动后需刷新页面 |

## 已知限制

- 余额接口不返回 token 明细，花费由本地价目表推算；DeepSeek 调整价格后需要手动更新配置中的 `models` 与 `search`。
- 搜索请求费仅统计日志中可见的 `web/deepseek-search-llm-request` 事件；`web_fetch` 在本地日志中没有对应事件，独立 Search / Fetch API 的调用也不可见，因此相关部分可能低估。
- 中国法定节假日无法自动识别，节假日期间按高峰价计算。
- 余额接口返回的币种若与 `currency` 配置不一致，会退化为接口返回的第一个币种，此时金额仅供参考。
- 单次返回最多 `maxTurns`（默认 300）轮，更早的轮次不在响应中。

## 本地校验（开发者）

```sh
npm run verify        # 客户端、渲染与组合校验
npm run selfcheck     # 发布前敏感信息与元数据检查
```

## 开源许可

[MIT](./LICENSE)

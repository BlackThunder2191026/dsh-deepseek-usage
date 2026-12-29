#!/usr/bin/env node
/**
 * 生成可直接交付的发布文件夹 release/。
 *
 * 内容：
 *   release/<name>-<version>.tgz   插件本体
 *   release/安装说明.md            这一版的安装与排错说明（含真实校验值）
 *
 * 为什么要有这一步：交付物需要「一个文件夹就够」，但 tarball 本身对非开发者不友好。
 * 校验值必须由脚本现算——手抄的哈希过一版就失效。
 *
 * 用法：npm run release
 */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const tarballName = `${pkg.name.replace('@', '').replace('/', '-')}-${pkg.version}.tgz`;
const dist = join(ROOT, 'dist');
const release = join(ROOT, 'release');

console.log(`打包 ${pkg.name}@${pkg.version}`);

/**
 * 定位 npm 的 CLI 入口。
 *
 * 不要直接 spawn `npm.cmd`：Node 出于安全修复（CVE-2024-27980）已不再允许
 * 不带 shell 地执行 .cmd 批处理，会抛 spawnSync EINVAL。改成用当前 node
 * 执行 npm 自己的 .js 入口，既避开批处理，也不再依赖 PATH 里有没有 npm。
 */
const findNpmCli = () => {
  const candidates = [
    join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const candidate of candidates) {
    try {
      readFileSync(candidate);
      return candidate;
    } catch {
      // 换下一个候选
    }
  }
  return null;
};

const npmCli = findNpmCli();
if (!npmCli) {
  console.error('error: 找不到 npm 的 CLI 入口，无法打包');
  process.exit(1);
}

// 1. npm 自己打一次包，确保产物就是 npm 会发布的那一份。
mkdirSync(dist, { recursive: true });
const packArgs = [npmCli, 'pack', '--pack-destination', dist];
// 受限环境（如沙箱）里默认缓存目录不可写时，用 NPM_CONFIG_CACHE 指到别处。
if (process.env.NPM_CONFIG_CACHE) packArgs.push('--cache', process.env.NPM_CONFIG_CACHE);
execFileSync(process.execPath, packArgs, { cwd: ROOT, stdio: 'ignore' });

const tarballPath = join(dist, tarballName);
const bytes = readFileSync(tarballPath);
const sha256 = createHash('sha256').update(bytes).digest('hex');
const sha1 = createHash('sha1').update(bytes).digest('hex');
console.log(`  ${tarballName}  ${(bytes.length / 1024).toFixed(1)} kB`);
console.log(`  SHA256 ${sha256}`);
console.log(`  SHA1   ${sha1}`);

// 2. 组装交付文件夹。每次重建，避免残留上一个版本的 tgz 造成误解。
rmSync(release, { recursive: true, force: true });
mkdirSync(release, { recursive: true });
copyFileSync(tarballPath, join(release, tarballName));

const notes = `# dsh-deepseek-usage ${pkg.version} — 发布包

在 DeepSeek Harness 侧边栏显示 DeepSeek 账户余额，并在**每一轮对话底部**显示该轮花费与任务总花费（两个胶囊均可点开明细，当前展开的胶囊会高亮，明细框带「关闭」按钮）。适配 DSH 0.4；两个明细面板都分为「任务调度模型花费」与「自动审查花费」两个带小计的分组，胶囊显示的是两类花费之和。

本文件夹里的 \`${tarballName}\` 就是完整插件。

---

## 一、安装

### 方式 A：直接装这个文件（不依赖网络上的包，最稳）

在存放本 tgz 的目录里执行：

\`\`\`
npx @deepseek-ai/dsh plugin --profile desktop add ./${tarballName}
\`\`\`

\`--profile desktop\` 改成你实际用的 profile 名（官方桌面版就是 \`desktop\`；\`dsh web\` 用你自己的那个名字）。

### 方式 B：从 npm 装

\`\`\`
npx @deepseek-ai/dsh plugin --profile desktop add ${pkg.name}
\`\`\`

### 装完必须重启 dsh

不重启插件不会被加载，界面上不会出现任何东西。

---

## 二、从旧版本升级的必做一步

如果你之前装过**不带 scope** 的旧包（名字是 \`dsh-deepseek-usage\`），先把它移除，否则侧边栏会出现两套余额栏：

\`\`\`
npx @deepseek-ai/dsh plugin --profile desktop remove dsh-deepseek-usage
\`\`\`

---

## 三、前置要求

| 要求 | 说明 |
|---|---|
| DSH 版本 | ${pkg.engines?.dsh ?? '^0.4.0-rc.1'}（0.4.0-rc.1 及以上、0.5.0 以下） |
| 带 Web 界面的 profile | 官方桌面版，或 \`dsh web\` |
| 提供商 | 主对话与余额只支持 \`deepseek-official\`，且已配好 API Key；自动审查使用本地模型时只统计 tokens、不计价 |
| Node.js | ${pkg.engines?.node ?? '>=22.19'} |

插件零运行时依赖、无构建步骤，源码即产物；API Key 只在 Host 侧读取，不会下发到浏览器。

---

## 四、验证安装成功

重启后侧边栏底部应出现余额条目，点开可见余额明细；任意一轮对话结束后，该轮底部会出现「本轮花费」和「任务总花费」两个胶囊，点哪个就展开哪个的明细，展开的胶囊高亮，明细框右上角有关闭按钮。每个明细面板顶部是「任务调度模型花费」分组及其右侧小计，底部是「自动审查花费 · N 次」分组及其右侧小计；胶囊显示的金额是两部分小计之和。没有审查请求的新宿主轮次显示 0 次与 ¥0.0000；任务总花费面板汇总整场会话的两类花费。未认证的本地 HTTP 请求应返回 401。

---

## 五、排错

| 现象 | 原因与处理 |
|---|---|
| 侧边栏没有余额 | 没重启 dsh；或 profile 不是 Web 类型 |
| 有余额但没有每轮花费 | 该轮还没结束（只对已结束的轮次计价）；或 provider 不是 \`deepseek-official\` |
| 出现两套余额栏 | 旧的 \`dsh-deepseek-usage\` 还在，按第二节移除 |
| 余额显示不出来 | 没配 \`DEEPSEEK_API_KEY\`，或 key 无效/欠费 |

---

## 六、计费口径

- token 数据取自会话日志里 provider 真实上报的 usage，不是插件自己估算
- token 价目表取自官方中文定价页，单位**元 / 百万 tokens**，与余额同币种，**插件内没有任何汇率换算**
- 高峰时段为北京时间周一至周五 09:00–12:00、14:00–18:00；其余时段（含周末）为低谷，费率减半
- **搜索/抓取请求费只存在于北京时间 2026-11-01 00:00 ~ 2026-11-18 12:00**：官方标价 5 元 / 1,000 次，插件折算为 **0.005 元 / 次** 并直接按「计费次数 × 0.005 元」计入花费，明细单价列显示「¥0.005 / 次」；自 2026-11-18 12:00 起工具调用本身免费，返回内容按模型 Token 用量计费（已含在 token 三行里）
- 插件按会话日志里可见的 DeepSeek 搜索请求计数并按其事件时间判断是否在窗口内；窗口后的搜索行显示「按 token 计费」；抓取与独立 API 调用不在日志中，未计入
- 中国法定节假日无法自动识别，那几天会按高峰计算（偏高）
- 只对**已结束**的轮次计价
- **任务调度模型与自动审查分列**：每个轮次发布 \`schedulerAmount\`（任务调度模型花费，含窗口内搜索请求费）与 \`autoReview.amount\`（自动审查花费），胶囊金额 \`amount = schedulerAmount + autoReview.amount\`；无审查请求的轮次带零值 autoReview 记录
- **自动审查**：插件监听 \`llm/stream\` 中 \`purpose: 'auto-review'\` 的请求，按审查模型与当时时段以同一张价目表计价，并单独列出未命中输入 / 缓存命中输入 / 缓存写入 / 输出 / 其中思考 tokens；非 DeepSeek 且未配置价格的审查模型只统计 tokens 并标注「未计价」。审查用量保存在 \`~/.dsh/state/dsh-deepseek-usage/auto-review.json\`，重启后保留；安装前的历史审查与删除该文件后的记录无法补回

---

## 七、文件校验

\`\`\`
SHA256   ${sha256}
SHA1     ${sha1}
\`\`\`

Windows 上核对：

\`\`\`
certutil -hashfile ${tarballName} SHA256
\`\`\`
`;

writeFileSync(join(release, '安装说明.md'), notes, 'utf8');

console.log(`\nrelease/ 已生成：`);
console.log(`  ${tarballName}`);
console.log(`  安装说明.md`);

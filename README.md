# DSH Almighty Plugin

> FUA Studio 出品 · 包名 `dsh-fua-almighty-plugin`

<div align="center">
  <img src="assets/banner.svg" alt="DSH Almighty Plugin — 给 DSH 长任务装一个省钱大脑" width="100%" />

  <p>
    <a href="https://github.com/FUA-Studio/dsh-fua-almighty-plugin/releases"><img alt="release" src="https://img.shields.io/github/v/release/FUA-Studio/dsh-fua-almighty-plugin?style=flat-square&color=35e0ff" /></a>
    <a href="https://github.com/FUA-Studio/dsh-fua-almighty-plugin/actions/workflows/ci.yml"><img alt="ci" src="https://img.shields.io/github/actions/workflow/status/FUA-Studio/dsh-fua-almighty-plugin/ci.yml?branch=main&style=flat-square" /></a>
    <a href="https://awesome-dsh-plugin.com/p/FUA-Studio/dsh-fua-almighty-plugin/"><img alt="listed in awesome-dsh-plugin" src="https://img.shields.io/badge/listed%20in-awesome%20dsh%20plugin-2ea44f?style=flat-square&cb=20261220" /></a>
    <img alt="dsh" src="https://img.shields.io/badge/DSH-%3E%3D0.1.0-7c5cff?style=flat-square" />
    <img alt="deps" src="https://img.shields.io/badge/runtime%20deps-0-22c55e?style=flat-square" />
    <img alt="license" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
  </p>
  
[![dsh.so install · dsh 0.3.0-rc.2](https://cdn.dsh.so/badge/install/dsh-fua-almighty-plugin-fua-studio@0.3.0-rc.2.svg)](https://www.dsh.so/artifact/dsh-fua-almighty-plugin-fua-studio/?ref=badge-install)

  <h3>长任务不烧钱 · 不忘事 · 不瞎编</h3>
  <p>给 DeepSeek Harness 长任务装一个「省钱 + 记忆 + 证据」大脑。</p>
  <p><a href="#30-秒安装"><b>30 秒安装</b></a> · <a href="#实测不是口号">实测数据</a> · <a href="#为什么可以放心装">兼容性</a> · <a href="#english">English</a></p>
</div>

---

## 为什么装它

长任务最贵的不是模型本身，而是三件反复发生的事：

1. **重复读过的长日志**一遍遍塞回上下文；
2. **上个会话的约束和进度**全部忘光，重新梳理项目；
3. 模型说「做完了」，但**没有证据**，返工才发现没做对。

DSH Almighty Plugin 只做三件事：把长输出压到该有的长度；把项目事实记在本地；让「完成」必须带证据。

| 裸 DSH 长任务 | 装上 DSH Almighty |
|---|---|
| 90 KB 构建日志整段进上下文 | 头部 + 尾部 + 中段报错，完整日志落盘可回读 |
| 每个新会话重新认识项目 | 项目级记忆 + 检查点，跨会话接上进度 |
| 「已修复」只凭模型口述 | `verify` 没有证据不允许 pass |
| 花多少钱心里没数 | 按真实 token 估算人民币，默认 **¥5.00** 预算上限 |
| 插件冲突、配置被覆盖 | **只新增一行**，零运行时依赖，不改任何核心服务 |

> **一句话**：它不是又一个「上下文压缩器」，而是长任务的**账本 + 记忆 + 验收员**。

## 30 秒安装

DSH **没有官方中心商店**；插件通过 bundle/tarball 安装，靠社区目录 [awesome-dsh-plugin](https://awesome-dsh-plugin.com)（本插件已收录）与 GitHub Topic `dsh-plugin` 被检索。直接装 Release 包：

```bash
dsh plugin add https://github.com/FUA-Studio/dsh-fua-almighty-plugin/releases/download/v0.2.1/dsh-fua-almighty-plugin-0.2.1.tgz
```

装到指定 profile：

```bash
dsh plugin --profile web add https://github.com/FUA-Studio/dsh-fua-almighty-plugin/releases/download/v0.2.1/dsh-fua-almighty-plugin-0.2.1.tgz
```

从源码目录安装：

```bash
git clone https://github.com/FUA-Studio/dsh-fua-almighty-plugin.git
dsh plugin add ./dsh-fua-almighty-plugin
```

安装只是在 profile 的 `cordis.patch.yml` 里**新增一行**，不覆盖任何已有行：

```yaml
- insert:
    - id: fua-almighty
      name: dsh-fua-almighty-plugin
```

卸载：

```bash
dsh plugin remove dsh-fua-almighty-plugin
```

## 装上后，先敲这三条

```text
fua action="status"
```

看到预算、已省 token、记忆条数和当前检查点。

```text
fua action="checkpoint" summary="登录接口已完成" next="补 refresh token 轮换" open=["旧 token 迁移策略未定"]
```

每完成一个里程碑存一次，下个会话自动带上 `next` 和 `open`。

```text
fua action="verify" claim="登录接口已通过测试" method="npm test -- auth" result="pass" evidence="auth.spec.ts: 12 passed, 0 failed"
```

没有证据，`result="pass"` 会被拒绝。这是防幻觉的硬门槛，不是提示词。

## 实测不是口号

`npm run benchmark` 用 8 段典型长输出（构建日志、文件读取、`run_code` 结果、网页正文，含一次完全重复）跑真实压缩管线：

| # | 工具 | 原始 | 压缩后 | token 估算 | 节省 |
|---:|---|---:|---:|---:|---:|
| 1 | `ops_bash` | 90,390 | 3,908 | 22,598 → 977 | 96% |
| 2 | `read` | 36,103 | 6,079 | 9,026 → 1,520 | 83% |
| 3 | `run_code` | 84,251 | 5,184 | 21,063 → 1,296 | 94% |
| 4 | `ops_bash`（重复） | 90,390 | 333 | 22,598 → 84 | 100% |
| 5 | `web_fetch` | 28,085 | 5,144 | 7,022 → 1,286 | 82% |
| 6 | `ops_bash` | 55,141 | 3,915 | 13,786 → 979 | 93% |
| 7 | `read` | 25,550 | 5,856 | 6,388 → 1,464 | 77% |
| 8 | `run_code` | 78,181 | 5,183 | 19,546 → 1,296 | 93% |
| | **合计** | **488,091** | **30,602** | **122,027 → 8,902** | **93%** |

复现：

```bash
git clone https://github.com/FUA-Studio/dsh-fua-almighty-plugin.git
cd dsh-fua-almighty-plugin
npm test
npm run benchmark
```

压缩是**有损**的：保留头、尾和被省略中段里的 error/warning 行，摘要里写清楚省略了多少字符，完整原文落在 `.dsh-fua/spill/`。需要细节时读文件，不靠猜。重复输出按哈希直接去重。

## 它到底怎么工作

```text
工具执行
  └─ tools/post-execute
       ├─ 小于阈值：原样放行
       ├─ 超长：头 + 尾 + 报错行 + 完整 spill 路径
       └─ 与会话内最近结果相同：一行去重提示

assistant/message.usage
  └─ 累计 input / cacheRead / cacheWrite / output
       └─ 换算人民币 → 预算线提醒 → 可选硬停

fua remember / checkpoint / verify
  └─ 项目级 JSONL，跨会话
       └─ 下个会话自动注入 checkpoint + 预算
```

- **不改 LLM 请求**，不替换 compaction，不劫持工具结果之外的东西。
- **不碰** `value`、`additionalContexts`、图片/文件块；下游插件的 `block` 决定原样透传。
- **不联网**，不上传任何记忆或代码；所有数据只写当前项目下的 `.dsh-fua/`。

## 为什么可以放心装

| 风险 | DSH Almighty 的做法 |
|---|---|
| 覆盖别的插件配置 | bundle patch **只有一条 `insert`**，没有 `override` |
| 与 DSH 版本绑死 | 运行时 **0 个 `@deepseek-ai/*` import**，只用 Node 内置模块 |
| 某个钩子报错搞崩工具 | 所有 hook 全包 `try/catch`，失败就放行原结果 |
| 与别的 post-execute 插件打架 | 先 `await next()`，只在文本块上追加/替换，保留其余字段与块 |
| 与原生 compaction 冲突 | 互补：原生管对话摘要，DSH Almighty 管工具结果 + 项目记忆 + 证据 |
| 记忆串项目 | 相对 `memoryDir` 从 `session.header.cwd` 解析；切工作区自动重建存储 |
| 磁盘被 spill 撑爆 | `maxSpillFiles` 默认 200，超出按时间清理最旧文件 |
| 压缩后关键信息丢了 | 摘要明确写省略量；完整原文永远在 spill 文件里 |

工具名 `fua`、提示 section `FUA_GOVERNOR` / `FUA_CHECKPOINT` / `FUA_BUDGET` 都是唯一命名。若运行时不支持某个提示 API，只跳过对应上下文，工具和钩子继续工作。

## 配置

在 profile 的插件行里加 `config`，只写要改的字段：

```yaml
- id: fua-almighty
  name: dsh-fua-almighty-plugin
  config:
    budgetCny: 5
    hardStop: false
    requireReadBeforeEdit: true
    maxToolResultChars: 4000
    inputCnyPerM: 2
    cachedInputCnyPerM: 0.2
    cacheWriteCnyPerM: 2
    outputCnyPerM: 3
```

| 字段 | 默认 | 说明 |
|---|---:|---|
| `memoryDir` | `.dsh-fua` | 记忆/检查点/spill/预算目录；相对路径按**会话工作区**解析 |
| `maxToolResultChars` | 4000 | 未单列工具的输出压缩阈值 |
| `toolLimits` | 见下 | 按工具覆盖阈值，`0` 关闭该工具压缩 |
| `excludeTools` | `['fua','todo_write']` | 永不压缩的工具 |
| `dedupeWindow` | 12 | 最近多少次结果内做同内容去重，`0` 关闭 |
| `maxSpillFiles` | 200 | spill 文件上限，`0` 不清理 |
| `budgetCny` | 5 | 单会话预算（人民币） |
| `budgetWarnRatio` | 1.0 | 到达此预算比例即提示（1.0 = 预算线） |
| `hardStop` | false | 超预算后拒绝非只读工具 |
| `requireReadBeforeEdit` | false | 没读过已存在文件就拒绝 edit/write |
| `maxMemoryEntries` | 2000 | 记忆行数上限 |
| `maxMemoryBytes` | 2000000 | 记忆文件字节上限 |

默认 `toolLimits`：`read` / `ops_read_files` / `ops_inspect_local_file`: 8000，`run_code`: 6000，`ops_bash`: 4500，`web_fetch`: 6000，`web_search` / `grep` / `ops_grep`: 4000。

**关于 ¥5.00**：这是默认**预算上限**和**告警线**，不是「任何项目都只花五块」的魔法承诺。价格按你配置的 token 单价计算；到达 ¥5.00 即提示，`hardStop: true` 时超预算自动拒绝非只读工具。大型全栈任务可把 `budgetCny` 调到你能接受的数。

## 工具：`fua`

| action | 关键参数 | 用途 |
|---|---|---|
| `status` | — | 预算、节省量、记忆条数、检查点 |
| `remember` | `key,value,source,tags,confidence` | 记录持久事实；无 `source` 时置信度最高 0.55 |
| `recall` | `query,limit` | 检索记忆；不带 `query` 返回最近条目 |
| `checkpoint` | `summary,next,files,open` | 保存里程碑；省略 `open` 保留上次未完成项 |
| `verify` | `claim,method,result,evidence` | 记录验证；`result=pass` 必须有 `evidence` |
| `forget` | `key` | 删除某个键的全部记忆 |

## 数据在哪里

```text
.dsh-fua/
├── memory.jsonl          # 事实 / 验证 / 检查点，一行一条
├── checkpoint.json       # 当前检查点
├── spill/                # 压缩前的完整工具输出
├── auto/<session>.json   # 自动收集的 todo 和改过的文件
└── budget/<session>.json # 预算累计
```

相对 `memoryDir` 以会话的 `header.cwd` 为基准，而不是 DSH 服务进程的 `process.cwd()`；同一进程切换项目会重建存储，避免串记忆和串成本。建议把 `.dsh-fua/` 加进项目 `.gitignore`；团队共享时只提交确认过的事实。

## 常见问题

**会替代原生 compaction 吗？** 不会。原生 compaction 负责对话历史摘要；DSH Almighty 负责工具结果、项目记忆和完成证据，两者可以同时开。

**压缩会不会丢关键报错？** 中段的 error / warning / failed / exception 行会被单独挑出来保留；完整原文在 spill 文件里，摘要会给出路径。

**记忆会不会把错误信息固化？** 每条记忆带 `source`、`confidence` 和时间；没有来源的事实置信度封顶 0.55，并在召回时标注。`forget` 可删除。

**会不会上传代码？** 不会。插件不发网络请求，所有数据只写本地项目目录。

**支持哪些 DSH 版本？** `engines.dsh >= 0.1.0`；只用公开的 `tools` / `systemPrompt` 服务与事件钩子。

## 开发

```bash
npm test        # 冒烟测试：工具、压缩、去重、spill 上限、预算、硬停、先读后写、跨工作区
npm run benchmark
```

Node.js 18+。插件本身零第三方依赖。

## English

DSH Almighty Plugin is an additive DeepSeek Harness plugin for long coding tasks, by FUA Studio. It compacts oversized tool outputs (head + tail + error lines, full text spilled to disk), dedupes identical results, keeps cross-session project memory with sources, requires evidence for a `pass` verification, and tracks a CNY budget (default ¥5.00, alert at the cap). One insert row, zero runtime dependencies, all hooks failure-contained.

```bash
dsh plugin add https://github.com/FUA-Studio/dsh-fua-almighty-plugin/releases/download/v0.2.1/dsh-fua-almighty-plugin-0.2.1.tgz
```

## License

MIT

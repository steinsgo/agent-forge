# agent-forge（中文说明）

**一个整合各家 agent 长处的「agent 操作平台」**：在一个依赖极少的 TypeScript 包里提供
库、`forge` 命令行和本地可视化面板，重点是「省 token、看得见、能编排」。

| 支柱 | 内容 |
|------|------|
| **Skill 渐进式加载** | 兼容 Anthropic Agent Skills（`SKILL.md`）。提示词里每个技能只占一行索引；正文用 `load_skill` 按需加载，附属文件用 `read_skill_resource`；项目 > 用户 > 内置 三级优先级；校验、按层级的 token 报告、`autoPreload`（明显匹配时预加载，省一次往返）。 |
| **节省 token 的上下文工程** | 超大工具输出首尾截断、对缓存友好的重复结果去重、超过阈值时批量清理旧工具结果、在安全切点做 LLM/抽取式摘要、稳定前缀 + 尾部断点的 prompt cache 布局；也支持 Anthropic 服务端 context editing（`--context server`）。 |
| **多 agent 协作编排** | 主管 + `delegate`（子 agent 在隔离上下文里工作，只返回结论）、handoff、流水线、并行扇出/汇总、评审-改进循环、DAG 工作流（代码或 YAML，带断点续跑）。一个任务一条 trace。 |
| **记忆** | 分作用域（global / project / agent）的持久记忆，去重合并，BM25 召回（含英文轻量词干化与中日韩双字切分），`remember` / `recall` / `forget` 工具，按预算自动注入。 |
| **预算与成本台账** | 每次模型调用按标价计费并落盘；run / trace / agent / global 多级限额，支持按日/按月窗口、预警与硬性熔断。 |
| **可观测性** | 类型化事件流；trace 与运行索引落盘；`forge trace`、`forge context`；本地面板展示成本拆分、运行瀑布图、上下文构成图。 |
| **离线优先** | `ScriptedProvider` + prompt cache 模拟器：测试、演示、基准测试都不需要 API key。 |
| **MCP** | 读取 `.forge/mcp.json`（或项目 `.mcp.json`）里的 stdio MCP 服务器，agent 定义里写 `mcp: [服务器名]` 即可使用其工具。服务器只在用到它的 agent 运行时才启动；子进程环境会去掉 `*KEY*`/`*TOKEN*` 等凭据变量，需要的密钥请在配置的 `env` 里显式写 `"${GITHUB_TOKEN}"`。`.mcp.json` 等同于代码：配置首次使用前需要信任（`forge run`/`chat` 会列出命令并询问，或审阅后运行 `forge mcp trust`），信任记录保存在仓库之外，按文件内容生效，改动后会重新询问。 |

## 实测的 token 节省

来自 `docs/BENCHMARKS.md`（离线、确定性；token 为估算值，缓存为模拟，按 Claude Opus 5.5 标价计费；用 `forge bench` 复现）：

| 技术 | 场景 | Token | 成本 |
|------|------|-------|------|
| 渐进式技能 | 100 个技能的目录，任务只需 1 个 | −90% | −91% |
| 渐进式技能（真实目录） | 官方 anthropics/skills 的 20 个技能：每次调用索引 2.5k vs 全量内联 75k tokens | −97% | — |
| 上下文策略 `aggressive` | 49 次调用的读文件长会话 | −72% | −54% |
| 上下文策略 `balanced` | 同上 | −29% | −30% |
| 子 agent 委派 | 读 20 份文档后再写 5 步 | −31% | −9% |
| 记忆召回 vs 回放历史 | 针对 40 条旧事实的 14 个问题（答案 14/14 进入提示词） | −99% | −99% |
| prompt cache 布局 | 同一 49 次调用会话 | ±0% | −90% |

## 快速上手

```bash
git clone https://github.com/steinsgo/agent-forge && cd agent-forge
npm install && npm run build
npm link                                # 可选：把 forge 放进 PATH

cd /你的/项目
forge init --template team              # 生成 .forge/：agent 团队、report 工作流、预算
forge doctor                            # 检查 Node、凭据、配置
export ANTHROPIC_API_KEY=...            # 没有 key 时可加 --provider echo 离线试用
forge run "总结这个仓库的架构"
forge chat                              # 多轮对话
forge workflow run report "认证是怎么实现的？"
forge runs && forge trace latest        # 发生了什么、花了多少钱
forge context latest                    # token 都花在哪里，以及怎么省
forge dashboard                         # http://127.0.0.1:4317
```

## 常用命令

| 命令 | 作用 |
|------|------|
| `forge run "<任务>"` | 运行 agent（`--agent`、`--model`、`--context off\|light\|balanced\|aggressive\|server`、`--budget-usd`、`--timeout`、`--cache-ttl 1h`、`--allow-write [--yes]`、`--json`） |
| `forge chat` | 交互式会话（`/new`、`/cost`、`/exit`），整段对话在一条 trace 里 |
| `forge workflow list\|show\|run` | YAML 工作流；失败后 `--resume` 复用已成功的节点 |
| `forge skills list\|show\|validate\|new\|add\|remove\|enable\|disable` | 技能管理与 token 成本 |
| `forge memory list\|search\|add\|forget\|compact` | 查看和编辑记忆 |
| `forge ledger --by agent\|model\|day` | 成本、token、缓存命中率与缓存节省 |
| `forge budget [show\|set\|rm]` | 预算策略与当前用量 |
| `forge context [trace]` | 上下文构成报告与省 token 建议 |
| `forge mcp [list\|trust] [--connect]` | MCP 服务器、信任配置、列出工具 |
| `forge dashboard` | 本地面板（只绑定 127.0.0.1） |
| `forge bench` / `forge doctor` / `forge models` | 基准测试 / 体检 / 模型价格表 |

## 用文件定义 agent

```markdown
---
name: researcher
description: 在代码库里查找事实并给出文件路径
model: claude-sonnet-5-5
tools: [read_file, list_files, search_text, repo_map]   # repo_map：在 token 预算内列出源文件及其顶层函数/类/类型，可按 query 排序
skills: [token-efficient-exploration]
memory: true
delegates: [summarizer]
maxTurns: 15
---
你是一个严谨的研究员。每个结论都要注明文件路径。
```

内置文件工具被限制在工作区内（防 `..` 和符号链接逃逸）并限制输出大小；`write_file`
需要显式开启，CLI 中每次写入都会请求确认。

## 安全默认值

- 文件工具只能访问工作区（符号链接也逃不出去）；`write_file` 和 `run_command` 默认拒绝，需要交互确认（并行调用逐个询问）或 `--yes`；工作流和面板从不自动批准。
- `run_command` 不经过 shell，带超时和输出上限，子进程拿不到凭据类环境变量。
- 仓库里的 MCP 配置必须先被信任（`forge mcp trust` 或运行时的询问，会完整列出命令、参数、工作目录和 env）才会启动；服务器只拿到白名单环境变量，密钥只有在配置里显式传入时才会给它。
- 以上都不是沙箱：子进程以你的身份运行，在 Linux 上还能通过 `/proc` 读到 forge 进程启动时的环境变量。不可信的代码请放进容器里运行。
- 面板只监听 127.0.0.1；从面板发起运行需要 `--allow-runs` 和每次启动生成的 token。`forge doctor` 会检查凭据、预算和 MCP 信任状态。
- 密钥只从环境变量读取，不会写进 trace、账本或日志。详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#safety-model)。

## 现状与如实说明

v0.1，一夜之间完成。上面列出的功能均已实现，并有离线测试覆盖（约 450 个测试，语句覆盖率约 92%）；
能用真实对象验证的都验证过：anthropics/skills 的 20 个公开 skill、官方 MCP 服务器
`server-filesystem` 与 `server-everything`、Chromium 里的每个面板页面、`npm pack` 后全局安装的 CLI。
**尚未在真实 Claude API 上验证**——构建环境没有 API key。包括请求映射、流式、工具循环、缓存字段、
`count_tokens`、默认开启的服务端拒答回退（可用 `refusalFallback: false` 关闭）、服务端 context editing
（`--context server`）和 1h 缓存 TTL。有 key 时运行 `npx tsx examples/live-smoke.ts` 验证。
本地计算的 token 数是启发式估算。后续计划见 `docs/ROADMAP.md`，本次夜间工作总结见
`docs/NIGHTLY_REPORT.md`。

更多文档：`docs/ARCHITECTURE.md`（架构）、`docs/SKILLS.md`（技能编写）、
`docs/WORKFLOWS.md`（多 agent 编排）、`docs/BENCHMARKS.md`（基准数据）、
`docs/RESEARCH.md`（各家 agent 的长处与本项目的对应实现）。

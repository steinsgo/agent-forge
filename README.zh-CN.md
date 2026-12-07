# agent-forge（中文说明）

**一个整合各家 agent 长处的「agent 操作平台」**：在一个依赖极少的 TypeScript 包里提供
库、`forge` 命令行和本地可视化面板，重点是「省 token、看得见、能编排」。

| 支柱 | 内容 |
|------|------|
| **Skill 渐进式加载** | 兼容 Anthropic Agent Skills（`SKILL.md`）。提示词里每个技能只占一行索引；正文用 `load_skill` 按需加载，附属文件用 `read_skill_resource`；项目 > 用户 > 内置 三级优先级；校验、按层级的 token 报告、`autoPreload`（明显匹配时预加载，省一次往返）。 |
| **节省 token 的上下文工程** | 超大工具输出首尾截断、对缓存友好的重复结果去重、超过阈值时批量清理旧工具结果、在安全切点做 LLM/抽取式摘要、稳定前缀 + 尾部断点的 prompt cache 布局；也支持 Anthropic 服务端 context editing（`--context server`）。 |
| **多 agent 协作编排** | 主管 + `delegate`（子 agent 在隔离上下文里工作，只返回结论）、handoff、流水线、并行扇出/汇总、评审-改进循环、DAG 工作流（代码或 YAML，带断点续跑）。一个任务一条 trace。 |
| **记忆** | 分作用域（global / project / agent）的持久记忆，去重合并，BM25 召回（含英文轻量词干化与中日韩双字切分），`remember` / `recall` / `forget` 工具，按预算自动注入。 |
| **预算与成本台账** | 每次模型调用按标价计费并落盘（内置 Anthropic、OpenAI、Google 价目；其它模型可写进 `.forge/pricing.json`）；run / trace / agent / global 多级限额，支持按日/按月窗口、预警与硬性熔断。 |
| **可观测性** | 类型化事件流；trace 与运行索引落盘；`forge trace`、`forge context`；本地面板展示成本拆分、运行瀑布图、上下文构成图和评测结果。 |
| **跨厂商调度** | 任意 agent 都可以交给 Claude Code、Codex CLI 或 Gemini CLI 执行（`model: codex`、`--provider claude-code`），用它们各自的登录态，不需要 API key；也可以跑在任何 OpenAI 兼容 API 上：OpenAI、Ollama、vLLM、LM Studio、OpenRouter（`--provider openai`、`model: openai:<模型>`）。同一个工作流可以混用多家；skill、预算、账本、trace 照常工作。见 [docs/BACKENDS.md](docs/BACKENDS.md) 和 [docs/PROVIDERS.md](docs/PROVIDERS.md)。 |
| **评测（Evals）** | 用 YAML 写测试任务和检查项（包含/正则/调用了哪些工具/成本、token、轮数上限/LLM 评审）；`forge eval run` 保存每个用例的通过率、成本和 token，`forge eval compare` 逐用例对比换模型、改 skill 或换上下文预设前后的变化。见 [docs/EVALS.md](docs/EVALS.md)。 |
| **生态** | 和你已经在用的工具接在一起：`forge mcp serve` 把 forge 的 agent、工作流、记忆和技能放进 Claude Code、Claude Desktop、Cursor；`forge plugin add` 安装 Claude Code 插件和插件市场，`forge agents import` 导入 `.claude/agents`；`forge mcp add` 一条命令配置常用 MCP 服务器；GitHub Action 把评测套件作为 CI 检查。见 [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)。 |
| **离线优先** | `ScriptedProvider` + prompt cache 模拟器：测试、演示、基准测试都不需要 API key。 |
| **MCP** | 读取 `.forge/mcp.json`（或项目 `.mcp.json`）里的 MCP 服务器（本地 stdio，或远程 Streamable HTTP：`"type": "http"`、`url`、`headers`），agent 定义里写 `mcp: [服务器名]` 即可使用其工具。服务器只在用到它的 agent 运行时才启动；子进程环境会去掉 `*KEY*`/`*TOKEN*` 等凭据变量，需要的密钥请在配置的 `env` 里显式写 `"${GITHUB_TOKEN}"`。`.mcp.json` 等同于代码：配置首次使用前需要信任（`forge run`/`chat` 会列出命令并询问，或审阅后运行 `forge mcp trust`），信任记录保存在仓库之外，按文件内容生效，改动后会重新询问。 |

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

真实 CLI 与模型实测（Claude Code 2.1.335 + haiku，无 API key，样本小；详见 `docs/BACKENDS.md`）：

| 设置 | 场景 | Token | 成本 |
|------|------|-------|------|
| `nativeTools: false`（用 forge 的工具代替 Claude Code 自带工具） | 关于本仓库源码的 3 个问题，跑 2 轮，全部答对 | −74% | −49% |
| 同上，团队模板 | `report` 工作流（研究 → 评审 → 撰写） | — | −56% |
| 评审（judge）不带 Claude Code 工具 | 一个需评审的用例 | 38k → 4k | −73% |

## 快速上手

```bash
git clone https://github.com/steinsgo/agent-forge && cd agent-forge
npm install && npm run build
npm link                                # 可选：把 forge 放进 PATH

cd /你的/项目
forge init --template team              # 生成 .forge/：agent 团队、report 工作流、预算
forge doctor                            # 检查 Node、凭据、配置
export ANTHROPIC_API_KEY=...            # 没有 key 时可加 --provider echo 离线试用（费用是模拟的，会标注出来）
forge run "总结这个仓库的架构"
forge run "…" --provider claude-code    # 或 codex / gemini：用本机已安装的 agent CLI，不需要 API key
export FORGE_PROVIDER=claude-code       # ……或设为所有命令的默认值（显式的 --provider 仍然优先）
forge run "…" --provider openai --model qwen3:8b   # 任何 OpenAI 兼容 API（FORGE_OPENAI_BASE_URL，例如 Ollama）
forge chat                              # 多轮对话
forge workflow run report "认证是怎么实现的？"
forge eval run team-smoke               # 模板自带的评测套件：通过率、成本、token
forge runs && forge trace latest        # 发生了什么、花了多少钱
forge context latest                    # token 都花在哪里，以及怎么省
forge dashboard                         # http://127.0.0.1:4317
```

## 常用命令

| 命令 | 作用 |
|------|------|
| `forge run "<任务>"` | 运行 agent（`--agent`、`--model`、`--context off\|light\|balanced\|aggressive\|server`、`--budget-usd`、`--timeout`、`--cache-ttl 1h`、`--allow-write [--yes]`、`--json`；`--provider anthropic\|openai\|echo\|claude-code\|codex\|gemini`、`--access read-only\|workspace-write\|full` 用于 agent CLI） |
| `forge chat` | 交互式会话（`/new`、`/cost`、`/exit`），整段对话在一条 trace 里 |
| `forge workflow list\|show\|run` | YAML 工作流；失败后 `--resume` 复用已成功的节点 |
| `forge eval list\|run\|history\|show\|compare\|add` | `.forge/evals/*.yaml` 评测套件：每个用例的通过率、成本、token，以及两次运行的对比；`--model a,b --context x,y --skills on,off` 一条命令横向对比多个模型/上下文预设/有无技能（`--repeat`、`--max-cost`、`--label`；CI 用 `--junit` 生成测试报告，`--baseline` 加 `--max-cost-increase` / `--max-token-increase` 拦住成本回退）；`add --from-trace latest` 把真实运行变成用例 |
| `forge agents import\|export`、`forge plugin pack <目录> --name n` | 与 Claude Code 双向互通：导入/导出 subagent；把工作区的技能、agent、工作流和评测打包成 Claude Code 格式的插件来分享 |
| `forge new agent\|workflow\|eval\|skill\|plugin <名字>` | 生成带注释、可直接加载的模板；`plugin` 生成可分享的 Claude Code 格式插件目录 |
| `forge plugin search\|add\|list\|update\|remove\|marketplace` | 搜索并安装 Claude Code 插件（`forge plugin search postgres`、`forge plugin add neon@claude-plugins-official`，官方插件市场内置）；安装 Claude Code 插件和插件市场（技能、subagent、MCP 服务器、工作流）；`forge agents import .claude/agents` 转换 Claude Code 的 subagent（见 [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)） |
| `forge skills list\|usage\|show\|validate\|new\|add\|remove\|enable\|disable` | 技能管理与 token 成本；`usage` 看哪些技能真的被加载过 |
| `forge memory list\|search\|add\|forget\|compact` | 查看和编辑记忆 |
| `forge ledger --by agent\|model\|day` | 成本、token、缓存命中率与缓存节省 |
| `forge budget [show\|set\|rm]` | 预算策略与当前用量 |
| `forge context [trace]` | 上下文构成报告与省 token 建议 |
| `forge mcp [list\|trust] [--connect]` | MCP 服务器、信任配置、列出工具 |
| `forge mcp catalog` / `add` / `remove` | 按 id 添加常用 MCP 服务器（`forge mcp add filesystem`）或自己的服务器（`-- <命令>` 或 `--url`）；密钥只能写成 `${VAR}` 引用 |
| `forge mcp serve` | 把 forge 当作 MCP 服务器（stdio）给 Claude Code、Claude Desktop、Cursor 等使用：运行 agent 和工作流、共享记忆、技能、费用报告（见 [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)） |
| `forge dashboard` | 本地面板（只绑定 127.0.0.1） |
| `forge bench` / `forge doctor` / `forge models` | 基准测试 / 体检 / 模型价格表 |
| `forge completion bash\|zsh\|fish` | 命令行补全，包括当前工作区里的 agent、工作流、评测套件、技能和模型名（`eval "$(forge completion bash)"`） |

## 用文件定义 agent

```markdown
---
name: researcher
description: 在代码库里查找事实并给出文件路径
model: claude-sonnet-5-5
tools: [read_file, list_files, search_text, repo_map]   # repo_map：在 token 预算内列出源文件及其顶层函数/类/类型，可按 query 排序
skills: [token-efficient-exploration]
preloadSkills: auto        # 与任务明显匹配的那个技能直接放进提示词（不等 agent 调 load_skill）
memory: true
delegates: [summarizer]
maxTurns: 15
---
你是一个严谨的研究员。每个结论都要注明文件路径。
```

内置文件工具被限制在工作区内（防 `..` 和符号链接逃逸）并限制输出大小；文件工具、`repo_map` 和技能资源都拒绝读取一份常见密钥文件的名单（`.env`、私钥、凭据文件、`.git/`、`.ssh/` 等）——这是常见文件名的名单，不是保证；`write_file`
需要显式开启，CLI 中每次写入都会请求确认。

## 跨厂商 agent（Claude Code、Codex CLI、Gemini CLI）

agent 可以不调用模型 API，而是交给厂商自己的 agent CLI 去执行。在 agent 定义的 `model`
里写后端名即可，或者用 `--provider` 把某个 CLI 设为默认：

```markdown
---
name: implementer
model: codex                  # 也可以写 codex:<模型>、claude-code[:模型]、gemini[:模型]
access: workspace-write       # 只能把用户用 --access 授予的权限调低，不能调高
---
你只实现被要求的那一处改动……
```

```bash
forge init --template cross-vendor      # implementer（Codex）+ reviewer（Gemini）+ verifier（Claude Code）
forge doctor                            # 查看本机装了哪些 agent CLI
forge workflow run second-opinion "把 --quiet 改名为 --silent" --access workspace-write
```

- 一次 CLI 运行算作一次模型调用，所以流水线、并行、`delegate`、YAML 工作流都不用改；token（以及 CLI 报告的费用）照常进账本。
- CLI agent **默认只读**；`--access workspace-write` 允许改文件，`--access full` 会关掉厂商的全部安全限制（只建议在一次性容器里用）。agent 定义里的 `access` 只能调低权限。
- 每个 CLI 只会拿到自己厂商的凭据环境变量（Codex 看不到 `ANTHROPIC_API_KEY`）。命令路径只能用 `FORGE_CODEX_BIN` 等环境变量覆盖，仓库里的文件改不了。
- Claude Code 和 Codex 的 agent 还能通过每次运行临时启动的本地 MCP 服务器（**工具桥**）调用该 agent 的 forge 工具：skill、`remember`/`recall`、`delegate`、工作区 MCP 工具；每次调用都像普通工具调用一样记进 trace（已用 Claude Code 实测）。
- 限制：Gemini CLI 暂时没有工具桥（skill 以 `SKILL.md` 路径的形式交给它自己读）；Codex 和 Gemini 不报告费用：已知模型按 forge 价目表（OpenAI/Google 官方标价，`forge models`）计价，未知模型记为 $0（可在 `.forge/pricing.json` 里补价格，或用 token 预算）。
- 验证情况：Claude Code 已真实跑通；**Codex CLI 和 Gemini CLI 还没有在已登录的 CLI 上跑过成功路径**（构建环境没有 OpenAI/Google 登录），只核对了 `--help`、真实的未登录失败输出和公开的事件格式。

权限映射、环境变量、成本口径等细节见 [docs/BACKENDS.md](docs/BACKENDS.md)。

## 安全默认值

- 文件工具只能访问工作区（符号链接也逃不出去）；`write_file` 和 `run_command` 默认拒绝，需要交互确认（并行调用逐个询问）或 `--yes`；工作流和面板从不自动批准。
- `run_command` 不经过 shell，带超时（超时或中止时连同它启动的进程一起停掉）和输出上限，子进程拿不到凭据类环境变量。
- 仓库里的 MCP 配置必须先被信任（`forge mcp trust` 或运行时的询问，会完整列出命令、参数、工作目录和 env）才会启动；服务器只拿到白名单环境变量，密钥只有在配置里显式传入时才会给它。
- 通过厂商 CLI（Claude Code、Codex、Gemini）运行的 agent 默认只读，除非你传 `--access`；agent 定义只能调低、不能调高。在这些 CLI 内部生效的是厂商自己的权限系统，而不是 forge 的工具防护。
- 以上都不是沙箱：子进程以你的身份运行，在 Linux 上还能通过 `/proc` 读到 forge 进程启动时的环境变量。不可信的代码请放进容器里运行。
- 面板只监听 127.0.0.1；从面板发起运行需要 `--allow-runs` 和每次启动生成的 token。`forge doctor` 会检查凭据、预算和 MCP 信任状态。
- 密钥只从环境变量读取，不会写进 trace、账本或日志。详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#safety-model)。

## 生态：和你已经在用的工具接在一起

完整说明见 [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)。常用的几条：

```bash
# 在 Claude Code（或 Claude Desktop、Cursor）里使用这个工作区的 agent、工作流、记忆和技能
claude mcp add forge -- forge mcp serve --root /path/to/project

# 安装 Claude Code 插件：官方插件市场内置，可按名字搜索和安装
forge plugin search postgres
forge plugin add neon@claude-plugins-official
forge plugin add https://github.com/acme/plugin.git     # 也可以是文件夹或 git 仓库

# 和 Claude Code 的 subagent 双向互通
forge agents import .claude/agents                      # Claude Code → forge
forge agents export                                     # forge → .claude/agents
forge plugin pack ../team-pack --name team-pack         # 把工作区打包成可分享的插件

# 一条命令配置常用 MCP 服务器（密钥只能写成 ${VAR} 引用）
forge mcp catalog
forge mcp add filesystem

# 新建带注释、可直接加载的模板
forge new agent reviewer
forge new plugin my-pack
```

- **AGENTS.md / CLAUDE.md**：agent 定义里写 `projectInstructions: true`，就会把项目的 AGENTS.md（没有时用 CLAUDE.md）放进提示词，和 Codex、Cursor、Claude Code 用同一份项目规则。
- **CI 里的评测**：`uses: steinsgo/agent-forge@main`（`suite: <名字>`）把评测套件作为 GitHub Actions 检查，生成 JUnit 报告并按成本 / token 设门禁。
- **安全**：插件安装时不执行插件里的任何东西（不跑 hook）；插件带来的 MCP 服务器要重新信任（`forge mcp trust`）后才会启动；导入的 subagent 不会得到比 Claude Code 里更多的权限。
- **已验证**：Claude Code 2.1.337 能连上 `forge mcp serve`，能校验并安装 `forge plugin pack` 生成的插件；官方插件市场的 55 个本地插件全部能读取，抽样的 25 个 git 插件中 24 个能安装（另一个的仓库需要登录）。以上都没有调用模型。

## 现状与如实说明

v0.1，用两个晚上完成。上面列出的功能均已实现，并有离线测试覆盖（约 700 个测试）；
能用真实对象验证的都验证过：anthropics/skills 的 20 个公开 skill、官方 MCP 服务器
`server-filesystem` 与 `server-everything`、一个公开的远程 MCP 服务器（DeepWiki）、Chromium 里的每个面板页面、
`npm pack` 后全局安装的 CLI，以及经 Claude Code 的真实运行（评测、工作流、工具桥、上面的实测数据，合计约 $0.58）。
**尚未在真实 Claude API 上验证**——构建环境没有 API key。包括请求映射、流式、工具循环、缓存字段、
`count_tokens`、默认开启的服务端拒答回退（可用 `refusalFallback: false` 关闭）、服务端 context editing
（`--context server`）和 1h 缓存 TTL。有 key 时运行 `npx tsx examples/live-smoke.ts` 验证。
跨厂商调度中 Claude Code 已实测；Codex CLI 与 Gemini CLI 只核对了 `--help`、真实的未登录报错和公开的事件格式，
尚未跑通成功的运行（构建环境没有 OpenAI/Google 登录）。**OpenAI 兼容 provider**（`--provider openai`）只用本地模拟服务器测过：
没有 OpenAI key，构建环境里也不能运行本地模型服务器。
本地计算的 token 数是启发式估算。后续计划见 `docs/ROADMAP.md`，本次夜间工作总结见
`docs/NIGHTLY_REPORT.md`。

更多文档：`docs/BACKENDS.md`（跨厂商调度）、`docs/ARCHITECTURE.md`（架构）、`docs/SKILLS.md`（技能编写）、
`docs/WORKFLOWS.md`（多 agent 编排）、`docs/EVALS.md`（评测）、`docs/PROVIDERS.md`（模型提供方，含 OpenAI 兼容 API）、`docs/BENCHMARKS.md`（基准数据）、
`docs/RESEARCH.md`（各家 agent 的长处与本项目的对应实现）、`docs/TROUBLESHOOTING.md`（常见报错的含义与处理办法）。

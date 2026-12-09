<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img src="docs/assets/logo-light.svg" width="116" alt="agent-forge 标志：一块铁砧，飞溅的火花连成一张小图">
</picture>

# agent-forge

**更省钱地跑 AI agent，每个 token、每一分钱花在哪里都看得见。**

技能、记忆、多 agent 工作流、预算、追踪和评测，装在一个小巧的 TypeScript 包里：<br>
一个库、`forge` 命令行和本地可视化面板。运行时依赖只有两个。

[![CI](https://github.com/steinsgo/agent-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/steinsgo/agent-forge/actions/workflows/ci.yml)
[![GitHub Marketplace: agent-forge eval](https://img.shields.io/badge/Marketplace-agent--forge%20eval-2088FF?logo=githubactions&logoColor=white)](https://github.com/marketplace/actions/agent-forge-eval)
![Node 22.6+](https://img.shields.io/badge/node-22.6%2B-339933?logo=nodedotjs&logoColor=white)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![Runtime deps: 2](https://img.shields.io/badge/runtime%20deps-2-0a7ea4)
![MCP server and client](https://img.shields.io/badge/MCP-server%20%2B%20client-6a4ce2)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[English](README.md) · **简体中文** · [日本語](README.ja.md)

[快速上手](#快速上手) · [亮点](#亮点) · [生态](#和你的工具接在一起) · [文档](#文档) · [基准测试](docs/BENCHMARKS.md) · [路线图](docs/ROADMAP.md)

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-trace-dark.webp">
  <img src="docs/assets/dashboard-trace-light.webp" alt="forge 面板：一次多 agent 运行的成本、token、缓存命中率，以及主 agent 把任务分给两个 agent 的时间线">
</picture>

<p align="center"><sub><code>forge dashboard</code> 里的一次运行：主 agent 把任务分给另外两个 agent，每次模型调用和工具调用都在同一条时间线上。<br>演示数据来自离线 provider，所以费用是模拟的，标为“sim”。</sub></p>

## 亮点

- 🪶 **上下文更省。** 技能按需加载（每个只占一行索引），大段工具输出会被截断，或在安全切点做摘要，提示词按利于缓存的顺序排布。离线基准：100 个技能的目录省 **90%** token，长时间读文件的会话省 **72%**。
- 🔭 **每次调用都看得见。** 每次模型调用和工具调用都记进 trace 和成本台账。`forge trace`、`forge ledger` 和面板告诉你 token 和钱花在了哪里；`forge export` 把 OpenTelemetry span 发到 Jaeger、Tempo 或 Langfuse。
- 💸 **真能叫停的预算。** 按单次运行、trace、agent 或整个工作区设上限，可以按日或按月：先预警，再硬性停止。agent 和工作区级别的上限在多个 `forge` 进程之间同样有效。
- 🤝 **多个 agent，一条 trace。** 主管加 `delegate`、handoff、流水线、并行扇出、评审-改进循环，以及失败后能续跑的 YAML 工作流（DAG）；最终产出放在最前面：可一键复制的文案，和不调用模型就能渲染的封面图与图文卡片（可用你的品牌色）。可以只重跑某一步（加一句备注或换个模型），再把两次运行并排对比；一条命令按任务文件逐个运行，把每次的文案和图片（含 PNG）存进各自的文件夹（`--tasks week.txt --save posts --png`）。
- 🔀 **任意模型，或任意 agent CLI。** 用 API key 调 Claude；接任何 OpenAI 兼容 API（OpenAI、Ollama、vLLM、LM Studio、OpenRouter）；或者直接用 Claude Code、Codex CLI、Gemini CLI 各自的登录态。同一个工作流里可以混用。
- 🧠 **记忆靠召回，不靠回放。** 分作用域的记忆加 BM25 召回（支持中日韩文本）：基准里比回放历史省 **99%** token。
- ✅ **能卡住 PR 的评测。** 用 YAML 写用例、检查项和 LLM 评审；逐个用例对比换模型、换技能或换上下文设置的效果；GitHub Action 在用例失败或成本超出上限时让 PR 不通过。
- 🔌 **和别的工具合得来。** MCP 双向打通，支持 Claude Code 插件和插件市场，`.claude/agents` 能导入也能导出，读取 `AGENTS.md`。

## 快速上手

```bash
git clone https://github.com/steinsgo/agent-forge && cd agent-forge
npm install && npm run build && npm link     # 把 forge 放进 PATH

cd path/to/your/project
forge init --template team                   # agent、工作流、评测套件、预算
forge run "Summarize this repo" --provider echo   # 离线试跑，不需要 key
forge dashboard                              # http://127.0.0.1:4317
```

> [!TIP]
> 要得到真正的回答，先选一个模型：设置 `ANTHROPIC_API_KEY`（默认 provider）；或者加 `--provider claude-code`、`codex`、`gemini`，用你已经装好的 agent CLI 和它的登录态；或者用 `--provider openai --model qwen3:8b` 接任何 OpenAI 兼容 API，比如本地的 Ollama。`forge doctor` 会检查哪些已经配好。

```bash
forge chat                                    # 多轮对话
forge workflow run report "How is auth done?" # 研究 → 评审 → 撰写
forge eval run team-smoke                     # 每个用例的通过率、成本和 token
forge runs && forge trace latest              # 发生了什么、花了多少钱
```

<details>
<summary><b>全部命令</b></summary>

| 命令 | 作用 |
|------|------|
| `forge init [--template team\|cross-vendor]` | 创建 `.forge/`（agent、预算、运行时数据的 gitignore） |
| `forge run "<任务>"` | 运行一个 agent（`--agent`、`--model`、`--context off\|light\|balanced\|aggressive\|server`、`--budget-usd`、`--timeout`、`--cache-ttl 1h`、`--allow-write`、`--allow-exec`、`--yes`、`--json`；`--provider anthropic\|openai\|echo\|claude-code\|codex\|gemini`，agent CLI 还可用 `--access read-only\|workspace-write\|full`） |
| `forge chat` | 在同一条 trace 里多轮对话（`/new`、`/cost`、`/exit`） |
| `forge workflow list\|show\|run` | 声明式 YAML 工作流（失败后 `--resume` 续跑；`--rerun <步骤>` 只重做已完成运行中的某一步，其余结果复用；`--edit review=@post.md` 手动改稿后只重做其后的步骤；`--given draft=@mine.md` 从你自己的文稿开始；`--tasks week.txt` 每行一个任务、各跑一次） |
| `forge eval list\|run\|history\|show\|compare\|add` | `.forge/evals/*.yaml` 里的评测套件：每个用例的通过率、成本和 token，以及前后两次运行的对比；`--model a,b --context x,y --skills on,off` 并排比较（`--repeat`、`--max-cost`、`--label`；CI 用 `--junit`，以及 `--baseline` 配合 `--max-cost-increase` / `--max-token-increase` 门禁）；`add --from-trace latest` 把一次真实运行变成用例 |
| `forge new agent\|workflow\|eval\|skill\|plugin <名字>` | 带注释、按原样就能加载的模板；`plugin` 生成可分享的 Claude Code 格式插件文件夹 |
| `forge agents [import <目录>\|export]` | `.forge/agents/*.md` 里的 agent 定义；`import .claude/agents` 转换 Claude Code 的 subagent，`export` 再写回 subagent |
| `forge plugin search\|add\|list\|update\|remove\|marketplace` | 把 Claude Code 插件和插件市场转成 forge 的技能、agent、工作流和 MCP 服务器：`forge plugin search postgres`、`forge plugin add neon@claude-plugins-official` |
| `forge plugin pack <目录> --name n` | 把工作区的技能、agent、工作流和评测打包成 Claude Code 格式的插件文件夹 |
| `forge runs` / `forge trace <id\|latest>` | 运行记录及其事件时间线；`--outputs` 打印工作流运行的最终产出，`--save <目录>` 存成文件（`--png`：用本机的 Chrome 把每张 SVG 另存一份 PNG），`--compare <id\|rerun>` 并排对比两次运行 |
| `forge render cover\|cards` | 不跑工作流、不调用模型，直接从参数、文本文件或 JSON 画出封面或带编号的图文卡片（SVG，加 `--png` 同时出 PNG），先看效果再花钱 |
| `forge skills list\|usage\|show\|validate\|new\|enable\|disable` | 管理技能，查看每个技能的 token 成本，以及 agent 实际加载了哪些 |
| `forge memory list\|search\|add\|forget\|compact` | 查看和编辑 agent 的记忆 |
| `forge ledger [--by agent\|model\|day\|trace\|run\|hour] [--since 7d]` | 成本、token、缓存命中率和缓存节省（`--since`/`--until` 接日期或多久以前：`30m`、`24h`、`7d`、`2w`） |
| `forge budget [show\|set\|rm]` | 预算策略和当前用量 |
| `forge dashboard` | 本地网页面板（只监听 127.0.0.1） |
| `forge context [trace]` | 提示词里的 token 花在哪里，并给出节省建议 |
| `forge bench [--quick]` | 离线的 token 节省基准测试 |
| `forge export <trace> [--endpoint url]` | 导出 OpenTelemetry（OTLP/JSON）span，给 Jaeger、Tempo、Langfuse 等 |
| `forge mcp [list\|trust] [--connect]` | `.forge/mcp.json` / `.mcp.json` 里的 MCP 服务器：信任配置、列出工具 |
| `forge mcp catalog` / `search` / `add` / `remove` | 按 id 添加常用服务器（`forge mcp add filesystem`），从官方 MCP Registry 搜索和添加（`forge mcp search postgres`、`forge mcp add <命名空间/名字>`），或添加你自己的（`-- <命令>` 或 `--url`）；密钥只能写成 `${VAR}` 引用 |
| `forge mcp serve` | 把 forge 作为 MCP 服务器（stdio）：运行 agent 和工作流、共享记忆、技能、费用报告 |
| `forge prune --older-than 30d` | 删除旧的 trace（成本台账保留） |
| `forge doctor` / `forge models` | 健康检查 / 模型价格表（含 `.forge/pricing.json`） |
| `forge completion bash\|zsh\|fish` | Shell 补全，包括当前工作区的 agent、工作流、评测套件、技能和模型名 |

</details>

## 看看里面

<img src="docs/assets/terminal.svg" width="100%" alt="终端里依次运行 forge skills list、forge eval history faq 和 forge ledger --by agent：每个技能的 token 成本、加技能后评测从 2/4 到 4/4、各 agent 的成本和缓存命中">

<p align="center"><sub>同一个演示工作区的命令行视图：每个技能在提示词里占多少 token、加一个技能前后的评测、各 agent 的成本和缓存命中。真实输出，费用是模拟的。</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-context-dark.webp">
  <img src="docs/assets/dashboard-context-light.webp" alt="上下文构成图：三个 agent 每次模型请求的预估提示词 token，按系统提示、工具和历史分层堆叠">
</picture>

<p align="center"><sub>每次请求的提示词里装了什么，按 agent 和轮次拆开——这就是 <code>forge context</code> 背后的数据，它还会建议可以裁掉什么。</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-eval-dark.webp">
  <img src="docs/assets/dashboard-eval-light.webp" alt="一次评测运行与上一次的对比：通过率从 50% 到 100%，成本增加 2.6%，两个用例变好、没有用例变差">
</picture>

<p align="center"><sub>加一个技能前后的同一套评测：通过率 50% → 100%，成本只多 2.6%，逐个用例对比。</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-compare-dark.webp">
  <img src="docs/assets/dashboard-compare-light.webp" alt="同一个 promote 工作流的两次运行并排对比：review 一步从 claude-opus-5-5 换成 claude-sonnet-5-5，帖子删掉的字划线、新增的字高亮，封面沿用同一张">
</picture>

<p align="center"><sub>帖子的 review 一步换个模型、加一句备注重跑，和上一次并排对比：改了哪些字一目了然，封面沿用、没有重画。演示数据，费用为模拟。</sub></p>

## Agent 就是文件

```markdown
---
name: researcher
description: Finds facts in the codebase
model: claude-sonnet-5-5           # 或 codex、gemini、claude-code、openai:<模型>
tools: [read_file, list_files, search_text, repo_map]
skills: [token-efficient-exploration]
memory: true
projectInstructions: true          # 项目的 AGENTS.md 或 CLAUDE.md
delegates: [summarizer]
maxTurns: 15
---
你是一名严谨的研究员。每个结论都要注明文件路径。
```

放到 `.forge/agents/researcher.md`，或者用 `forge new agent researcher` 生成一个起点。
工作流是 `.forge/workflows/` 里的 YAML（[docs/WORKFLOWS.md](docs/WORKFLOWS.md)），
评测套件是 `.forge/evals/` 里的 YAML（[docs/EVALS.md](docs/EVALS.md)），
技能是带 `SKILL.md` 的 Agent Skills 文件夹（[docs/SKILLS.md](docs/SKILLS.md)）。

## 实测，而不是承诺

| 技术 | 场景 | Token | 成本 |
|------|------|------:|-----:|
| 渐进式技能 | 100 个技能的目录，任务只需要其中 1 个 | −90% | −91% |
| 渐进式技能（真实目录） | anthropics/skills 的 20 个公开技能：每次调用索引 2.5k vs 全量内联 75k token | −97% | — |
| 上下文策略 `aggressive` | 49 次调用的读文件长会话 | −72% | −54% |
| 记忆召回 vs 回放历史 | 关于 40 条旧事实的 14 个问题（答案 14/14 进入了提示词） | −99% | −99% |
| prompt cache 布局 | 同一个 49 次调用的会话 | ±0% | −90% |
| 子 agent 委派 | 读 20 份文档后再写 5 步 | −31% | −9% |

离线、确定性：token 为估算值，缓存为模拟，按 Claude Opus 5.5 标价计费。
用 `forge bench` 复现；全部场景见 [docs/BENCHMARKS.md](docs/BENCHMARKS.md)。

<details>
<summary><b>经 Claude Code 的真实实测</b>（真实 CLI 和模型，样本小）</summary>

Claude Code 2.1.335 + haiku，没有 API key；详见
[docs/BACKENDS.md](docs/BACKENDS.md#measured-claude-codes-own-tools-vs-forges)
和 [docs/EVALS.md](docs/EVALS.md)。

| 设置 | 场景 | Token | 成本 |
|------|------|------:|-----:|
| `nativeTools: false`（用 forge 的工具代替 Claude Code 自带工具） | 关于本仓库源码的 3 个问题，跑 2 轮，全部答对 | −74% | −49% |
| 同上，团队模板 | `report` 工作流（研究 → 评审 → 撰写） | — | −56% |
| 评审（judge）不带 Claude Code 的工具 | 一个需要评审的用例 | 38k → 4k | −73% |

在本仓库里做代码导航（实测的工具输出，`npx tsx scripts/navigation-sizes.mts`）：
`list_files` 在约 1.3k token 时就碰到 200 条的上限，还没覆盖整棵目录树；
`repo_map` 用约 4.4k token 列出全部 216 个文件及其符号；带上 `query: "budget enforcement"`
的 `repo_map` 约 570 token 就把预算相关模块排在最前面。

</details>

## 和你的工具接在一起

| 搭配 | 能做什么 |
|------|----------|
| **Claude Code** | `claude mcp add forge -- forge mcp serve` 让它用上 forge 的 agent、工作流、记忆和技能（已验证能连上）。`/plugin install forge-skills@agent-forge` 安装 forge 的技能。`forge agents import .claude/agents` 和 `forge agents export` 让 subagent 双向流转。`--provider claude-code` 让 forge 的 agent 在 Claude Code 里运行（已真实实测）。 |
| **Codex CLI**、**Gemini CLI** | `--provider codex` / `gemini` 让 forge 的 agent 用它们各自的登录态运行；它们也都能连接 `forge mcp serve`。 |
| **MCP 服务器** | `forge mcp add filesystem`（`forge mcp catalog` 里有 13 个常用服务器）、官方 MCP Registry 里的条目（`forge mcp search`），或任何 stdio / Streamable HTTP 服务器。配置要先信任才会启动。 |
| **Claude Code 插件** | `forge plugin add neon@claude-plugins-official` 把插件里的技能、agent 和 MCP 服务器转成 forge 的文件；安装时不执行插件里的任何东西。 |
| **OpenAI 兼容 API** | `--provider openai`：OpenAI、Ollama、vLLM、LM Studio、OpenRouter。 |
| **GitHub Actions** | 把评测套件作为 CI 检查，带成本和 token 门禁，以及 JUnit 报告。 |

<details>
<summary><b>常用命令一览</b></summary>

```bash
# 在 Claude Code 里使用这个工作区的 agent、工作流、记忆和技能
claude mcp add forge -- forge mcp serve --root /path/to/project

# Claude Code 插件：官方插件市场内置，可按名字搜索和安装
forge plugin search postgres
forge plugin add neon@claude-plugins-official
forge plugin add https://github.com/acme/plugin.git    # 也可以是文件夹或任何 git 仓库

# 和 Claude Code 的 subagent 双向互通
forge agents import .claude/agents                     # Claude Code → forge
forge agents export                                    # forge → .claude/agents
forge plugin pack ../team-pack --name team-pack        # 把工作区打包成可分享的插件

# MCP 服务器（密钥只能写成 ${VAR} 引用）
forge mcp catalog
forge mcp add filesystem

# 带注释、按原样就能加载的模板
forge new agent reviewer
forge new plugin my-pack
```

```yaml
# 把评测套件作为 GitHub Actions 检查（JUnit 报告、成本和 token 门禁）
- uses: steinsgo/agent-forge@v0.1.0
  with:
    suite: team-smoke
```

</details>

每项怎么配置、怎么验证的：[docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)、
[docs/BACKENDS.md](docs/BACKENDS.md)、[docs/PROVIDERS.md](docs/PROVIDERS.md)。

## GitHub Action

在每个 PR 上把评测套件当作检查来跑：有用例失败、或成本超出上限时这一步就失败，并生成 JUnit 报告和汇总表。

```yaml
- uses: actions/checkout@v4
- uses: steinsgo/agent-forge@v0.1.0
  with:
    suite: team-smoke                          # .forge/evals/team-smoke.yaml
    baseline: evals-baseline/team-smoke.json   # 提交到仓库里的一次运行记录
    max-cost-increase: 20                      # 成本比基线高出 20% 以上就失败
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

已上架 GitHub Marketplace：[agent-forge eval](https://github.com/marketplace/actions/agent-forge-eval)。全部输入项（`provider`、`model`、`max-cost`、`junit`、`args` 等）以及怎样保存基线：
[docs/ECOSYSTEM.md](docs/ECOSYSTEM.md#evals-in-ci-github-action)。

## 作为库使用

```ts
import { Forge } from "agent-forge";

const forge = await Forge.open();   // agent、技能、记忆、预算、trace
const result = await forge.run("assistant", "List the TODOs in src/ and group them by module");
console.log(result.output, result.totalCostUsd);
await forge.close();
```

在代码里通过 MCP 提供工作区、在代码里安装插件，以及更底层的组件（`AgentRuntime`、`ContextManager`、
`BudgetGuard`、`Workflow` 等）：见 [docs/ECOSYSTEM.md](docs/ECOSYSTEM.md#from-code) 和 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 默认安全

- 文件工具只能在工作区内活动，并拒绝读取常见的密钥文件；`write_file` 和 `run_command` 要你批准后才会执行（交互确认，或 `--yes`）。
- 仓库里的 MCP 配置要你信任这份文件的确切内容后才会启动；服务器拿不到任何像凭据的环境变量，除非配置里显式传入。
- 通过厂商 CLI 运行的 agent 默认只读，除非你传 `--access`；agent 定义只能把权限调低，不能调高。
- 密钥只从环境变量读取，不会写进 trace、台账或日志。这些都不是沙箱：不可信的代码请放在容器里跑。

完整的安全模型：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#safety-model)。

## 文档

文档目前是英文的。

| 文档 | 内容 |
|------|------|
| [Architecture](docs/ARCHITECTURE.md) | 模块、数据流、安全模型 |
| [Skills](docs/SKILLS.md) | 渐进式加载，编写和安装技能 |
| [Workflows](docs/WORKFLOWS.md) | YAML 工作流、断点、续跑、单步重跑、手动改稿与自带文稿、最终产出、封面图与图文卡片 |
| [Evals](docs/EVALS.md) | 评测套件、检查项、LLM 评审、对比、CI |
| [Providers](docs/PROVIDERS.md) | Anthropic、OpenAI 兼容和离线 provider，价格 |
| [Backends](docs/BACKENDS.md) | 把 Claude Code、Codex CLI、Gemini CLI 当作后端，访问模式 |
| [Ecosystem](docs/ECOSYSTEM.md) | MCP 双向、Claude Code 插件、GitHub Action |
| [Benchmarks](docs/BENCHMARKS.md) | 离线 token 节省场景 |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | 每条报错是什么意思、该怎么办 |
| [Research](docs/RESEARCH.md) | 各家 agent 框架的长处，以及本项目对应的实现 |
| [Roadmap](docs/ROADMAP.md) | 接下来要做什么 |

## 现状

> [!NOTE]
> **v0.1，预览版。** 上面的功能都已实现，有离线测试覆盖，能用真实对象验证的都验证过：anthropics/skills 的 20 个公开技能、官方 MCP 服务器和一个公开的远程 MCP 服务器、Chromium 里的每个面板页面、`npm pack` 后的安装，以及经 Claude Code 的真实运行（合计约 $0.58）。
>
> **尚未在真实 Claude API 上验证**——构建环境没有 key；有 key 时运行 `npx tsx examples/live-smoke.ts` 即可验证。Codex CLI 和 Gemini CLI 还没有在登录状态下跑过，OpenAI 兼容 provider 只用本地模拟服务器测过。本地计算的 token 数是估算值。构建日志：[docs/NIGHTLY_REPORT.md](docs/NIGHTLY_REPORT.md)。

## 开发

```bash
npm run check      # 类型检查 + 全部测试（离线）
npm run build      # 生成 dist/ 和面板静态资源
npm run bench      # 重新生成 docs/BENCHMARKS.md
```

README 里的图片由 `scripts/readme-images.mts` 和 `scripts/readme-terminal.mts` 生成（真实的面板和命令行 + 离线演示工作区）。
许可证：[MIT](LICENSE)。

# 夜间构建报告

> 本文件由夜间构建自动生成，最新一晚在最前。所有结论都可以用文中的命令复现；没有跑通的功能明确标注为“未验证”。

## 第四次 · 2026-12-10 00:45 – 08:00 JST（工作流的成品：重跑、卡片、手改）

### 一句话总结

围绕“用工作流做小红书图文”这条线，把一次运行的成品做完整：
- 跑完的工作流可以只重做某一步（`--rerun`），也可以手改某一步的文字、只重做它后面的步骤（`--edit`），或者直接从自己写的稿子开始（`--given`）。已完成的步骤都复用，不重复花钱。
- 除了封面，现在还能把正文自动排成带编号的图文卡片（`template: cards`），支持品牌色和 Logo。
- 面板新增“Covers & cards”页面：粘贴文字即可预览封面和卡片，下载 PNG/SVG/zip；工作流的最终文案上有“Make cards”一键跳过去。
- 两次运行可以并排对比（面板 `#/compare`、`forge trace --compare`）：哪些步骤换了模型、文案改了哪些字、图片是不是沿用的。
- 评测可以卡文案长度（`maxChars`/`minChars`），promo 模板自带一套检查。
- 命令行一次跑一周的帖子（`--tasks week.txt --save posts/`），加 `--png` 用本机的 Chrome 把封面和卡片另存成 PNG，直接可以发。
- 另外完成了 MCP Registry 搜索与添加（第 138 项）、评测用例直接跑工作流、`forge trace --outputs/--save`、`forge render` 等。

共 72 个提交。12 轮独立审查（第十七到第二十八轮）共发现 108 个问题，全部修复并配了回归测试（个别只能记录的写进了 ROADMAP）。没有调用任何真实模型，花费 $0。

### 做了什么

| 条目 | 内容 |
| --- | --- |
| 138 MCP Registry | `forge mcp search <词>` 搜官方 MCP Registry，`forge mcp add <namespace/name>` 生成配置：优先远程地址（只接受 https），否则用固定版本的 npm/PyPI 包；密钥一律写成 `${VAR}` 引用，变量名带条目哈希防止撞名。加进来的服务器照旧要先信任才会启动。 |
| 149 重跑一步 | `forge workflow run <wf> --rerun <步骤> [--note 步骤=备注]`：只重跑这一步及其后续步骤，其余结果（文字和图片）从上次的 trace 复用。面板每个步骤下有“Run <step> again…”。 |
| 150 Download all | 最终产出卡片上一键打包 .zip：文案 .txt、图片原样加上 SVG 转出的 PNG，再附一份说明清单。 |
| 151 MCP 重跑 | `forge mcp serve` 的 `run_workflow` 支持 `rerun_steps` 和 `notes`。 |
| 152 终端取成品 | `forge trace <id|latest> --outputs` 打印某次运行的最终产出，`--save <目录>` 存成文件。 |
| 153 概览合并 | 概览页“Recent runs”里，一次工作流运行显示为一条，直接打开它的最终产出。 |
| 154–155 评测跑工作流 | 评测用例可以跑整个工作流；新增 `finalOutputs` 检查，判断声明的成品是否都“正式”产出（不是替补、不是缺失）。 |
| 156 产出旁的重跑入口 | 最终产出上“Run <step> again…”直接打开对应步骤的重跑表单。 |
| 158 图文卡片 | `render: { template: cards, from: <步骤> }`：把文字拆成要点（列表行、带 ✅ 等表情的行、段落或句子），每张最多 5 点、均匀分配、最多 18 张，画成带页码的 SVG。步骤也可以直接给 JSON 卡片。 |
| 159 品牌色 | `accent: "#FF2442"`：封面和卡片的胶囊、横条、圆点、背景圆都用品牌色，按对比度自动选白字或黑字。 |
| 160 `forge render` | 不跑工作流、不调模型，直接从参数、文本文件或 JSON 画封面/卡片。 |
| 161–162 面板页面 | “Covers & cards”页（`#/render`）：边打字边预览，下载 PNG/SVG/zip；最终文案旁“Make cards”一键带着文字过去。 |
| 164 Logo | 封面右上角、卡片右下角放品牌 Logo（工作区里的 PNG/SVG，≤256 KB；只能写在工作流文件里，模型输出无法指定）。 |
| 165 运行前检查 | Logo 路径写错时，运行开始前就报错，不会先把前面的 agent 步骤跑完（花完钱）才失败。 |
| 166 手改文字 | `--edit review=@post.md`、面板“Edit review's text…”、MCP `edits`：手改某一步的文字，只重做它后面的步骤（例如按新文字重画卡片），0 次模型调用。 |
| 167 体检 | Logo 不可用会出现在 `forge doctor` 和面板的配置问题列表里。 |
| 168 从自己的稿子开始 | `--given draft=@my-draft.md`、面板运行表单“Start from your own text”、MCP `given`：这一步不跑，后续步骤基于你的文字。 |
| 169 完成提醒 | 面板里发起的运行在你看别的页面时结束，右下角弹出提醒并链接到成品。 |
| 170 第二十轮审查修复 | 手写文字随进度保存并在续跑时保留；运行前检查失败也保存进度；失败的运行可以直接手改修复；后续重跑保留“手写”标记，等等。 |
| 171 第十九轮审查修复 | 排版性能：没见过的长文本每次试排都重新分词，2.7k 字的帖子要 2.9 秒、模型给的 18×12×600 字 JSON 卡片要 34 秒且卡住服务器；现在按段落缓存分词（54 毫秒 / 1.8 秒），预览一张一张画、页面离开就停。另有：工作流评测的成本门槛找不到基线、宽画布封面标题压到页脚、Make cards 覆盖草稿等 9 项。 |
| 172 带走样式 | Covers & cards 页面“Use this look in a workflow or a terminal”：把调好的样式生成工作流 render 步骤（YAML）和 `forge render` 命令，一键复制。 |
| 173 对比两次运行 | 面板 `#/compare?a=…&b=…`：两次运行的状态、花费、换了模型的步骤，每个最终产出并排显示，文字差异逐词/逐字标出，沿用的图片标“reused”。入口在最终产出卡片的“Compare with…”（被重跑的那次排第一）。 |
| 174 文案长度检查 | 评测新增 `maxChars` / `minChars`（按读者数字的方式计数：一个表情、一个汉字都算 1），可以指定某个产出（`output: Final post`）；promo 模板附带 `promote-check` 评测套件。 |
| 175 第二十一轮审查修复 | 7 个问题：带工作流的成本门槛在换模型时会先跑完再失败（现在开跑前就拒绝）；重跑前面失败的步骤会把“自带稿子”交给模型重写（现在保留）；续跑时手写文字只给仍然存在的 agent 步骤；预览把正文里引用的 JSON 当成步骤答案；等等。 |
| 176 终端与 MCP 对比 | `forge trace latest --compare rerun`（或 `<id> --compare <id>`）：在终端里按行对比文字产出，`--json` 给脚本用；`forge mcp serve` 新增 `compare_runs` 工具；重跑结束时 CLI 会提示对比命令，重跑的 trace 头部有“compare”链接。 |
| 177 换个模型试一步 | 面板“Run <step> again…”表单新增模型和 effort（只对这次运行生效），MCP 的 `run_workflow` 也支持 `settings`。换模型重跑某一步，再用对比页看差别——这就是第 3 号 issue 想要的流程。 |
| 178 评测对比跳转 | 评测运行页的“与上次对比”表格里，工作流用例多了“compare outputs”，直接打开两次运行的并排对比。 |
| 179 第二十二轮审查修复 | 见下方“验证结果”。 |
| 180 批量运行 | `forge workflow run promote --tasks week.txt`：文件里每行一个任务，逐个各跑一次（各自的 trace），最后汇总状态、花费和 trace；一个失败不影响其他。加 `--save posts/` 时每个任务的成品存进各自的文件夹（`01 <任务>/`：文案 .txt、图片、说明清单）。适合一次生成一周的帖子。 |
| 181 第二十三轮审查修复 | 见下方“验证结果”。 |
| 182 命令行出 PNG | `--png`（配合 `forge workflow run … --save`、`forge trace --save`、`forge render`）：用电脑上已有的 Chrome / Chromium / Edge 把每张 SVG 按原尺寸画成 PNG，和面板的 Download PNG 一致。开跑前就找好浏览器（`FORGE_CHROME_BIN` 可指定），找不到直接报错、不花钱。每张图单独开一次无头浏览器、用临时配置目录；SVG 通过 `<img>` 显示，里面的脚本不会执行、不会加载外部资源；浏览器拿不到任何密钥；60 秒超时连同子进程一起结束。`forge doctor` 会显示用的是哪个浏览器。 |
| 183 第二十四轮审查修复 | 见下方“验证结果”。 |
| 184 第二十五轮审查修复 | 见下方“验证结果”。 |
| 185 第二十六轮审查修复 | 见下方“验证结果”。 |
| 186 第二十七轮审查修复 | 见下方“验证结果”。 |
| 187 第二十八轮审查修复 | 见下方“验证结果”。 |
| 一周帖子的用法 | docs/WORKFLOWS.md 新增“Recipe: a week of posts”：从试样式（`forge render --png`）、批量运行（`--tasks … --save … --png`）、续跑命令，到换模型重跑一步再对比，串成一条完整流程。 |
| README 截图 | 三种语言的 README 新增对比页截图（明/暗两套）：演示帖子的 review 一步换成 claude-sonnet-5-5、加备注重跑后与上一次并排，逐字标出改动，封面沿用。截图脚本会先用脚本化回复做这次重跑。 |
| R17–R20 审查修复 | 见下方“验证结果”。 |

### 验证结果

- **测试**：110 个测试文件、1050 个测试全部通过；每个提交前跑类型检查和全部测试，CI（Node 22 / 24）全部通过。
- **覆盖率**（`npm run coverage`，05:58 测）：语句 93.65%、分支 86.38%、函数 94.02%、行 96.91%。
- **面板**：Chromium 端到端脚本（`scripts/e2e-dashboard.mts`）覆盖桌面和手机：最终产出的复制/下载/打包、重跑、手改、自带稿子、Covers & cards 页面（画图、zip、PNG、Logo、空标题提示）、完成提醒、无横向溢出、无控制台错误。
- **独立审查**（只读子 agent，每个问题附复现脚本）：
  - 第十七轮（138、148、149）：13 个问题，见 ROADMAP 157。
  - 第十八轮（150–158）：10 个问题，见 ROADMAP 163。其中最重要的：模型返回一个几百个要点的 JSON 卡片，会让渲染同步卡住近一分钟、超时和停止都失效，现在 0.3 秒。
  - 第十九轮（159–164 及第十八轮的修复）：9 个问题（1 高、4 中、4 低），见 ROADMAP 171。
  - 第二十轮（165–169）：7 个问题（1 高、2 中、4 低），见 ROADMAP 170。最重要的：用“自带稿子”跑的工作流，如果前面某步失败后点 Retry / `--resume`，手写的文字会被模型重新生成的内容悄悄替换；现在手写文字随进度保存、续跑时重新使用，且不受前置步骤失败或 `when` 条件影响。
  - 第二十一轮（第十九、二十轮的修复）：7 个问题（无高危）加几处细节，见 ROADMAP 175。
  - 第二十二轮（172–175）：11 个问题（4 中、7 低），见 ROADMAP 179。最重要的：对比页的“Swap A and B”和浏览器后退不生效；前面步骤失败的运行里，重跑后面的步骤仍会把“自带稿子”交给模型重写；长文本只改一个字时被整段标成改动；`maxChars` 指定产出时会在“替补”文字上误判通过。
  - 第二十三轮（176–177）：10 个问题（5 中、5 低）加 4 处细节，见 ROADMAP 181。最重要的：重跑表单在页面自动刷新时丢掉刚填的模型和 effort，点“再跑一次”会悄悄用回原来的模型；给不会运行的步骤（复用、手改、自带稿子）设模型会被记成“本次设置”；替补产出被误标成“沿用”；同一步骤的文字和图片两个产出挤成一行、图片消失；长文本首尾各改一行就显示成整段重写（现在用 O(ND) 差分算法）；重跑链上内容完全相同的图片被当成不同（现在逐字节比较）。
  - 第二十四轮（两路并行：178 与 180 的新功能；179 与 181 的修复）：15 个问题（4 中、11 低），见 ROADMAP 183。最重要的：带多个替补的产出（team 模板的 Report）在一边正常产出时被拆成几行“未声明”；未命名的产出总被按类型拆开（这两条是 181 引入的回退）；`--save` 把任何错误都当成“新文件夹”、也不检查能否写入，结果模型钱花了却存不下，批量运行里还显示成 $0 的错误、丢了 trace；批量运行中途停下的任务只能整批重跑（现在汇总里给出每个任务的 `--resume` 命令，只跑没完成的步骤）。
  - 第二十五轮（182 与 183）：6 个问题（1 高、2 中、3 低），见 ROADMAP 184。最重要的（高危）：上一轮为了解决“`--force` 混入旧文件”加的清理，会把文件夹里名字出现在 outputs.txt 中的用户自己的文件也删掉；现在 forge 只删自己上次写入的、逐个记录在 `.forge/saves/` 里的文件名，绝不删其他文件。另外：批量运行给出的续跑命令对以 “-” 开头的任务会失败（任务改放在 `--` 之后）；100–200 像素高的图片转 PNG 时只画出上面一条（改为在至少 300 像素高的窗口里画再裁剪，已用真实 Chrome 验证 40–301 像素）。
  - 第二十六轮（只看 184）：8 个问题（2 中、6 低），见 ROADMAP 185。最重要的：`--force` 只按文件名删除，用户在同名位置放回的文件、或者重建过的文件夹里的同名文件仍会被删；现在每个保存的文件都记下 inode、大小和修改时间（文件夹记设备号和 inode），只删完全没变过的，变过的保留并给出警告。另外任务里带 Tab（从表格粘贴）时，给出的续跑命令会变成另一个任务（现在 Tab 当空格，其他控制字符和文字方向字符直接拒绝并指出行号）。
  - 第二十七轮（只看 185）：9 个问题（1 中、8 低），见 ROADMAP 186。最重要的：被判定为“改过、保留”的文件，如果这次保存恰好也要写同名文件，还是会被覆盖（例如手改过的 `01 Post.txt`）；现在保存只会新建文件，同名位置被任何“不是 forge 原样写入”的文件占着时一律保留，新文件存成 `名字 (2)` 并给出警告。记录改为每个文件的 sha256（粗粒度时间戳、重新挂载的磁盘也能正确判断）；旧格式或损坏的记录会提示而不是静默忽略或报错；含从右到左标记的任务重新允许，续跑命令用 `$'…'` 原样还原。
  - 第二十八轮（只看 186）：3 个问题（1 中、2 低），见 ROADMAP 187。最重要的：续跑命令里的 `$'\u…'` 只在 UTF-8 环境下能还原任务，在 C/POSIX 环境（Docker、CI 常见）下 bash 原样保留转义，结果会花钱开一次新运行、跑的是别的文字；现在改成按 UTF-8 字节写 `\xHH`，任何环境都能还原（已在 C 和 C.UTF-8 下用 bash 实测）。另外同一文件夹同时有两次保存时会互删新文件（现在加了锁，留下的锁如果对应的进程已经不在会被接管）。
  - 这几轮的规律：`--save --force` 的“清理旧文件”前后改了四次才稳定。最终的做法是保存只新建、不覆盖；只删除内容哈希与记录完全一致的旧文件；同名位置被任何其他文件占着时，新文件改名为 `名字 (2)` 并给出警告。
- **没有调用任何真实模型**：全部用离线 provider；MCP Registry 只做了只读查询，没有启动任何加进来的服务器。

### 没做完的 / 未验证的

- 真实 Anthropic API、Codex/Gemini CLI 仍未验证（本环境没有 key 和登录）。
- 卡片和封面的文字宽度是估算的（没有字体度量），最终效果取决于看图设备的字体；PNG 由浏览器绘制。
- MCP Registry 添加的服务器没有实际启动验证。
- `--png` 只在 Linux 上用 Chrome for Testing 158 手动验证过；macOS 和 Windows 的默认安装路径没有测试；Ubuntu 的 snap 版 Chromium 只做了模拟（报错和 `forge doctor` 会提示），没有在真机上试过。
- `--save --force` 的“保存记录逐个文件更新”（保存中途被打断也有记录）是按代码推理的，没有用真正中断保存的测试覆盖。
- 面板里一次提交多个任务（`--tasks` 的面板版）还没做，记在 ROADMAP 的 Later / ideas。
- ROADMAP 151–157 的条目在当时的提交里写入失败（第 150 项误删了一个标题），本次已从当时的文本恢复并说明。

### 建议下一步

1. 用真实模型跑一次 promo 工作流（含 cards 步骤），看卡片在真实文案上的分点效果。
2. 用对比页面比较同一步骤在不同模型上的效果（第 3 号 issue 的初衷）。
3. 有 key 时跑 `npx tsx examples/live-smoke.ts`。
4. 在装了 Chrome 的电脑上试 `forge workflow run promote --tasks week.txt --save posts --png`，看一周的帖子和 PNG 是否顺手。
5. 面板版的批量运行（在运行表单里一次填多个任务，服务器依次执行，可以取消剩下的）——需要先把运行接口整理成可以排队调用的函数。

## 第三次 · 2026-12-07 12:30 – 14:20 JST（生态）

### 一句话总结

按“先把生态搭好、先不测 API”的要求，把 forge 接到大家已经在用的工具上（ROADMAP P7，第 119–139 项）。具体来说：
- forge 自己能作为 MCP 服务器给 Claude Code 等客户端使用（`forge mcp serve`，技能还会变成斜杠命令）。
- 能直接安装 Claude Code 的插件和插件市场。官方市场内置，可以按名字搜索和安装。
- 反过来，能把 forge 的 agent 导出成 Claude Code subagent，把整个工作区打包成插件。
- 一条命令配置 13 个常用 MCP 服务器。
- GitHub Action 把评测套件变成 CI 检查。
- agent 能读取项目的 AGENTS.md / CLAUDE.md。

之后按新要求研究了 24 个知名项目的 README，重做了 README：明暗两套 Logo、语言切换、真实面板截图、会自己打字的终端动画，并新增了日文版。

两轮独立审查共发现 31 个问题（1 个严重、2 个高危），全部修复，每个修复都有在旧代码上会失败的测试。这次没有调用任何模型（按要求不测 API），花费 $0。

### 做了什么

| 条目 | 内容 |
| --- | --- |
| 119 `forge mcp serve` | forge 作为 stdio MCP 服务器，提供这些工具：运行 agent 和工作流（`run_agent`、`run_workflow`）、共享记忆（`search_memory`、`remember`）、技能库（`load_skill` 等）、费用报告（`cost_report`）。通过它发起的运行照常记 trace、计费、受预算约束。客户端取消调用或退出时，运行会被中止。另有 `--agents`/`--tools` 限定范围，`--yes` 之外写文件和执行命令一律拒绝。 |
| 120–121 插件与 subagent | `forge plugin add <目录|git URL|市场>` 把 Claude Code 插件装成 forge 文件：技能、转换后的 agent、MCP 服务器（要重新信任才会启动）、forge 自带的工作流和评测。锁文件记下每个文件的哈希，`remove` 只删没改过的文件。`forge agents import .claude/agents` 导入 subagent，转换时**只会收窄、不会放宽**权限：带范围的工具、单个 MCP 工具一律不授予，并说明原因。插件里的任何东西在安装时都不执行，包括 hook。 |
| 122 `forge mcp add` | 13 个常用服务器的目录（filesystem、git、fetch、playwright、context7……），包名、启动命令和变量名都对照 npm / PyPI 和各自 README 核对过。也能加自己的服务器；密钥只能写成 `${VAR}` 引用。 |
| 123 GitHub Action | `uses: steinsgo/agent-forge@main`：把评测套件当作 CI 检查，生成 JUnit 报告，带成本和 token 门禁；本仓库 CI 用离线 provider 自测。 |
| 124–125 补全与脚手架 | `forge completion bash|zsh|fish`（会补全当前工作区的 agent、工作流、评测套件、技能、模型名）；`forge new agent|workflow|eval|skill|plugin`，生成带注释、按原样就能加载的模板。 |
| 126 docs/ECOSYSTEM.md | 所有集成点集中在一页，含 Claude Code、Claude Desktop、Codex、Gemini CLI、VS Code 的连接配置。 |
| 127 对照真实生态核对（不调用模型） | Claude Code 能连上 `forge mcp serve`。官方插件市场（316 个插件）：55 个本地插件全部能读取，其中 44 个 subagent 能转换；抽样 25 个 git 托管插件，24 个能安装（剩下 1 个仓库需要登录，现在报错会直接说明）。`claude plugin validate` 通过 `forge new plugin` 生成的插件。 |
| 128 本仓库是插件市场 | `forge-skills` 插件携带 forge 自带的 6 个技能；Claude Code 能从本地检出安装它。 |
| 129–131 AGENTS.md、体检、面板 | `projectInstructions: true` 把项目的 AGENTS.md（没有时用 CLAUDE.md）放进 agent 的提示词。`forge doctor` 检查哪些 agent 读哪份说明，以及插件装的文件是否被改动或丢失。面板新增“Integrations”页。 |
| 132 第十五轮审查修复 | 19 个问题全部修复。严重的一个：市场条目名 `../../.git/hooks` 被直接当作安装目录，可以在工作区外删除和写入，下次 commit 时就会执行一个 git hook。其余包括：转换后的 subagent 权限比 Claude Code 里还宽；`plugin update` 能替换已信任 MCP 配置背后的代码；插件服务器被写进 Claude Code 的 `.mcp.json`；被篡改的锁文件照样被执行；`forge mcp serve` 在 stdin 打开时不理会 SIGTERM，等等。 |
| 133–134 按名字安装、导出与打包 | `forge plugin search postgres`、`forge plugin add neon@claude-plugins-official`（实测装上 7 个技能和一个远程 MCP 服务器，未信任前不会启动）。`forge agents export` 把 agent 导出为 subagent，导出后的权限不超过它在 forge 里的权限；`forge plugin pack` 把工作区打包成插件，Claude Code 能校验并安装。 |
| 135 技能变成斜杠命令 | `forge mcp serve` 把每个技能作为 MCP prompt 提供，Claude Code 里显示为 `/mcp__forge__<技能>`。 |
| 136 安装包复验 | `npm pack` 后全局安装到临时前缀：`new`、`plugin add`、`mcp add`、`completion`、`doctor` 都正常，Claude Code 能连上装好的 `forge mcp serve`。顺带修复：`forge … | head` 会因 EPIPE 打出堆栈。 |
| 137 README 改版 | 研究了 uv、opencode、langgraph、excalidraw、lobe-chat、ragflow、codex、claude-code 等 24 个 README 的做法：居中头部、明暗两套 Logo（`<picture>`）、徽章、语言切换（English · 简体中文 · 日本語，日文版新增）、导航行；真实面板截图作头图（明暗两版，WebP，每张 23–60 KB）；三步上手；全部命令和真实实测数据收进折叠块。中文版按同样结构重写。图片由 `scripts/readme-images.mts` 和 `scripts/readme-terminal.mts` 从离线演示工作区生成，可以复现。 |
| 138（未做） | MCP Registry（官方 MCP 服务器目录）的搜索和一键添加：已完成接口调研和 6,000 个条目的统计，并写好设计，见 ROADMAP。 |
| 139 第十六轮审查修复 | 对第 132 项的修复做的第二轮审查，修复要点见下方“验证结果”。新增 11 个回归测试，在旧代码上全部失败；审查者自己的攻击脚本也重新跑过，全部失效。 |

### 验证结果

- **测试**：85 个测试文件、833 个测试全部通过。覆盖率（14:15 JST 测）：语句 93.4%、分支 85.9%、函数 93.7%、行 96.5%，比第二晚略低，因为新增的生态代码多是文件和进程边界。每个提交前都跑了类型检查和全部测试；本次所有推送的 CI 均通过（最后一个 94956b5 推送时仍在运行）。
- **没有调用任何模型**：所有对 Claude Code 的核对都用隔离的配置目录，只做连接、校验、安装，不发提示。
- **对照真实生态**：见上表第 127、128、133、134、136 项。
- **README 渲染**：用 GitHub 自己的 cmark-gfm 加 GitHub 的 markdown 样式，在 Chromium 里按浅色/深色、桌面/手机渲染三种语言版本，没有横向溢出，也没有加载失败的本地图片。终端动画滚动到可见时才开始播放，“减少动态效果”下直接显示全部内容。没有在 github.com 上实际查看（仓库私有，本环境没有登录的浏览器）。
- **两轮独立审查**（只读子 agent，每个问题都附复现脚本；轮次沿用 ROADMAP 里的编号 fifteenth / sixteenth review，与第二晚报告里自己的计数不同）：
  - 第十五轮：19 个问题（1 个严重），见第 132 项。
  - 第十六轮：12 个问题加若干小问题（2 个高危），见第 139 项。修复要点：
    - 不再穿过符号链接写入，悬空链接也算“已占用”，文件以独占方式创建。
    - 所有原子写改用随机临时文件名（以前一个仓库可以预先放 32,768 个链接）。
    - 插件内容标记改用完整 sha256（以前 12 位十六进制可以在约 45 秒内造出碰撞）。
    - `update` 不再顺带覆盖用户自己的技能、agent、服务器；安装或更新失败时把一切放回原样。
    - subagent 的 MCP 授权不再放宽。
    - 链接形式的 `plugin.json` 不再读取（它可能指向用户自己的 `~/.claude.json`，里面有 token）。
  - 每个修复的测试都先在旧代码上确认会失败。

### 没做完的 / 未验证的

- **第 138 项（MCP Registry）没有实现**，只做了调研和设计。按你“觉得 ok 可以停”的意思，没有在收尾前赶工一条新的安装路径。
- **第十六轮的修复还没有经过独立复审**：重写了安装的写入和回滚逻辑，值得再审一轮。
- `forge mcp serve` 只在 Claude Code 上实测连接过。Claude Desktop、Codex、Gemini CLI、VS Code 的配置都来自各自的文档，没有实际试过。
- zsh 和 fish 补全没有运行（本环境装不上）。
- 真实 Anthropic API 仍未验证（按要求这次不测）。
- 仓库是私有的，所以 `steinsgo/agent-forge` 这个插件市场、GitHub Action 和 README 里的 CI 徽章，只对有访问权限的人可用。
- 第十六轮的遗留项（macOS/Windows 上技能等名字的大小写冲突、插件里的裸 git 仓库、转换后的 agent 读取共享记忆）如实记在 ROADMAP 的 Later 小节。

### 建议下一步

1. 对第 139 项（安装写入/回滚的重写）做一轮独立复审。
2. 实现第 138 项：`forge mcp search` 和从 MCP Registry 添加服务器（调研数据和设计已在 ROADMAP），配上审查。
3. 在 Claude Desktop、Codex、Gemini CLI、VS Code 里各接一次 `forge mcp serve`，再核对 docs/ECOSYSTEM.md。
4. 有 key 时跑 `npx tsx examples/live-smoke.ts`，并用 `forge eval run <suite> --context off,balanced,aggressive` 实测上下文预设。
5. 公开仓库或发布 npm 包（许可证已按要求定为 MIT，见第 140 项；`package.json` 仍标着 `private`，防止误发布），之后插件市场、Action 和徽章对所有人可用；届时在 github.com 上看一遍 README 的明暗主题和终端动画。

## 第二晚 · 2026-12-03 23:10 – 12-04 09:00 JST

### 一句话总结

在另一个会话加入的“跨厂商调度”（让 agent 通过 Claude Code / Codex CLI / Gemini CLI 运行）之上，补齐了它留下的 4 个条目（56–59），又按对真实使用者的价值追加了 60–118。最重要的几件事：CLI agent 能通过**工具桥**调用 forge 自己的工具（skill、记忆、委派）；新增**评测（`forge eval`）**——用 YAML 写任务和检查项，保存每次的通过率、成本和 token，横向对比模型 / 上下文预设 / 技能开关，并可在 CI 里做费用门禁；新增 **OpenAI 兼容 provider**（OpenAI、Ollama、vLLM、OpenRouter……）；**预算跨进程生效**——守卫跟随账本文件，面板、聊天、定时任务共用一套上限，轮转、截断、并发写入都能正确处理，每次调用带 id，不重算也不漏算；forge 的读文件工具和技能资源**拒绝读取密钥类文件**，技能目录不能借符号链接逃出工作区；离线 provider 的**模拟花费单独标注**，不再冒充真实花费；`run_command` 超时会停掉整个进程树。全晚做了多轮独立审查（见“验证结果”），发现的问题全部修复，每个修复都有在旧代码上会失败的测试；其中最严重的几个：仓库自带的 Claude Code hook 在“只读” agent 下会执行命令、`.forge/skills` 符号链接能把私钥交给模型、两个 Forge 共用总线时预算上限可被绕过。

### 做了什么

| 条目 | 内容 |
| --- | --- |
| 56 工具桥 | 每次 CLI 运行临时起一个本地 MCP 服务器（127.0.0.1、随机 token、Host 校验、拒绝浏览器请求），把该 agent 的 forge 工具（`load_skill`、`remember`/`recall`、`delegate`、工作区 MCP 工具……）提供给 Claude Code 和 Codex。每次调用都走 runtime 的正常工具路径：hook、审批、trace 事件。读写文件和执行命令类工具不桥接，仍由 CLI 自己的权限模式管。 |
| 57 失败运行也计费 | CLI 运行失败（轮数上限、超时、中断）前已经花掉的 token 和费用会记进账本、预算和运行总计（`stopReason: "error"`）。 |
| 58 OpenAI/Google 价目 | 18 个 OpenAI 模型、10 个 Google 模型，价格取自两家官方价目页（2026-12-03 读取），含长上下文分档和 Google 已公布的 2027-01-01 调价；Codex/Gemini agent 的花费因此能被美元预算限制。 |
| 59–60 chat 续接会话 | `forge chat` 里 Claude Code agent 每轮用 `--resume` 接着自己的会话，只发新消息；历史被压缩或改动时自动回退为重放。实测发现续接在短对话里**反而贵 27%**（会话上下文逐轮增长），换来的是 CLI 自己上下文的连续性；因此加了 `--replay` 开关，并把数据写进 docs/BACKENDS.md。 |
| 61 流式输出 | Claude Code agent 的回答逐字流式显示（`--include-partial-messages`）。 |
| 62 面板 | 总览页新增“按后端统计费用”（Anthropic API / Claude Code / Codex CLI / Gemini CLI）。 |
| 63 无 API key 路径 | 只装了 Claude Code、没有 API key，也能完整跑团队模板的工作流（实测见下）。 |
| 64 工具桥提示词 | 实跑中发现的两个问题：agent 会把 skill 读两遍（文件一遍、工具一遍），以及第一次调用常猜错参数名；改为只提示工具、并列出参数签名后，实测一次成功。 |
| 65 审查修复 | 第五轮审查的 7 个问题，见“验证结果”。 |
| 66 评测 `forge eval` | `.forge/evals/*.yaml` 写任务和检查项：包含/不包含/等于/正则、调用了（没调用）哪些工具（CLI agent 自己的 `Read`/`Bash` 也算）、成本/token/轮数/耗时上限、运行状态、**LLM 评审**（独立 trace、单独计费，其它检查已失败时不花钱请评审）。`--repeat`、`--concurrency`、`--max-cost`（到上限后不再启动新用例）、`--model`/`--context` 覆盖；评测期间的记忆写入进临时副本，不污染项目记忆；结果存 `.forge/eval-runs/`，`history`/`show`/`compare` 逐用例对比；团队模板自带示例套件；docs/EVALS.md。 |
| 67 面板评测页 | 套件及最近结果、历次运行、单次运行的逐用例检查（失败的排前面）、工具、回答、trace 链接，以及与上一次运行的对比；Chromium 端到端检查覆盖。 |
| 68 CI 报告 | `--junit <file>` 输出 JUnit XML（失败/错误/跳过、回答与花费），GitHub Actions、GitLab、Jenkins 可直接展示；文档附 GitHub Actions 示例。 |
| 69 横向对比 | `--model a,b --context x,y`：每个组合各存一次运行，表格对比通过率、成本、token，并指出“通过率最高的里面最便宜的一个”；`--max-cost` 覆盖整条命令。 |
| 70 OpenAI 兼容 provider | `--provider openai` 和 agent 定义里的 `model: openai:<模型>`：OpenAI、Ollama、vLLM、LM Studio、OpenRouter 等任何 Chat Completions 接口；forge 自己跑工具循环，所以 skill、记忆、委派、MCP、预算、trace、评测都照常工作；流式（含跨 chunk 拼接工具调用）、缓存 token、重试、`forge doctor` 检查；不新增依赖；docs/PROVIDERS.md。 |
| 71 审查修复 | 第六轮审查（针对评测）的 10 个问题，见“验证结果”。 |
| 72 自定义价格 | `.forge/pricing.json` 给 forge 价目表以外的模型（OpenRouter、Azure、自托管、微调模型）定价；校验字段、支持日期/版本变体、可覆盖内置价格、写 0 表示有意免费；`forge models` 显示、`forge doctor` 检查；OpenAI 兼容 provider 遇到无价格模型会提示一次。 |
| 73 成本闸门 | `--baseline <运行 id 或已提交的运行文件>` 加 `--max-cost-increase` / `--max-token-increase`：共同用例的成本或 token 涨幅超过阈值就让 `forge eval run` / `compare` 失败，CI 里能拦住“用例都过了但贵了一倍”的改动。 |
| 74 从真实运行生成用例 | `forge eval add <suite> --from-trace <id|latest>`：把一次真实运行变成用例（任务、agent、按实际花费留余量的成本/轮数上限、带 trace 和回答摘要的注释），追加到 YAML 时保留原有注释。 |
| 75 安装包走查 | 从 `npm pack` 的安装包按 README 走一遍（init → doctor → 经 Claude Code 实跑评测 → JUnit → eval add → models → 面板）：发现 `latest` 会选中评测自己的用例运行（评测 trace 改为 `evaltrace_` 前缀并跳过）、用例 id 在词中间截断、`forge init` 没提示无 key 用户可用 Claude Code。 |
| 76 多轮用例 | `turns: [...]`：同一个 trace 里按轮发送、带上对话历史，可测聊天和记忆行为；评审能看到每一轮；某一轮失败就停止并说明是哪一轮；`eval add` 能把 `forge chat` 的 trace 记录成多轮用例。 |
| 77 面板发起评测 | `--allow-runs` 时每个套件有“Run”按钮（二次确认），后台运行时显示进度，结果照常保存；走控制面的 token、同源、并发限制，使用记忆快照。 |
| 78 OpenAI provider 审查修复 | 第七轮审查的 11 个问题，见“验证结果”。 |
| 79 技能使用统计 | `forge skills usage`：从最近的 trace 统计每个 skill 被加载几次、读了几个文件、上次使用时间，并列出从没被加载过、却每次调用都占索引 token 的 skill；面板 Skills 页新增“Used (30d)”列。 |
| 80 体检 | `forge doctor` 检查评测套件（例如把 `contains` 拼错成 `contians` 会报错）；ARCHITECTURE.md 补上评测模块、OpenAI 兼容 provider、pricing.json 和 eval-runs。 |
| 81 远程 MCP 服务器 | `.mcp.json` 里 `"type": "http"` 的服务器不再被跳过：Streamable HTTP 客户端（JSON 与 SSE 回复、会话 id、协议版本头、途中的通知、拒绝服务器发起的请求、超时/中止时取消、关闭时 DELETE）；`headers` 支持 `${VAR}`，且只在配置被信任后展开；信任提示会显示 URL 和 headers 原文。实测连上 DeepWiki 的公开 MCP 服务器（4.0.2），并由 Claude Code agent 经工具桥调用它答对问题（$0.0032）。 |
| 82 有无技能对比 | `forge eval run --skills on,off`：同一套用例分别在有技能和完全没有技能（提示里没有索引、没有 load_skill）时运行，横向对比通过率和 token。 |
| 83 技能预加载 | 实测发现 agent 从不主动调用 load_skill（4 次里 0 次）。agent 定义新增 `preloadSkills: auto`（与任务明显匹配的那个技能直接放进提示词）或技能名列表；`--skills on,off,preload` 可以量化它的效果。小样本实测：预加载时技能正文每次都在提示里，格式 2/2 正确，每次多约 345 token；默认行为不变（证据不足以改默认值）。 |
| 84 第三轮审查修复 | 10 个问题全部修复，每个都有在旧代码上失败的回归测试（详见下方“审查”）。 |
| 85 跨进程预算 | 以前每个进程只在启动时读一次账本，常开的面板、长时间的聊天和定时任务互相看不见对方的花费。现在账本每行记下写入者，每次预算检查前先读取别的进程新追加的部分（按字节切分、保留半行、处理截断），按天/月的 agent 与全局限额跨进程生效。 |
| 86 Claude Code 自带工具 vs forge 工具（实测） | agent 定义新增 `nativeTools: false`（Claude Code 以 `--tools ""` 运行，forge 的只读文件工具经工具桥提供；写文件/执行命令仍不可用）。实测（haiku，3 个关于本仓库源码的问题，各 2 轮，全部答对）：自带工具每轮 $0.0128 / 379k token，只用 forge 工具 $0.0066 / 97k token（**成本 −49%，token −74%**）；在自带工具之外再加 `repo_map` 反而更贵（$0.0194）。团队模板的 researcher、critic、writer 改为 `nativeTools: false`，critic 改用 forge 工具核对关键论断：同一工作区前后对比，`team-smoke` 2/3 $0.010 → 3/3 $0.0052，`report` 工作流 $0.0296 → $0.0129（−56%）。中间试过让 critic 完全不带工具（$0.0089），但它只能把论断标成“未核实”，报告变得含糊，所以没有采用。 |
| 87 辅助调用也受预算约束 | 上面那次实测里，模板的 critic 在核对代码时发现：记忆抽取和上下文压缩的 LLM 摘要直接调用模型、不经过预算检查。现在超出预算时记忆抽取会跳过并给出警告，压缩改用免费的抽取式摘要；它们的费用也改用与主循环相同的计价（CLI 自报的费用优先、未定价会标记）。 |
| 88 面板“配置问题”卡片 | 概览页最上方列出所有没加载成功的配置（agent 定义、工作流、评测套件、技能、pricing.json、budgets.json、MCP 配置）——等于把 `forge doctor` 搬进面板；修复了一个 bug：budgets.json 写错时概览页和预算页直接返回 HTTP 500。 |
| 89 第四轮审查修复 | 11 个问题全部修复（详见下方“审查”），每个都有在旧代码上失败的回归测试；修复过程中还发现并修了一个偶发问题（同一毫秒内开始的运行顺序会颠倒）。 |
| 90 故障排查文档 | 新增 `docs/TROUBLESHOOTING.md`：常见报错（没有 key、CLI 未安装/未登录、模型没有价格、pricing.json/budgets.json 写错、工具被拒、MCP 配置未信任、Claude Code 拒绝读文件、技能从不加载、评测门禁、面板端口被占用）各自的含义和处理办法；引用的报错原文都对照代码核对过（核对时删掉了一个并不存在的环境变量）。 |
| 91 账本标记“没有价格”的调用 | 账本记下哪些调用的模型没有价格；`forge ledger` 末尾会提示“费用不完整：N 次调用没有价格”，面板首页把这些模型列为问题——以前总花费会悄悄偏低。 |
| 92 安装包全流程复验 | 重新 `npm pack` 并安装到全新前缀：init → doctor → 经 Claude Code 实跑评测 3/3（$0.0055 + 评审 $0.0008）→ JUnit → eval add → ledger → 面板界面与 API 全部正常。第一次尝试正好撞上账号的 5 小时用量上限：每个用例都带着 Claude Code 自己的报错迅速失败，并正确记为错误；这暴露出一个问题——这种“全部失败、0 token”的运行会被当成下一次的对比基线（任何费用都会显示为“从 $0 上涨”），已修复。 |
| 93 评测遇到共同原因就停 | `forge eval run` 遇到每个用例都会同样失败的原因（没有 provider、CLI 没装/没登录/到了用量上限）时，在第一个用例就停下，其余用例标为“跳过”并写明原因，不再一个个失败、白等超时。 |
| 94 doctor 检查 Claude Code 登录 | `forge doctor` 用 `claude auth status`（离线、不调用模型，只显示是否登录和登录方式，不显示账号）判断 Claude Code 是否已登录，不再一律写“未检查登录”；面板的评测对比会注明上一次运行的设置不同。 |
| 95 第十轮审查修复 | 9 个问题全部修复，详见“验证结果”。最重要的一个：forge 的读文件工具能读 `.env` 和私钥——改为拒绝读取这类文件。（下一轮审查发现技能资源这条路还没堵上，见 97。） |
| 96 补测试覆盖最低的用户路径（顺带修了 4 个缺陷） | 按覆盖率找出用户最常走、却没有测试的路径并补上，过程中发现并修复：远程 MCP 服务器重启或会话过期（HTTP 404）后，它的工具在 forge 重启前一直不可用——按 MCP 规范改为自动开新会话并重发一次（并发请求共用一次续会话）；`forge skills new` 不带 `--description`（默认描述里有 “: ”）或描述里有 “ #”、引号时，生成的 SKILL.md 无法解析或描述被截断；`--limit` 写错时 `forge memory list` / `forge runs` 显示“还没有记录”；Claude 4.5+ 的 `model_context_window_exceeded` 停止原因被当成正常结束（被截断的工具调用可能被执行）。另补了工作流失败后 `--resume`（核对账本确认已完成节点不重复付费）、面板请求校验与 `/api/agents`、MCP HTTP 客户端握手/分页/中止/SSE 的测试。整体覆盖率：语句 93.5% → 94.4%，分支 85.8% → 86.9%，函数 93.9% → 94.9%。 |
| 97 第十一轮审查修复 | 6 个问题加 1 个早已存在的问题全部修复，详见“验证结果”。最严重的：仓库可以提交一个指向工作区根目录的技能目录（`.forge/skills/x -> ../..`），于是 `read_skill_resource` 能把 `.env` 和私钥交给模型、写进 trace——现在技能发现拒绝这种链接，技能资源也永远不包含密钥类文件。另外 `forge ledger --since 7d` 支持“多久以前”。 |
| 98 用环境变量设默认 provider | 新增 `FORGE_PROVIDER`：没有 API key、平时用 Claude Code 登录的人 `export FORGE_PROVIDER=claude-code` 一次即可，不必每条命令都加 `--provider`（显式的 `--provider` 仍然优先；只读用户自己的环境变量，仓库内容改不了）。`forge doctor` 会显示它、不再为用不到的 Anthropic key 报警，并在它对应的 CLI 没装或没登录时直接判失败。实测：只设 `FORGE_PROVIDER=claude-code`、不加 `--provider` 的 `forge run` 确实经 Claude Code 运行并答对（账本模型 `claude-code:claude-haiku-5-5`，$0.0084）。另用真实 Claude Code 2.1.335（haiku，$0.0012）实测了密钥文件拒读：`nativeTools: false` 的 agent 被要求读 `.env`，forge 的 `read_file` 拒绝，agent 如实说明读不了，trace 里没有这个 token。 |
| 99 导出与面板性能 | `forge export`（OpenTelemetry）以前把每次模型调用都标成 anthropic，经 Codex、Gemini CLI 或 OpenAI 兼容 API 的调用在观测工具里会被算到错误的厂商名下——改为按模型判断（无法判断时不写，而不是写错）。面板缓存已解析的账本，只读新追加的部分：10 万次调用（29 MB）的账本上，首页从 809 ms 降到 408 ms，预算页从 521 ms 降到 138 ms（实测）。另补了 stdio MCP 客户端、工作流文件校验信息与 `retries:` 的测试。 |
| 100 `forge context` 的技能分组 | `forge context <trace>` 把有意预加载的技能正文（`preloadSkills`）算进了“技能索引”，用户会误以为索引本身很贵；现在单独列为“技能（预加载）”，也不会被当成浪费。补了这份报告各条省 token 建议的触发条件测试。 |
| 101 第十二轮审查修复 | 审查第 97 项的修复，发现 2 个实质问题并修复：（1）我在 97 里引入的回归——创建预算守卫的那个 Forge 关闭时，会把同时借用这个守卫的另一个 Forge 的计费一起关掉（同一条事件总线时，后者的花费完全不再计入、上限失效）；现在所有 Forge 都以同样方式持有守卫，最后一个关闭的才释放账本文件。（2）对技能目录符号链接的拦截可以绕过：把 `.forge/skills` 本身做成 `-> ../..`，工作区和它旁边的其他项目都会被当成技能（审查者借此把一个 service-account 私钥送到了模型）；现在项目技能必须真实位于工作区之内。另修了守卫库接口的 4 个边界情况、`--since 1M` 被当成 1 分钟的问题，并在故障排查里写明“账本请移走，不要原地编辑”（长期运行的面板/聊天会把改过的账本再算一遍，这是设计上的限制，今晚之前就存在）。 |
| 102 安装包全流程再复验 | 用今晚最终代码重新 `npm pack` 并全局安装到全新前缀：`init --template team` → `doctor`（设了 `FORGE_PROVIDER=claude-code`，不再要求 API key，显示 Claude Code 已登录）→ `run`、`skills new` + `validate`、`ledger --since 7d` → 只靠 `FORGE_PROVIDER` 经 Claude Code 实跑 `eval run team-smoke`：3/3 通过，$0.0048 + 评审 $0.0008 → `forge dashboard` 页面与 API 均正常。 |
| 103 第十三轮审查修复 | 审查此前未经审查的提交（MCP 续会话、`FORGE_PROVIDER`、面板账本缓存、停止原因）和第 101 项，发现 6 个问题外加 1 个早已存在的问题，全部修复：两个面板请求同时读账本缓存会把同一段读两遍（2 万次调用显示成 37771 次，之后又漏行）——改为串行读取；工作区内的技能目录如果其 SKILL.md 是指向工作区外的符号链接，仍会被加载——现在 SKILL.md 本身也必须在工作区内；账本缓存和预算跟随器对 BOM、末尾没有换行的最后一行的处理与 `forge ledger` 不一致——三者统一（最后一行只算一次）；MCP 续会话时调用方中止不再被忽略；只读面板不再因 `FORGE_PROVIDER` 写错而起不来，默认 provider 缺 key 时 `forge doctor` 判失败；两个 Forge 共用一条事件总线时每次调用被记两遍账——改为每条总线、每个工作区只记一次。 |
| 104 第十四轮审查修复 | 审查第 103 项等提交，发现 3 个问题，全部修复：（1）中等，是第 103 项引入的回归——两个 Forge 共用一条事件总线时也共用一个账本写入者，后打开的 Forge 自己的预算守卫会跳过这个写入者的**所有**账本行，包括它打开之前另一个 Forge 已经花掉的钱：上限 3000 token、已花 3268 时它照样运行；借用面板守卫的 Forge 关闭后，另一个 Forge 继续花的钱也不再计入。现在守卫只跳过“它实时计数这条总线期间”写下的行（开始和停止计数时记下账本文件与长度，轮转前后也分得清）。（2）MCP 续会话恰好在调用方中止后的几个微任务里失败，会留下未处理的 Promise 拒绝，CLI 进程会因此退出。（3）同一个工作区经符号链接路径打开时，共用总线仍会记两遍账。 |
| 105 `forge skills validate` 可读性 | 有一个技能目录加载失败时，`forge skills validate` 把它的绝对路径当作技能名、消息开头又重复一遍路径再截断到 70 个字符：表格约 200 列宽，真正的原因（“缺少 YAML frontmatter”）被截掉；`--json` 里也是截断的消息。现在显示工作区内的相对路径，消息不再重复路径，`--json` 每个问题一个对象、消息完整；`skills list` 和面板的问题列表也不再重复路径。补了整个工作区校验和 `skills usage`（没有 trace 时）的首批测试。 |
| 106 空状态提示 | 没有评测套件 / 工作流时，`forge eval list`、`forge workflow list` 让用户去看 docs/EVALS.md、docs/WORKFLOWS.md——这两个文件并不在 npm 包里。现在直接给出可用的命令（`forge eval add <套件> --from-trace latest`、`forge init --template team`）。新增一个测试，固定全新工作区里每个只读命令的提示和退出码。 |
| 107 `forge doctor` | 体检完全不看 `.forge/workflows`：一个加载不了的工作流文件（例如 `nodes: 5`）照样“全部通过”，而面板会把它列为问题——现在会检查。出错的 agent / 技能 / 工作流 / 评测文件只用工作区内的相对路径写一次（之前 agent 文件的绝对路径会出现两遍）。 |
| 108 npm 包附带文档 | README（随包发布）链接的 docs/EVALS.md、BACKENDS.md 等，以及 `forge eval --help`、`forge models --help` 提到的文档，npm 包里一个都没有。现在包里附带 9 份用户文档（约 130 kB，构建日志和调研笔记不带），帮助文字给出本机上文档的实际路径；测试保证 README 提到的文档都在包里。docs/SKILLS.md 补全了校验规则代码表。 |
| 109 模拟花费单独标注 | 没有 key 时 `forge init` 建议用 `--provider echo` 试用；这类调用根本没有发给模型，forge 按标价模拟 token 和费用（为了能离线试用预算、费用报告和评测门禁），但记账方式和真实调用完全一样：`forge run` 显示 “$0.011”，`forge ledger` 和面板把它算成 Anthropic API 上 claude-opus-5-5 的花费，无法区分。现在离线 provider 的回复带 `simulated` 标记，一路写进账本；`forge run`/`workflow`/`chat`/`eval` 显示“simulated (offline provider, not spent)”，`forge ledger` 单独列出模拟部分，面板把它们归为“offline (simulated)”并在总花费下注明。预算仍然计入它们（这样才能离线试用预算），文档写明。 |
| 110 基准测试可复现 | BENCHMARKS.md 说基准是确定性的，但两次 `npm run bench` 的记忆召回那两行每次都差几个 token（召回内容里带着随机的记忆 id）。记忆库现在可以注入 id 生成器，基准用与真实 id 同样形状的固定 id 和固定时钟；连续两次运行的输出完全相同，并已重新生成 BENCHMARKS.md。 |
| 111 `run_command` 超时 | 工作区的 `run_command` 工具超时或中止时只给命令本身发 SIGTERM，然后等待所有持有其输出的进程结束：`npm test` → node → 服务器这类命令会远远超过超时（超时 1 秒，实际 8 秒才返回；如果是服务器就永远不返回，中止也没用），子进程还留在后台。现在会停掉整个进程树，中止如实报告为中止；命令退出 2 秒后即返回，即使它留下的进程还占着输出。 |
| 112 第十五轮审查修复 | 审查第 104 项的预算修复，发现 4 个问题：用“文件身份 + 字节偏移”标记实时计数区间，在 copytruncate 轮转后失效（聊天、面板这类长时间运行的 Forge 会把调用算两遍——上限 10000 token、实际只花 8177 就拒绝；借用的守卫则漏算另一个 Forge 的 6540 token）；账本被删除后新文件复用同一 inode 时也会漏算（5000 token 未计入；随机测试 2000 次里 513 次不一致）；同一条总线上换了记录器或挂了两个工作区的账本时会算两遍；区间记录从不清理。改为每次模型调用都有一个 id，由账本写进该行；守卫只跳过它实时计过的那些调用（记住最近 50000 个）。审查者的复现脚本全部通过，改写后的随机测试 4000 次 0 不一致。 |
| 113 第十六轮审查修复 | 审查第 105–110 项，发现 8 个问题：最严重的是我在第 109 项引入的回归——`--provider echo` 只替换默认 provider，写了自己 `model:` 的 agent 或评审（claude-code、codex、openai:…）仍然真实运行，但评测摘要按 provider 名字把全部费用标成“模拟、未花费”；现在所有摘要都按实际测得的模拟费用标注（全部 / “其中 $X 为模拟”）。另外：聊天把混合会话整个标成模拟；单个技能目录校验、面板的错误列表、doctor 的重复套件提示里还有绝对路径；在子目录里按提示 `forge init --template team` 会建出第二个嵌套工作区（现在提示带 `--root`，并且 init 会提醒）；doctor 对引用了不存在的 agent 或有环的工作流仍显示通过；注入的记忆 id 生成器重复时会悄悄覆盖另一条记忆。运行列表和 OTLP 导出里的模拟标注随后在第 114 项补上。 |
| 114 运行列表标注模拟 | 运行索引记录每次运行中模拟的费用；`forge runs` 和面板的运行列表标出 “sim”（全部）/“~sim”（部分），OTLP 导出的模型 span 带 `forge.simulated`。 |
| 115 评测表格标注模拟 | `forge eval list`、`eval history` 和多变体对比表里的费用列，对模拟的费用标 “sim” / “~sim”，表下有说明（JSON 输出不变）。 |
| 116 第十七轮审查修复 | 审查第 111–112 项。预算调用 id 方案在所有探测下都正确（随机测试、双进程、端到端限额）；问题都在 `run_command`：运行已中止（例如审批提示还开着时运行超时）后仍会启动命令并等它跑完；忽略 SIGTERM、又不占输出的子进程在调用返回后永远不会被 SIGKILL；进程树清理依赖 `ps`（现在 Linux 上直接读 /proc）；SIGKILL 阶段在 pid 被复用后可能杀到无关进程（在私有 pid 命名空间里复现；现在按进程启动时间核对身份）；命令退出后状态行仍声称“已杀掉”；留在后台的进程在下次写输出时会因管道被关而死掉。另修了两个早已存在的问题：截断输出的“结尾”并不是真正的结尾；跨读取边界的多字节字符变成乱码。 |
| 117 第十八轮审查修复 | 审查第 113–115 项，发现 11 个问题。最重要的是第 113 项引入的回归：`~/.forge` 放着个人技能，于是家目录被当成其下所有没有 `.forge` 的项目的工作区，新提示会建议 `forge init --root ~`，在新项目里 `forge init` 还会提醒“~ 已经是工作区”（这些项目里的运行也会记到 `~/.forge`）——现在家目录只在 forge 就在家目录里运行时才算工作区。另外：运行索引把记忆抽取、压缩这类辅助调用算进了运行的模拟费用，真实运行会显示 “sim”；没有价格的真实调用费用为 $0，让混合运行被说成“全部模拟”——现在按调用次数判断；doctor 会像真正运行一样构建每个 agent（未知工具、委派、没有配置的 MCP）；模拟与真实的费用对比会注明；`eval add` 不再从模拟运行推出费用上限；路径缩短只改写真正的路径前缀（之前 `/opt/app/x` 在根为 `/app` 时会变成 `/optskills/x`）。OTLP 的运行 span、JUnit 报告和面板的 trace、评测页面也都标注了模拟费用。没做：第 113 项之前保存的评测记录没有记下哪部分是模拟的，仍显示普通费用。 |
| 118 第十九轮审查修复 | 审查第 116 项（`run_command` 停止进程、pid 身份、调用 id），发现 9 个问题和 3 个理论问题，修复了 7 个：（1）中等——进程忽略 SIGTERM 时，计划中的 SIGKILL 在 forge 于宽限期内退出时会丢失（`forge run --timeout`、预算停止后最常见），现在 forge 退出时也会补发；（2）中等——截断输出会把 emoji 切成半个代理对（审查者的测试里 100 份 `📦 added package` 日志有 4 份），严格的 JSON 解析器会拒绝；（3）第 116 项引入的回归：输出末尾有大量空行时，截断后的结果停在省略标记处，真正的结尾（例如测试汇总）不见了；（4）库选项 `maxOutputChars: 0` 会保留全部输出（1.2 GB 输出直接让 forge 崩溃）；（5）正常退出的命令被报告为超时或“已杀掉”：CLI 后端已经正常退出、输出还在排空时遇到超时或中止，会被报告为超时（随后抛出 `backend_timeout`）；`run_command` 的命令恰好在截止时刻自己退出、而 forge 的事件循环正忙时（竞态；Linux 上已修复）；（6）/proc 属于另一个 pid 命名空间时可能给无关进程发信号；（7）构建进程树是平方复杂度。没修（低优先级，已记入 ROADMAP）：命令留在后台、不停输出的进程会让 forge 一直读取（占一个 CPU 核；这是第 116 项让这类进程不再因管道关闭而死的代价）；双重 fork / `setsid` 的进程不在进程树里（设计如此）；按启动时间核对身份的精度是 10 ms，macOS/BSD 的 `ps` 没有启动时间。每个修复都有在旧代码上会失败的测试。 |

### 验证结果

- **测试**：67 个测试文件、760 个测试全部通过；覆盖率（`npm run coverage`，08:30 JST 测）语句 95.6%、分支 88.6%、函数 95.6%、行 97.8%（今晚开始时为 93.5% / 85.8% / 93.9% / 96.6%）。每个提交前都跑了类型检查和全部测试，但有**两次**因为命令写法（管道吞掉了退出码）没拦住失败而推送了红色提交：一次约 30 秒（测试失败），一次约 1 分钟（`cac84bf`，类型检查失败，CI 显示 failure），都随即修复。第二次之后改用一个只有在 `npm run check` 自身退出码为 0 时才提交的脚本。除 `cac84bf` 外，GitHub Actions 在已完成的提交上全部 success。
- **用真实 Claude Code 2.1.335 实测**（不需要 API key），总花费约 $0.65（含后来的两次安装包复验、密钥拒读、FORGE_PROVIDER 实测，以及第 109 项的对照：同一工作区里一次 echo 运行记为模拟、一次经 Claude Code 的真实运行 $0.065 记为真实，`forge ledger` 正确区分）：
  - 工具桥：agent 调 `mcp__forge__remember` 写入 forge 记忆；`mcp__forge__load_skill` 加载 skill；`mcp__forge__delegate` 把任务委派给另一个 Claude Code agent（嵌套的第二个 CLI 进程读文件后回答正确）——都出现在同一个 trace 里。
  - 会话续接：第二轮确实带 `--resume` 运行，并从会话里答对了第一轮的数字。
  - 团队模板 `report` 工作流（研究 → 评审 → 撰写）全程走 Claude Code，3/3 节点成功，$0.015。
  - 预算：trace 预算 $0.006 时，前两个节点跑完后第三个节点在调用前被拒（CLI 调用无法中途打断，所以会超出最多一次调用的花费，文档已写明）。
  - 安全：仓库自带 `.claude/settings.json` 的 `SessionStart` hook 在旧参数下**确实执行了命令**，修复后不再执行。
  - 评测：`forge init --template team` 后 `forge eval run team-smoke`（haiku）3/3 通过，agent $0.0086 + 评审 $0.0027；第二次运行后 `forge eval compare` 正确给出逐用例的费用变化。haiku 对 sonnet 横向对比：haiku 2/3、$0.010，sonnet 3/3、$0.256——haiku 那个“失败”其实是**模板的问题**（它写了 “Vitest”，而检查区分大小写），改成不区分大小写后重跑 2/2 通过。这正是评测该发现的那类问题。
  - 从安装包（`npm pack` → 全局安装到临时前缀）实跑：团队模板评测 3/3、$0.0081 + 评审 $0.0007，JUnit 正常；关掉 Claude Code 自带工具后评审的提示从约 38k 降到约 4k token，**每次评审费用降 73%**（$0.0027 → $0.0007）。多轮用例（先告知截止日期、再提问）实跑通过，$0.0067。`--skills on,off`（提交信息用例，haiku 经 Claude Code，各 2 次）：agent 两种情况下都没有调用 load_skill，有技能时 2 次里 1 次用了 Conventional Commits 格式、无技能时 0 次，且都把回答包在代码块里；技能索引每次多花约 2k token——这正是这个对比要暴露的真实情况。第二次（`--skills on,preload`）：有技能但不预加载时 2/2 用了正确格式（索引那一行描述里就写着 “Conventional Commits style”），仍然没有调用 load_skill；预加载时 2/2；代码块问题各 1/2。
- **十五轮独立审查**（只读子 agent，问题都附复现脚本；修复前先自己确认）：
  - 第二十轮（审查第 117 项的提交）**没有完成**：审查子 agent 运行中触发了账号的 5 小时用量上限（08:10 JST 重置），没有给出结果；第 117–118 项的修复因此只经过我自己的测试，没有独立审查。
  - 第十九轮（第 116 项）：见上表第 118 项，9 个问题中修复 7 个（修复的里有 2 个是第 116 项引入的），其余 2 个低优先级的和 3 个理论问题如实记在 ROADMAP。
  - 第十八轮（第 113–115 项）：见上表第 117 项，11 个问题中 9 个已修复（其中 2 个是第 113 项引入的回归），剩下 2 个低优先级的显示问题如实记在 ROADMAP。
  - 第十七轮（第 111–112 项）：见上表第 116 项。预算的调用 id 方案没有发现问题（审查者自己的随机测试、双进程、copytruncate/改名/删除轮转下的端到端限额全部准确）；`run_command` 的 6 个问题和 2 个早已存在的输出问题全部修复，每个都有在旧代码上会失败的测试，审查者的复现脚本（含私有 pid 命名空间里的 pid 复用）在修复后给出正确结果。
  - 第十六轮（第 105–110 项）：见上表第 113–114 项，8 个问题全部修复（其中 1 个是第 109 项引入的回归）。
  - 第十五轮（第 104 项的预算修复）：见上表第 112 项，4 个问题全部修复；其中 copytruncate 下的重复计数是第 104 项引入的回归。审查者的脚本（copytruncate 下的聊天与面板、inode 复用两种情形、换记录器、两个工作区、大账本、超长行、Forge 级随机测试、双进程）在修复后全部给出正确结果。
  - 第十四轮（第 103 项的修复等）：见上表第 104 项，3 个问题全部修复，每个都先在当前代码上复现，新测试在旧代码上会失败；审查者的账本模糊测试（修复后又跑 1500 个随机文件）和 3 进程并发写压力测试结果仍完全一致。另有 1 条仅供参考、没有修：非 forge 的写入者如果直接接在“没有换行的完整最后一行”后面写，实时读取者和 `forge ledger` 的结果会不一致（forge 自己写入前总会先补换行，不会触发），已记入 ROADMAP 的 Later。
  - 第十三轮（此前未经审查的提交 + 第十二轮的修复）：见上表第 103 项，7 个问题全部修复，每个都先用审查者的脚本在当前代码上复现，新测试在旧代码上会失败。
  - 第十二轮（第十一轮的修复）：见上表第 101 项——其中一个是我自己在第 97 项引入的回归（共享预算守卫被创建者关闭），已修复并补了在旧代码上会失败的测试。
  - 第十一轮（第十轮的修复本身）6 个，外加 1 个早已存在的：技能资源读取器没有用上新的密钥文件规则，指向工作区根目录的技能目录能把 `.env`（经符号链接）和私钥交给模型，在 `nativeTools: false` 下还会经工具桥给 Claude Code（技能工具默认开启）；账本跟随器在“删除后重建”（ext4 会复用 inode）、copytruncate、改名轮转时仍会漏算或从中间读起，首次读取仍一次读完整个文件（540 MiB 的账本让所有带预算的运行和面板直接报错）——改为一直打开着账本文件：先看路径是否已轮转，再把旧文件读完、再从头跟随新文件，用文件开头的字节识别原地重写，首次读取也分块且不阻塞；面板与聊天进程只在启动时装载一次价格，补上价格后仍按 $0 记账——改为每次运行/每轮对话前重读 pricing.json；两个 Forge 共用一条事件总线和一个预算守卫时，先关闭的那个会让另一个的花费不再计入；密钥文件名单漏了 FIDO SSH 私钥、`.ppk`、Terraform 状态与变量、`.dev.vars`、`.yarnrc.yml`、Cargo/gh/gcloud 凭据等；文档里“没有 `tools:` 就没有任何工具”“在任何运行中都拒绝”等说法不准确（已改为如实描述：这是常见文件名的名单，不是保证）。第十轮那条提交说明里“search_text 不再搜索被指向的点目录”也说过头了：只限凭据类目录。每个修复都先在当前代码上用审查者的脚本复现，新测试在旧代码上会失败；审查者的 stat/open 竞争脚本在新设计下不再触发（稳态检查不再按路径打开文件）。
  - 第十轮（今晚第 86–94 项）9 个：账本被轮转（改名后新建同名文件）时，另一个进程的花费不再计入共享预算，预算形同虚设（现在按文件身份识别新文件并从头读）；账本里的负数会把预算“退回”——本地 OpenAI 兼容服务器报告负的 token 数会记成 −$12.5，手写一行 −1e6 同理——一次追加的超大数据还会让预算检查直接抛 RangeError（现在负数一律按 0，分块读取、每次最多 64MB、超长行丢弃）；pricing.json 覆盖带长上下文档位的模型且不写缓存价时，长上下文的缓存读取按 10 倍计费；面板里先开始的评测任务结束后，预算告警/超限事件不再进入 trace 和实时视图（现在由仍在运行的 Forge 接手）；面板的“没有价格”问题补上价格后也不消失；forge 的 `read_file` 能读 `.env`、私钥和 `.git/config`，在 `nativeTools: false` 下经工具桥给 Claude Code 用时绕过了用户自己的 Claude Code 拒绝规则（现在任何运行都拒绝读取这类密钥文件；文档如实写明 forge 的工具不受 Claude Code 权限规则约束）；文档说 budgets.json 写错时“不限额”（实际是拒绝所有运行，已逐个命令核对）、说只要 `nativeTools: false` 就能用 forge 的读文件工具（还需要在 `tools:` 里列出）；面板端到端脚本在原本没有 budgets.json 的工作区留下一个无效的 `{}`。每个修复都先用审查者的复现脚本在当前代码上确认，新测试在旧代码上会失败。
  - 第九轮（今晚自己的修复）11 个，其中几个是今晚引入的回归：本地模型（服务器忽略 `model` 字段）被按请求的 gpt-5.4-mini 标价计费且不警告；通过 Anthropic API 调用没有价格的模型时不警告；pricing.json 里一个可选字段写错就让整条价格失效，覆盖内置模型价格时丢掉缓存折扣（打九折反而让带缓存的调用贵 5 倍）；面板的评测任务看不到 budgets.json 的修改；同一条事件总线被预算计数两次；工作区打开失败后它的价格仍然生效；`preloadSkills: auto` 预加载的技能在后续消息里消失（还破坏 prompt cache）；没有价格的模型被评为“最便宜”；旧版本记录的聊天在 `eval add` 时只剩最后一句；评测记录没有写下实际用的模型和面板运行的访问模式。
  - 第八轮（评测门禁、价格文件、`eval add`、多轮、面板运行评测）10 个：不带 `--baseline` 时基线是“最新一次保存的运行”，哪怕它只跑了一个用例——用例 b 费用涨了 27 倍门禁仍然通过（现在默认基线是设置相同且跑过全部这些用例的最新一次，未比较的用例会点名）；没有价格的模型按 $0 记账，`maxCostUsd` 检查和费用门禁都“通过”，而 pricing.json 拼写错误只有 `forge doctor` 会说（现在标记为“费用未知”并判失败，`run/chat/workflow/eval` 都会打印警告；Azure 部署名的价格也按请求的 id 生效）；`eval add` 把工作流的两个节点、`/new` 前后的两段聊天拼成一段假对话（现在只串起真正接着上一轮历史的运行）；覆盖内置模型价格时丢掉 `effort:false` 等属性（Haiku 4.5 会收到它拒绝的 effort 参数），而且价格在同一进程里泄漏到别的工作区；面板评测在准备阶段失败会永远显示“运行中”，各个评测任务的预算互不可见；`eval add` 重排整个 YAML 文件（CRLF、长行、空行都被改掉）；名为 `2026` 的套件、名为 `null` 的 agent 无法新建；多轮超时信息报的是剩余时间；pricing.json 的部分坏值被静默忽略。
  - 第五轮（跨厂商模块）7 个：仓库的 Claude Code 设置/hook 绕过只读；记忆抽取等内部调用按用户上限权限运行；超时杀不掉 CLI 启动的子进程且会卡住；运行中途死掉时花费记为 $0；价格按子串匹配给“同族不同档”的模型套错价；工具桥调用在运行结束后还在跑；并发分叉共用同一个会话。
  - 第七轮（OpenAI 兼容 provider）11 个：API key 中间带换行时，fetch 的报错会带出 key 并写进 trace（现在启动时拒绝、所有报错脱敏）；流被截断、llama.cpp 的 `error:` 行、跨多行的 data 事件都会被当成正常的空回答（现在严格报错/拼接）；`length` 截断时仍按 tool_use 执行半截的工具调用；只认 api.openai.com，EU/Azure 主机拿到错误的参数；对非推理模型也发 `reasoning_effort`；vLLM 默认 16k 输出上限会超上下文（新增上限设置）；`OPENAI_BASE_URL` 会让 Codex agent 也连到 Ollama（新增 `FORGE_OPENAI_*` 变量）；流式工具调用分片缺 index 或复用 index 时拼错；退避等待不响应中止；`forge doctor` 与 provider 的校验不一致且会打印 URL 里的密码；若干报错信息不清楚。全部修复，9 个回归测试在旧代码上确认失败。
  - 第六轮（评测）10 个：被拒绝执行的 `write_file` 也算“调用过”（现在只数真正执行了的，被拒/未知/截断的单独列出）；给不支持 `effort` 参数的模型（Claude Haiku 4.5）发了 effort，请求会失败；`compare --json` 有退步时仍返回 0；评审结论解析会把 “PASS/FAIL: FAIL” 读成通过；通过 Claude Code 运行的评审还能用 CLI 自带的读文件工具（现在 `--tools ""`）；Codex 的桥接调用被数两次；面板只看最新 200 次运行；残缺的保存记录会让 `list` 崩溃；旧工作区的 `.gitignore` 不忽略 `eval-runs/`（现在会提示）；Ctrl-C 后临时记忆副本残留（现在中止、保存并以 130 退出）。文档示例里的 Claude Sonnet 4.5 已于 11 月 30 日退役，改为当前模型。
- **用量上限（如实记录）**：约 02:20–03:00 JST 账号触发 5 小时用量上限，期间第五轮审查子 agent 中断、安装包里的实跑评测失败（Claude Code 报“You've hit your 5-hour limit”），会话进程也重启了一次；03:00 上限重置后恢复，没有丢失已推送的工作。早上再次触发上限（08:10 JST 重置）：第二十轮审查因此中断，会话进程又重启了一次，同样没有丢失已推送的工作。
- **测试联网事故（已处理）**：新增 `openai` provider 后，一个旧测试原本把 `openai` 当作“非法 provider”的例子，结果真的用测试里的假 key（`sk-test`）向 api.openai.com 发了一次请求（返回 401，没有泄露任何真实凭据）。已改用不存在的名字，并新增 `vitest.setup.ts`：测试中任何发往非本机地址的 `fetch` 都会直接报错。

### 没做完的 / 未验证的

- **OpenAI 兼容 provider 没有连真实服务器验证**（已经过一轮独立审查并修复）：本环境没有 OpenAI key，安装本地模型服务器（llama.cpp）被环境的权限策略拒绝；只有针对本地仿真服务器的离线测试。已记入 ROADMAP 的 Blocked。
- **Codex CLI、Gemini CLI 仍未实测**（本环境没有安装、也没有登录）：Codex 的工具桥注册方式按官方配置文档实现、只有离线测试；Gemini 没有工具桥；Codex 的会话续接没有实现；评审在这两个 CLI 上无法关掉它们自带的只读工具。
- **真实 Anthropic API 仍未验证**（没有 `ANTHROPIC_API_KEY`），同第一晚；`--context` 预设的省 token 效果因此还不能用 `forge eval` 在真实 API 上实测（CLI agent 自己管理上下文，预设对它不起作用）。
- Claude Code 每次调用都有约 37k–65k token 的固定开销（主要是它自己的系统提示，按缓存读计价）：很小的任务用 API agent 会便宜得多；sonnet 经 Claude Code 的费用主要是 1 小时缓存写入。
- **预算的已知边界**（都写进了文档）：原地编辑过的账本会被长时间运行的进程再算一遍（请移走账本，不要原地改）；并行的多个进程各自最多超出一次调用；非 forge 的写入者直接接在“没有换行的完整最后一行”后面写时，实时读取和 `forge ledger` 的结果会不一致。
- **密钥文件拒读是常见文件名的名单，不是保证**：把密钥放在环境变量里；文档如实说明。
- **`run_command` 的剩余问题**（第十九轮审查，低优先级）：非 Linux 系统上，命令恰好在截止时刻自己退出而事件循环正忙时，仍可能被报告为“已杀掉”；命令留在后台、不停输出的进程会让 forge 一直读取它的输出（占一个 CPU 核，内存不涨）；双重 fork / `setsid` 的进程逃出进程树。
- **第 117–118 项没有经过独立审查**（第二十轮审查因用量上限中断）。
- **Windows 上没有进程树清理**：`run_command` 和 CLI 后端在超时/中止时用 `ps` 找子进程，Windows 上只能停掉直接启动的那个进程（只读代码确认，未在 Windows 上运行）。

### 建议下一步

1. 有 key 时用 `forge eval run <suite> --context off,balanced,aggressive` 在真实 API 上测上下文预设的实际节省，并跑 `npx tsx examples/live-smoke.ts`。
2. 用 Ollama 跑一次 `OPENAI_BASE_URL=http://localhost:11434/v1 forge run "list the files" --provider openai --model qwen3:8b`，核对 docs/PROVIDERS.md。
3. 有 OpenAI / Google 登录的人跑 `forge run "say hi" --provider codex` / `--provider gemini`，按 docs/BACKENDS.md 核对。
4. 选定许可证、发布 npm 包（包里现在已附带用户文档）。
5. Windows 上的进程树清理（`taskkill /T`），以及在 Windows 上跑一遍测试。
6. 对第 117–118 项的提交补做一轮独立审查（今晚的第二十轮因用量上限中断）。

## 第一晚 · 2026-12-03 03:00–08:40 JST

### 一句话总结

从空仓库做出了一个可运行的 agent 操作平台 **agent-forge**：TypeScript 库 + `forge` 命令行 + 本地可视化面板。
ROADMAP 共 56 项全部勾选：P0–P3 是原计划，P4（第 19–54 项）是按“对真实使用者的价值”自行追加的，Blocked 小节只剩“需要真实 API key 的在线验证”；
共 119 个小提交直接推送到 `main`，每次提交前都跑了类型检查和全部测试，GitHub Actions（Node 22 / 24：typecheck、test、build）在所有已完成的运行上全绿。

### 做了什么

| 支柱 | 内容 |
| --- | --- |
| **Skill 渐进加载与管理** | SKILL.md 解析与校验（按 agentskills.io 规则：name 格式、description ≤ 1024、compatibility ≤ 500、正文 < 500 行）；多来源注册表（bundled / 用户 / 工作区，带优先级）；三级渐进披露（L1 索引行 → `load_skill` 加载正文 → 按需读取资源文件）；BM25 自动预载“明显最匹配”的那一个 skill；`forge skills list/show/validate/new/add/remove/enable/disable`，可从目录或 git URL 安装。 |
| **省 token 的上下文工程** | 中日韩感知的 token 估算（按段统计）；压缩策略：截断大工具结果、重复结果去重（保留第一份，对缓存友好）、清理旧工具结果、在安全切点摘要；预设 off / light / balanced / aggressive / server（Anthropic 服务端 context editing）；提示缓存布局（稳定前缀 + 断点、可选 1h TTL）；`forge context <trace>` 给出上下文构成、缓存命中率和改进建议。历史改写始终保持 Claude API 合法：tool_use/tool_result 成对、无空文本块、改写后剥离 thinking 块；`validateConversation` + 随机脚本 fuzz 测试兜底。 |
| **多 agent 编排** | 委派（子 agent 独立上下文）、supervisor、handoff、pipeline、parallel、evaluator 循环；DAG Workflow + YAML 工作流 + 检查点续跑（`forge workflow run --resume`）；`.forge/agents/*.md` 定义 agent；`forge init --template team` 生成可直接运行的团队模板。 |
| **记忆** | 分作用域的 JSONL 记忆库，BM25 召回（中文二元组 + 英文轻量词干）；remember/recall 工具与插件；Mem0 风格的自动抽取（agent 定义写 `memory: auto`，成功运行后一次模型调用，费用计入账本）。 |
| **预算与成本账本** | 按模型的价格表（输入/输出/缓存读/5m 与 1h 缓存写）；`ledger.jsonl` 成本账本；BudgetGuard（run / trace / agent / 天 等作用域，预警与硬上限，子 agent 与压缩、记忆抽取的花费计入所属 agent）；`forge ledger`、`forge budget`、`forge run --budget-usd`。 |
| **可视化面板** | `forge dashboard`：总览、运行列表、trace 时间线、skills、记忆、预算、agents/工作流页面；SSE 实时刷新；零构建原生 JS，明暗主题与手机布局。控制面（`--allow-runs`）可从面板直接发起 run 和工作流：每次启动的随机 token + 同源检查 + Host 白名单（防 DNS rebinding），只读模式下隐藏表单。 |
| **安全** | 文件工具限制在工作区内（防符号链接逃逸）；`run_command` 无 shell、超时、输出上限、剔除凭据环境变量；有副作用的工具默认拒绝（交互确认或 `--yes`，并行调用逐个询问）；MCP 服务器只在用到时启动、只拿到白名单环境变量（密钥需在配置里显式传入），且仓库里的 `.mcp.json` 必须先被信任（CLI 询问或 `forge mcp trust`，信任记录在仓库外、按内容哈希，改动后重新询问）；面板只监听 127.0.0.1，Host 白名单 + 控制面 token + 同源检查。 |
| **可靠性与体验（收尾阶段追加）** | `repo_map` 工具（Aider 风格代码地图）：在 token 预算内列出源文件及其顶层函数/类/类型（TS/JS、Python、Go、Rust、Java/Kotlin/C#、Ruby，正则提取、不依赖解析器），可按 query 用 BM25 排序（标识符会拆词，`BudgetGuard` 能匹配 “budget”）；本仓库整张地图约 4.4k token，查询 “budget enforcement” 会把 `src/budget/*` 排在最前；默认 assistant 与团队模板的 researcher 已启用。JSONL 日志在崩溃留下半行后，下一条记录不再被“粘”到坏行上一起丢失（账本、trace、记忆都受益）；工作流 trace 以用户输入的任务为标题（新增 `workflow.start` 事件）；`forge doctor` 和面板的 Agents 页都会报告 MCP 配置是否已信任（面板发起的运行不会弹出询问，未信任时会明确提示哪些 agent 将缺少 MCP 工具）；README 增加“安全默认值”一节；按 README 快速上手步骤从构建产物完整走了一遍（离线 provider）。 |
| **其他** | Anthropic provider（流式、拒答回退 beta、服务端 context editing beta、1h 缓存、重试）；离线 ScriptedProvider/EchoProvider + 提示缓存模拟器；stdio MCP 客户端与插件；OpenTelemetry（OTLP/JSON）导出；`forge prune` 清理旧 trace；`forge doctor`。 |

### 验证结果

- **测试**：`npm run check` → 53 个测试文件、468 个测试全部通过，`tsc --noEmit` 无错误。
- **覆盖率**（`npm run coverage`）：语句 92.5%、分支 84.1%、函数 93.4%、行 95.5%。
- **CI**：GitHub Actions 每个已完成的提交都是 success。
- **面板端到端**：`scripts/e2e-dashboard.mts` 用 Chromium 打开每个页面：无 console 错误、无 HTTP 错误、无横向溢出、实时刷新正常；控制面 UI 在桌面/手机、明/暗主题下针对 echo、只读、慢速、未配置四种服务器逐项检查（发起 run、发起工作流、400/403/429 错误提示、运行中 trace 实时增长）。
- **真实世界兼容性**：
  - 公开仓库 anthropics/skills 的 20 个 skill 全部能解析、安装、加载（其中一个官方 skill 的 description 超过 1024 字符，会给出警告但不阻止安装）。
  - 官方 MCP 服务器 `@modelcontextprotocol/server-filesystem` 2.4.1（14 个工具、读取/列目录/拒绝访问错误、关闭）、`server-everything` 2.4.0（文本、图片、结构化内容、资源链接、长任务）和 `server-memory` 1.0.0（经过信任确认后，agent 运行中创建并检索知识图谱实体）均通过。这一测试发现了一个真实漏洞：MCP 子进程继承了全部环境变量（`get-env` 能打印出 `ANTHROPIC_API_KEY`），已修复并复测为不泄露。
  - `npm pack` → 全局安装到临时前缀 → `forge init --template team`、doctor、run、workflow、mcp、dashboard 都能从安装包运行（收尾时用最终代码又完整走了一遍）。
- **四轮独立代码审查**（只读子 agent，每条问题都写了复现脚本；修复后都确认回归测试在旧代码上会失败）：
  - 第一轮 10 个问题，全部修复并加了回归测试（符号链接逃逸、thinking 块重放、拒答回退映射、关闭时压缩记忆会丢数据、hook 抛错、Host 头、预算作用域、CLI 数字校验、面板记忆缓存等）。
  - 第二轮 12 个问题 + 2 个小问题，全部修复，每个修复都有回归测试，并确认测试在修复前会失败：有副作用工具默认拒绝；MCP 只在用到它的 agent 运行时启动且不继承凭据；`forge mcp` 不再打印展开后的密钥；并行审批提示逐个询问、终端里提前敲的行不会被当成回答；CLI 出错时一定释放 MCP 和 stdin；面板控制面的并发上限竞态、关闭竞态、`Forge.open` 失败被永久缓存；agent 定义里标量 `mcp:`/`skills:` 被当成“全部”；工作流节点 id 为 `constructor` 时被误判；安装 skill 时符号链接被改写；拒答回退轮次的 1h 缓存计价；超长 `--timeout` 溢出；检查点保存失败却提示“已保存”。
  - 第三轮专门审查当晚后半段的安全加固，发现 7 个问题（都在新写的 MCP 信任与 CLI 代码里），全部修复并加回归测试：信任检查改为针对“实际解析的那份字节”（之前存在先检查磁盘文件、再启动早先解析内容的时间差）；信任按加载路径记录，符号链接形式的配置不再加载（之前可借用别处已信任配置的信任）；信任确认会完整列出命令、全部参数、工作目录和 env，并标出 `NODE_OPTIONS` 之类会注入代码的变量和被传入的凭据（之前只显示截断的命令行）；信任询问与工具审批共用同一个提问队列并丢弃提前敲入的行；`forge mcp` 在配置损坏时卡住的问题；MCP 子进程改为白名单环境变量、凭据过滤扩展到 `*_PASS`/`*_PAT`/`*_JWT`/`*_DSN` 和带密码的 URL；skill 安装时符号链接的“链接文本本身”也必须留在 skill 内。
  - 第四轮（08:00 前后）复查第三轮的修复和新功能，又发现 6 个问题，全部修复：服务器名里的终端转义序列可以“擦掉”真实的 `sh -c "curl|sh"` 条目、画出一份无害的假清单（现在每个字段都按转义后的字面量输出，含 C1 与双向控制字符，且这类服务器名在解析时直接拒绝）；信任清单在另一个审批问题还在等待时就打印出来，导致 “y” 回答了别的问题（现在清单只在轮到它时打印）；信任询问在各调用处都会丢弃提前敲入的行；skill 符号链接按“安装后的位置”解析链接文本；带凭据的 URL 改为按浏览器规则解析（`me@corp:密码@proxy` 之前漏掉）；凭据通过 command/args 传入时也会被标注。

### 实测的 token 节省

离线基准（`npm run bench`，结果在 `docs/BENCHMARKS.md`）。真实 runtime 代码 + 固定回复的脚本模型，token 为估算值（与 Claude 分词器相差约 ±15–20%），缓存为模拟，费用按标价计算；适合做**相对**比较。

| 技术 | 场景 | token 变化 | 费用变化 |
| --- | --- | --- | --- |
| Skill 渐进披露 + 自动预载 | 100 个 skill 的目录，任务只需 1 个 | −92% | −91% |
| Skill 渐进披露（真实目录） | anthropics/skills 的 20 个 skill：索引 2.5k vs 全部内联 75k token（每次调用） | −97% | — |
| 上下文预设 balanced / aggressive | 连续读 48 个文件的长会话 | −29% / −72% | −30% / −54% |
| 子 agent 隔离 | 把大量阅读委派给子 agent | −31% | −9% |
| 记忆召回代替重放历史 | 14 个问题，英文与中文各一组，召回准确率 100% | −99% | −99% |
| 提示缓存断点 | 同一长会话，开/关缓存 | ±0% | −90% |

另外实测了本仓库上代码导航工具的输出大小（这是工具输出的事实，不是对 agent 行为的建模；`npx tsx scripts/navigation-sizes.mts`）：`list_files` 在约 1.3k token 时就碰到 200 条上限，覆盖不了整个目录树；`repo_map` 用约 4.4k token 列出全部 216 个文件及其符号；带 query “budget enforcement” 的 `repo_map` 约 570 token，排在最前的就是预算模块（读其中一个文件约 1.9k token）。

### 没做完的 / 未验证的

- **所有需要真实 API key 的功能都未在线验证**：夜间环境没有 `ANTHROPIC_API_KEY`。包括请求映射、流式、工具循环、缓存字段、`count_tokens`、**默认开启的服务端拒答回退**（beta `server-side-fallback-2026-07-01`）、服务端 context editing、1h 缓存 TTL、thinking 块剥离在真实 API 上的表现。`examples/live-smoke.ts` 已就绪（无 key 时打印 SKIPPED）。已记录在 ROADMAP 的 Blocked 小节。
- token 数字是启发式估算，未用 `count_tokens` 校准。
- 环境变量过滤不是沙箱：子进程以当前用户身份运行，在 Linux 上仍可通过 `/proc` 读取 forge 进程启动时的环境。运行不可信的 agent、命令或 MCP 服务器请用容器（文档已如实说明）。
- 没有选择开源许可证（需要仓库主人决定），所以还没有 LICENSE 文件，也没有发布到 npm。
- `npm audit --omit=dev`：2 个中危，来自 `@anthropic-ai/sdk` 的间接依赖 `standardwebhooks` → `@stablelib/ed25519`（签名可塑性），本项目不使用 webhook 验证，暂未处理。
- 过程中的意外：
  - 早期一次 `git add -A` 误把 `.claude/worktrees` 的 gitlink 提交了，随后已移除并加入 `.gitignore`，之后一律显式指定路径提交。
  - JST 约 04:35–07:00 账号触发了 5 小时用量上限，工作暂停；当时并行修复审查问题的两个子 agent 没有留下任何改动，相关修复由主流程接着做。

### 建议下一步

1. 用真实 key 跑 `npx tsx examples/live-smoke.ts`，重点确认拒答回退（默认开启）和 `--context server` 的服务端 context editing；不符合预期时可用 `refusalFallback: false` 关闭。
2. 选定许可证并发布 npm 包（`npm pack` 安装流程已验证）。
3. 有 key 之后用 `count_tokens` 校准估算器，并在 `docs/BENCHMARKS.md` 里补一组真实 API 的对照数据。
4. `repo_map` 是否真的减少读文件次数，需要用真实模型评估（离线基准里模型行为是脚本假设的，所以只报告了工具输出大小，没有为它编造“节省百分比”）。
5. 更远：基于 embedding 的记忆召回（BM25 无法覆盖没有共同词的改写）、OpenAI 兼容 provider、SQLite 账本后端。

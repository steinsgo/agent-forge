<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
  <img src="docs/assets/logo-light.svg" width="116" alt="agent-forge のロゴ：金床から飛ぶ火花が小さなグラフのようにつながっている">
</picture>

# agent-forge

**AI エージェントをもっと安く。トークンとお金の行き先が、すべて見える。**

スキル、メモリ、マルチエージェントのワークフロー、予算、トレース、評価をひとつの小さな TypeScript パッケージに。<br>
ライブラリ、`forge` CLI、ローカルダッシュボード付き。ランタイム依存は 2 つだけ。

[![CI](https://github.com/steinsgo/agent-forge/actions/workflows/ci.yml/badge.svg)](https://github.com/steinsgo/agent-forge/actions/workflows/ci.yml)
[![GitHub Marketplace: agent-forge eval](https://img.shields.io/badge/Marketplace-agent--forge%20eval-2088FF?logo=githubactions&logoColor=white)](https://github.com/marketplace/actions/agent-forge-eval)
![Node 22.6+](https://img.shields.io/badge/node-22.6%2B-339933?logo=nodedotjs&logoColor=white)
![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white)
![Runtime deps: 2](https://img.shields.io/badge/runtime%20deps-2-0a7ea4)
![MCP server and client](https://img.shields.io/badge/MCP-server%20%2B%20client-6a4ce2)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[English](README.md) · [简体中文](README.zh-CN.md) · **日本語**

[クイックスタート](#クイックスタート) · [特長](#特長) · [連携](#いつものツールと連携) · [ドキュメント](#ドキュメント) · [ベンチマーク](docs/BENCHMARKS.md) · [ロードマップ](docs/ROADMAP.md)

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-trace-dark.webp">
  <img src="docs/assets/dashboard-trace-light.webp" alt="forge のダッシュボード：マルチエージェント実行のコスト、トークン、キャッシュヒット率と、リードエージェントが 2 つのエージェントに仕事を振るタイムライン">
</picture>

<p align="center"><sub><code>forge dashboard</code> で見たひとつの実行：リードエージェントが 2 つのエージェントに仕事を振り、モデル呼び出しとツール呼び出しが 1 本のタイムラインに並びます。<br>オフラインプロバイダーのデモデータなので、コストはシミュレーション値（“sim” と表示）です。</sub></p>

## 特長

- 🪶 **コンテキストを節約。** スキルは必要なときだけ読み込み（索引は 1 行ずつ）、大きなツール出力は切り詰めるか安全な区切りで要約し、プロンプトはキャッシュが効く順に並べます。オフラインのベンチマークでは、100 スキルのカタログで **−90%**、ファイルを読み続ける長いセッションで **−72%** のトークン削減。
- 🔭 **すべての呼び出しが見える。** モデル呼び出しとツール呼び出しは、すべてトレースとコスト台帳に記録されます。`forge trace`、`forge ledger`、ダッシュボードでトークンとお金の行き先がわかり、`forge export` で OpenTelemetry のスパンを Jaeger、Tempo、Langfuse に送れます。
- 💸 **本当に止まる予算。** 実行・トレース・エージェント・ワークスペースごとに、日単位や月単位で上限を設定。まず警告し、次に強制停止します。エージェントとワークスペースの上限は、複数の `forge` プロセスをまたいで効きます。
- 🤝 **複数のエージェント、ひとつのトレース。** スーパーバイザーと `delegate`、ハンドオフ、パイプライン、並列ファンアウト、評価ループ、失敗しても再開できる YAML ワークフロー（DAG）。最終成果物（コピーできる本文と、モデルを呼ばずに描くカバー画像・番号付きテキストカード。ブランドカラーも指定可）はトレースの先頭に表示。一つのステップだけをメモ付きや別モデルでやり直し、二つの実行を並べて比較できます。タスクファイルの各行を一つのコマンドで順に実行し、それぞれの本文と画像（PNG も）をフォルダに保存できます（`--tasks week.txt --save posts --png`）。
- 🔀 **どのモデルでも、どのエージェント CLI でも。** API キーで Claude、OpenAI 互換 API（OpenAI、Ollama、vLLM、LM Studio、OpenRouter）、あるいは Claude Code・Codex CLI・Gemini CLI をそれぞれのログインのまま利用できます。ひとつのワークフローで混在も可能。
- 🧠 **履歴を流し直さず、思い出すメモリ。** スコープ付きのメモリと BM25 検索（日中韓のテキストに対応）。ベンチマークでは履歴の再送に比べてトークン **−99%**。
- ✅ **PR を止められる評価。** YAML でケース、チェック、LLM ジャッジを記述。モデル・スキル・コンテキスト設定の違いをケースごとに比較でき、GitHub Action はケースの失敗やコストの上限超えで PR を落とします。
- 🔌 **ほかのツールとつながる。** MCP は双方向、Claude Code のプラグインとマーケットプレイスに対応、`.claude/agents` の取り込みと書き出し、`AGENTS.md` の読み込み。

## クイックスタート

```bash
git clone https://github.com/steinsgo/agent-forge && cd agent-forge
npm install && npm run build && npm link     # forge を PATH に追加

cd path/to/your/project
forge init --template team                   # エージェント、ワークフロー、評価、予算
forge run "Summarize this repo" --provider echo   # オフラインで試走（キー不要）
forge dashboard                              # http://127.0.0.1:4317
```

> [!TIP]
> 実際に回答させるには、モデルを選びます。`ANTHROPIC_API_KEY` を設定する（既定のプロバイダー）か、`--provider claude-code`・`codex`・`gemini` でインストール済みのエージェント CLI をそのログインのまま使うか、`--provider openai --model qwen3:8b` でローカルの Ollama などの OpenAI 互換 API を使います。設定の状況は `forge doctor` で確認できます。

```bash
forge chat                                    # 複数ターンの対話
forge workflow run report "How is auth done?" # 調査 → 批評 → 執筆
forge eval run team-smoke                     # ケースごとの合格率・コスト・トークン
forge runs && forge trace latest              # 何が起きて、いくらかかったか
```

<details>
<summary><b>すべてのコマンド</b></summary>

| コマンド | 内容 |
|----------|------|
| `forge init [--template team\|cross-vendor]` | `.forge/` を作成（エージェント、予算、ランタイムデータ用の gitignore） |
| `forge run "<タスク>"` | エージェントを実行（`--agent`、`--model`、`--context off\|light\|balanced\|aggressive\|server`、`--budget-usd`、`--timeout`、`--cache-ttl 1h`、`--allow-write`、`--allow-exec`、`--yes`、`--json`。`--provider anthropic\|openai\|echo\|claude-code\|codex\|gemini`、エージェント CLI には `--access read-only\|workspace-write\|full`） |
| `forge chat` | ひとつのトレースで対話を続けるセッション（`/new`、`/cost`、`/exit`） |
| `forge workflow list\|show\|run` | 宣言的な YAML ワークフロー（失敗後は `--resume` で再開、`--rerun <step>` で完了した実行の一ステップだけやり直し、残りは再利用。`--edit review=@post.md` で本文を手直しして後続だけやり直し、`--given draft=@mine.md` で自分の原稿から開始、`--tasks week.txt` で一行ごとに一回ずつ実行） |
| `forge eval list\|run\|history\|show\|compare\|add` | `.forge/evals/*.yaml` の評価スイート：ケースごとの合格率・コスト・トークンと、実行間の比較。`--model a,b --context x,y --skills on,off` で並べて比較（`--repeat`、`--max-cost`、`--label`。CI 向けに `--junit`、`--baseline` と `--max-cost-increase` / `--max-token-increase` のゲート）。`add --from-trace latest` で実際の実行をケースに変換 |
| `forge new agent\|workflow\|eval\|skill\|plugin <名前>` | コメント付きで、そのまま読み込める雛形。`plugin` は共有できる Claude Code 形式のプラグインフォルダーを作成 |
| `forge agents [import <ディレクトリ>\|export]` | `.forge/agents/*.md` のエージェント定義。`import .claude/agents` で Claude Code のサブエージェントを変換し、`export` でサブエージェントとして書き戻す |
| `forge plugin search\|add\|list\|update\|remove\|marketplace` | Claude Code のプラグインとマーケットプレイスを forge のスキル・エージェント・ワークフロー・MCP サーバーに変換：`forge plugin search postgres`、`forge plugin add neon@claude-plugins-official` |
| `forge plugin pack <ディレクトリ> --name n` | ワークスペースのスキル・エージェント・ワークフロー・評価を Claude Code 形式のプラグインフォルダーにまとめる |
| `forge runs` / `forge trace <id\|latest>` | 実行の一覧と、そのイベントのタイムライン。`--outputs` でワークフロー実行の最終成果物を表示、`--save <dir>` でフォルダに保存（`--png`：手元の Chrome で各 SVG の PNG も作る）、`--compare <id\|rerun>` で二つの実行を並べて比較 |
| `forge render cover\|cards` | ワークフローもモデルも使わず、引数・テキストファイル・JSON からカバーや番号付きテキストカードを SVG で描く（`--png` で PNG も。費用をかける前に見た目を試せる） |
| `forge skills list\|usage\|show\|validate\|new\|enable\|disable` | スキルの管理。トークンコストと、エージェントが実際に読み込んだスキルを確認 |
| `forge memory list\|search\|add\|forget\|compact` | エージェントのメモリを確認・編集 |
| `forge ledger [--by agent\|model\|day\|trace\|run\|hour] [--since 7d]` | コスト、トークン、キャッシュヒット率、キャッシュによる節約額（`--since`/`--until` には日付か、`30m`・`24h`・`7d`・`2w` のような経過時間） |
| `forge budget [show\|set\|rm]` | 予算ポリシーと現在の使用量 |
| `forge dashboard` | ローカルの Web ダッシュボード（127.0.0.1 で待ち受け） |
| `forge context [trace]` | プロンプトのトークンの内訳と、節約の提案 |
| `forge bench [--quick]` | オフラインのトークン節約ベンチマーク |
| `forge export <trace> [--endpoint url]` | Jaeger、Tempo、Langfuse などに向けた OpenTelemetry（OTLP/JSON）スパン |
| `forge mcp [list\|trust] [--connect]` | `.forge/mcp.json` / `.mcp.json` の MCP サーバー：設定の信任、ツールの一覧 |
| `forge mcp catalog` / `search` / `add` / `remove` | よく使われるサーバーを ID で追加（`forge mcp add filesystem`）、公式 MCP Registry から検索・追加（`forge mcp search postgres`、`forge mcp add <namespace/name>`）、または独自のもの（`-- <コマンド>` か `--url`）。キーは `${VAR}` 参照としてのみ記述 |
| `forge mcp serve` | forge を MCP サーバー（stdio）として提供：エージェントとワークフローの実行、共有メモリ、スキル、コストレポート |
| `forge prune --older-than 30d` | 古いトレースを削除（コスト台帳は残る） |
| `forge doctor` / `forge models` | ヘルスチェック / モデルの価格表（`.forge/pricing.json` を含む） |
| `forge completion bash\|zsh\|fish` | シェル補完。いまいるワークスペースのエージェント・ワークフロー・評価スイート・スキル・モデル名も補完 |

</details>

## 中をのぞく

<img src="docs/assets/terminal.svg" width="100%" alt="ターミナルで forge skills list、forge eval history faq、forge ledger --by agent を実行：スキルごとのトークンコスト、スキル追加で評価が 2/4 から 4/4 に、エージェントごとのコストとキャッシュヒット">

<p align="center"><sub>同じデモワークスペースを CLI で見たところ：各スキルが毎回のプロンプトで使うトークン、スキル追加前後の評価、エージェントごとのコストとキャッシュヒット。実際の出力で、コストはシミュレーション値です。</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-context-dark.webp">
  <img src="docs/assets/dashboard-context-light.webp" alt="コンテキスト構成のグラフ：3 つのエージェントのモデル呼び出しごとの推定プロンプトトークンを、システムプロンプト・ツール・履歴に分けて積み上げたもの">
</picture>

<p align="center"><sub>各プロンプトに何が入っていたかを、エージェントとターンごとに表示。<code>forge context</code> の元になる数字で、削れる部分も提案します。</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-eval-dark.webp">
  <img src="docs/assets/dashboard-eval-light.webp" alt="評価の実行を前回と比較：合格率が 50% から 100% に、コストは 2.6% 増、改善 2 ケース・悪化 0 ケース">
</picture>

<p align="center"><sub>スキルを追加する前後の同じ評価スイート：合格率 50% → 100%、コストは 2.6% 増。ケースごとに比較できます。</sub></p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/dashboard-compare-dark.webp">
  <img src="docs/assets/dashboard-compare-light.webp" alt="promote ワークフローの 2 回の実行を並べて比較：review ステップが claude-opus-5-5 から claude-sonnet-5-5 に変わり、投稿の削除された文字は取り消し線、追加された文字はハイライト、カバーは同じ画像を再利用">
</picture>

<p align="center"><sub>投稿の review ステップだけを別のモデルとメモ付きで再実行し、前回と並べて比較：変わった文字がひと目で分かり、カバーは描き直さず再利用。デモデータのため費用はシミュレーション。</sub></p>

## エージェントはファイル

```markdown
---
name: researcher
description: Finds facts in the codebase
model: claude-sonnet-5-5           # または codex、gemini、claude-code、openai:<モデル>
tools: [read_file, list_files, search_text, repo_map]
skills: [token-efficient-exploration]
memory: true
projectInstructions: true          # プロジェクトの AGENTS.md または CLAUDE.md
delegates: [summarizer]
maxTurns: 15
---
あなたは几帳面なリサーチャーです。主張には必ずファイルパスを添えてください。
```

`.forge/agents/researcher.md` に置くか、`forge new agent researcher` で雛形を作ります。
ワークフローは `.forge/workflows/` の YAML（[docs/WORKFLOWS.md](docs/WORKFLOWS.md)）、
評価スイートは `.forge/evals/` の YAML（[docs/EVALS.md](docs/EVALS.md)）、
スキルは `SKILL.md` を含む Agent Skills のフォルダー（[docs/SKILLS.md](docs/SKILLS.md)）です。

## 約束ではなく、実測

| 手法 | シナリオ | トークン | コスト |
|------|----------|--------:|------:|
| スキルの段階的読み込み | 100 スキルのカタログで、タスクに必要なのは 1 つ | −90% | −91% |
| 同上（実在のカタログ） | anthropics/skills の公開スキル 20 個：呼び出しごとに索引 2.5k 対 全文 75k トークン | −97% | — |
| コンテキストポリシー `aggressive` | ファイルを読む 49 回の呼び出しのセッション | −72% | −54% |
| メモリ検索 対 履歴の再送 | 以前の 40 個の事実についての 14 の質問（答えは 14/14 でプロンプトに届いた） | −99% | −99% |
| プロンプトキャッシュの配置 | 同じ 49 回のセッション | ±0% | −90% |
| サブエージェントへの委任 | 20 の文書を読んでから 5 ステップの執筆 | −31% | −9% |

オフラインで決定的：トークンは推定値、キャッシュはシミュレーション、価格は Claude Opus 5.5 で換算。
`forge bench` で再現でき、全シナリオは [docs/BENCHMARKS.md](docs/BENCHMARKS.md) にあります。

<details>
<summary><b>Claude Code を通した実測</b>（実際の CLI とモデル、少数のサンプル）</summary>

Claude Code 2.1.335 と haiku、API キーなし。詳細は
[docs/BACKENDS.md](docs/BACKENDS.md#measured-claude-codes-own-tools-vs-forges)
と [docs/EVALS.md](docs/EVALS.md)。

| 設定 | シナリオ | トークン | コスト |
|------|----------|--------:|------:|
| `nativeTools: false`（Claude Code 自身のツールの代わりに forge のツール） | このリポジトリのソースについての 3 つの質問、2 回、すべて正解 | −74% | −49% |
| 同上、チームテンプレート | `report` ワークフロー（調査 → 批評 → 執筆） | — | −56% |
| Claude Code のツールなしの評価ジャッジ | ジャッジ付きの 1 ケース | 38k → 4k | −73% |

このリポジトリでのコードナビゲーション（ツール出力の実測、`npx tsx scripts/navigation-sizes.mts`）：
`list_files` は約 1.3k トークンで 200 件の上限に達してもツリー全体を覆えませんが、
`repo_map` は 216 ファイルすべてをシンボル付きで約 4.4k トークンにまとめ、
`query: "budget enforcement"` を付けると約 570 トークンで予算関連のモジュールを先頭に返します。

</details>

## いつものツールと連携

| 連携先 | できること |
|--------|------------|
| **Claude Code** | `claude mcp add forge -- forge mcp serve` で forge のエージェント・ワークフロー・メモリ・スキルが使えます（接続を確認済み）。`/plugin install forge-skills@agent-forge` で forge のスキルを追加。`forge agents import .claude/agents` と `forge agents export` でサブエージェントを双方向に移せます。`--provider claude-code` で forge のエージェントを Claude Code の中で実行（実際に検証済み）。 |
| **Codex CLI**、**Gemini CLI** | `--provider codex` / `gemini` で、forge のエージェントをそれぞれのログインのまま実行。どちらも `forge mcp serve` に接続できます。 |
| **MCP サーバー** | `forge mcp add filesystem`（`forge mcp catalog` に 13 のよく使われるサーバー）、公式 MCP Registry のエントリ（`forge mcp search`）、または任意の stdio / Streamable HTTP サーバー。設定は信任してから起動します。 |
| **Claude Code プラグイン** | `forge plugin add neon@claude-plugins-official` でプラグインのスキル・エージェント・MCP サーバーを forge のファイルに変換。インストール時にプラグインのものは何も実行しません。 |
| **OpenAI 互換 API** | `--provider openai`：OpenAI、Ollama、vLLM、LM Studio、OpenRouter。 |
| **GitHub Actions** | 評価スイートを CI のチェックに。コストとトークンのゲート、JUnit レポート付き。 |

<details>
<summary><b>よく使うコマンドのまとめ</b></summary>

```bash
# このワークスペースのエージェント・ワークフロー・メモリ・スキルを Claude Code から使う
claude mcp add forge -- forge mcp serve --root /path/to/project

# Claude Code のプラグイン：公式マーケットプレイスは組み込み済み
forge plugin search postgres
forge plugin add neon@claude-plugins-official
forge plugin add https://github.com/acme/plugin.git    # フォルダーや任意の git リポジトリも可

# Claude Code のサブエージェントと双方向に
forge agents import .claude/agents                     # Claude Code → forge
forge agents export                                    # forge → .claude/agents
forge plugin pack ../team-pack --name team-pack        # ワークスペースを共有用プラグインに

# MCP サーバー（キーは ${VAR} 参照のみ）
forge mcp catalog
forge mcp add filesystem

# コメント付きで、そのまま読み込める雛形
forge new agent reviewer
forge new plugin my-pack
```

```yaml
# 評価スイートを GitHub Actions のチェックに（JUnit レポート、コストとトークンのゲート）
- uses: steinsgo/agent-forge@v0.1.0
  with:
    suite: team-smoke
```

</details>

それぞれの設定方法と、どう検証したか：[docs/ECOSYSTEM.md](docs/ECOSYSTEM.md)、
[docs/BACKENDS.md](docs/BACKENDS.md)、[docs/PROVIDERS.md](docs/PROVIDERS.md)。

## GitHub Action

プルリクエストごとに評価スイートをチェックとして実行します。ケースが失敗するか、コストが上限を超えるとこのステップが失敗し、JUnit レポートと集計表を出力します。

```yaml
- uses: actions/checkout@v4
- uses: steinsgo/agent-forge@v0.1.0
  with:
    suite: team-smoke                          # .forge/evals/team-smoke.yaml
    baseline: evals-baseline/team-smoke.json   # コミットしておいた実行記録
    max-cost-increase: 20                      # ベースラインより 20% 以上高くなったら失敗
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

GitHub Marketplace で公開中：[agent-forge eval](https://github.com/marketplace/actions/agent-forge-eval)。すべての入力（`provider`、`model`、`max-cost`、`junit`、`args` など）とベースラインの保存方法：
[docs/ECOSYSTEM.md](docs/ECOSYSTEM.md#evals-in-ci-github-action)。

## ライブラリとして使う

```ts
import { Forge } from "agent-forge";

const forge = await Forge.open();   // エージェント、スキル、メモリ、予算、トレース
const result = await forge.run("assistant", "List the TODOs in src/ and group them by module");
console.log(result.output, result.totalCostUsd);
await forge.close();
```

コードからワークスペースを MCP で提供する方法、コードからのプラグイン導入、より低レベルの部品
（`AgentRuntime`、`ContextManager`、`BudgetGuard`、`Workflow` など）は
[docs/ECOSYSTEM.md](docs/ECOSYSTEM.md#from-code) と [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) にあります。

## 安全な初期設定

- ファイルツールはワークスペースの外に出られず、よく知られた秘密ファイルは読みません。`write_file` と `run_command` はあなたが承認したときだけ動きます（確認プロンプトか `--yes`）。
- リポジトリの MCP 設定は、そのファイルの内容そのものを信任してから起動します。サーバーには、設定で明示しない限り認証情報らしき環境変数は渡りません。
- ベンダー CLI で動くエージェントは、`--access` を渡さない限り読み取り専用です。エージェント定義は権限を下げることはできても、上げることはできません。
- キーは環境変数からのみ読み、トレース・台帳・ログには書きません。ただしこれはサンドボックスではありません。信頼できないコードはコンテナで動かしてください。

安全モデルの全体：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#safety-model)。

## ドキュメント

ドキュメントは現在、英語のみです。

| ドキュメント | 内容 |
|--------------|------|
| [Architecture](docs/ARCHITECTURE.md) | モジュール、データの流れ、安全モデル |
| [Skills](docs/SKILLS.md) | 段階的な読み込み、スキルの書き方と導入 |
| [Workflows](docs/WORKFLOWS.md) | YAML ワークフロー、チェックポイント、再開、ステップの再実行、手直しと自分の原稿からの実行、最終成果物、カバー画像とカード |
| [Evals](docs/EVALS.md) | スイート、チェック、LLM ジャッジ、比較、CI |
| [Providers](docs/PROVIDERS.md) | Anthropic、OpenAI 互換、オフラインのプロバイダーと価格 |
| [Backends](docs/BACKENDS.md) | Claude Code、Codex CLI、Gemini CLI をバックエンドとして使う方法、アクセスモード |
| [Ecosystem](docs/ECOSYSTEM.md) | MCP の双方向連携、Claude Code プラグイン、GitHub Action |
| [Benchmarks](docs/BENCHMARKS.md) | オフラインのトークン節約シナリオ |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | 各メッセージの意味と対処法 |
| [Research](docs/RESEARCH.md) | 各エージェント基盤の長所と、このプロジェクトでの対応 |
| [Roadmap](docs/ROADMAP.md) | 今後の予定 |

## ステータス

> [!NOTE]
> **v0.1、プレビュー版です。** 上に挙げた機能はすべて実装済みで、オフラインのテストがあり、可能なものは実物で確認しています：anthropics/skills の公開スキル 20 個、公式の MCP サーバーと公開されたリモート MCP サーバー、Chromium でのダッシュボード全ページ、`npm pack` からのインストール、そして Claude Code を通した実際の実行（合計約 $0.58）。
>
> **実際の Claude API ではまだ検証していません**。ビルド環境にキーがなかったためで、キーがあれば `npx tsx examples/live-smoke.ts` で確認できます。Codex CLI と Gemini CLI はログイン状態でまだ動かしておらず、OpenAI 互換プロバイダーはローカルの代替サーバーでのみテストしています。ローカルで計算したトークン数は推定値です。ビルドの記録：[docs/NIGHTLY_REPORT.md](docs/NIGHTLY_REPORT.md)。

## 開発

```bash
npm run check      # 型チェック + 全テスト（オフライン）
npm run build      # dist/ とダッシュボードのアセット
npm run bench      # docs/BENCHMARKS.md を再生成
```

README の画像は `scripts/readme-images.mts` と `scripts/readme-terminal.mts` で作成しています（オフラインのデモワークスペースを表示した実際のダッシュボードと CLI）。
ライセンス：[MIT](LICENSE)。

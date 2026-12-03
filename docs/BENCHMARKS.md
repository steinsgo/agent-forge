# Token-savings benchmarks

Generated 2026-12-03 by `npm run bench` (scale: full). Model priced: `claude-opus-5-5`.

**How to read this.** Every scenario runs the real agent-forge runtime, skills,
context manager, memory and delegation code against an offline
`ScriptedProvider` with fixed replies, so variants differ only in the technique
being measured. Token counts are agent-forge's heuristic estimates (±15–20% vs
the Claude tokenizer); prompt caching is simulated; costs are list prices. Use
the numbers for *relative* comparisons. Reproduce with `npm run bench` or
`forge bench`.

## Skills: eager inlining vs progressive disclosure

One 4–5 call task that needs 1 skill, with catalogs of different sizes. Eager puts every SKILL.md body in the system prompt; progressive puts one index line per skill and loads the needed body with load_skill.

| Setup | Variant | Model calls | Prompt tokens (Σ) | Δ tokens | Peak prompt | Cost | Δ cost | system tokens (call 1) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 6 skills | **eager** (baseline) | 4 | 13k | – | 3.6k | $0.021 | – | 2.6k |
| 6 skills | progressive | 5 | 9.4k | −28% | 2.4k | $0.015 | −30% | 542 |
| 6 skills | progressive + auto-preload | 4 | 8.0k | −39% | 2.3k | $0.014 | −34% | 887 |
| 30 skills | **eager** (baseline) | 4 | 83k | – | 21k | $0.119 | – | 20k |
| 30 skills | progressive | 5 | 14k | −83% | 3.4k | $0.021 | −83% | 1.5k |
| 30 skills | progressive + auto-preload | 4 | 12k | −86% | 3.3k | $0.020 | −83% | 1.9k |
| 100 skills | **eager** (baseline) | 4 | 287k | – | 72k | $0.405 | – | 71k |
| 100 skills | progressive | 5 | 29k | −90% | 6.3k | $0.038 | −91% | 4.5k |
| 100 skills | progressive + auto-preload | 4 | 24k | −92% | 6.3k | $0.036 | −91% | 4.8k |

- Progressive costs one extra model call (the load_skill round trip) but the system prompt stays small as the catalog grows.
- Auto-preload puts the single clearly-best-matching skill (BM25 score ≥ 1.5 and ≥ 1.5× the runner-up) into the prompt up front, removing that round trip.
- Eager prompt size grows linearly with catalog size even though the task needs one skill.

## Long tool session: context policies

An agent reads 48 files one per turn (~2.5k tokens each, two ~12k-token files, every 5th read repeats an earlier file), then answers. Same scripted behaviour under each context preset; prompt caching on.

| Variant | Model calls | Prompt tokens (Σ) | Δ tokens | Peak prompt | Cost | Δ cost | compaction events | history rewrites | tokens removed | cache writes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **off** (baseline) | 49 | 3.50M | – | 146k | $1.43 | – | 0 | 0 | 0 | 146k |
| light | 49 | 2.81M | −20% | 111k | $1.12 | −22% | 12 | 0 | 35k | 111k |
| balanced | 49 | 2.49M | −29% | 99k | $0.997 | −30% | 12 | 0 | 47k | 99k |
| aggressive | 49 | 970k | −72% | 39k | $0.650 | −54% | 57 | 2 | 133k | 90k |

- light: truncate results >8k tokens + dedupe; clears old results only above 150k.
- balanced: truncate >4k + dedupe; above 100k clear all but the last 3 results (down to ~60k).
- aggressive: truncate >2k + dedupe; above 40k clear all but the last 2, then extractive summary of old turns.
- Clearing/summarizing rewrites history and invalidates the cached prefix after the edit point, so the presets do it rarely and in batches (down to a target level): 'history rewrites' counts those passes. Truncation and dedupe only touch the newest results and never invalidate the cache.
- Cache writes are dominated by each turn's new tool output (billed at 1.25x input once, then read at 0.05x), which no policy can avoid; extra batching (clearAtLeastTokens 10k–20k) measured no further gain.

## Sub-agent isolation: delegate the reading

20 documents (~2k tokens each) must be read, followed by 5 writing steps. Single: one agent does both. Delegated: a worker reads in its own context and returns a ~100-token summary; the lead only sees the summary. Context policy off, caching on.

| Variant | Model calls | Prompt tokens (Σ) | Δ tokens | Peak prompt | Cost | Δ cost | lead peak prompt | lead prompt tokens |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **single agent** (baseline) | 26 | 596k | – | 38k | $0.316 | – | 38k |  |
| lead + delegated reader | 28 | 411k | −31% | 38k | $0.286 | −9% | 931 | 5.7k |

- The worker still pays to read every document; the saving comes from the lead not carrying those documents through its later turns.
- The longer the lead works after the research phase, the larger the saving.

## Memory recall vs replaying previous sessions

40 facts per language were stated across 8 earlier sessions (with chit-chat). A third of them are asked again, paraphrased (e.g. "Which git branch does the billing service deploy from?" / "计费服务是从哪个 git 分支部署的？"). Replay sends the whole history each time; memory injects the 5 best BM25 matches.

| Setup | Variant | Model calls | Prompt tokens (Σ) | Δ tokens | Peak prompt | Cost | Δ cost | questions | answer in prompt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| English | **replay full history** (baseline) | 14 | 186k | – | 13k | $0.933 | – | 14 | 100% |
| English | memory recall (top-5) | 14 | 2.3k | −99% | 174 | $0.0100 | −99% | 14 | 100% |
| 中文 | **replay full history** (baseline) | 14 | 217k | – | 15k | $1.09 | – | 14 | 100% |
| 中文 | memory recall (top-5) | 14 | 2.3k | −99% | 170 | $0.0099 | −99% | 14 | 100% |

- 'answer in prompt' checks whether the exact answer string reached the model — a recall-quality guard, not just a token count.
- Chinese recall relies on CJK character bigrams (no segmenter); English uses a light stemmer. Paraphrases with no shared words would need embeddings.

## Prompt caching: stable prefix + tail breakpoint

The balanced long session from the context scenario, with and without agent-forge's cache layout (stable system blocks first, one system breakpoint, automatic tail caching).

| Variant | Model calls | Prompt tokens (Σ) | Δ tokens | Peak prompt | Cost | Δ cost |
| --- | --- | --- | --- | --- | --- | --- |
| **no caching** (baseline) | 49 | 2.49M | – | 99k | $9.99 | – |
| cache breakpoints (default) | 49 | 2.49M | ±0% | 99k | $0.997 | −90% |

- Cache reads bill at a fraction of the input price (0.05x on Claude Opus 5.5) and writes at 1.25x; token counts are unchanged, cost drops.
- Simulated: the offline provider models Anthropic's prefix cache (lookback 20 blocks, 512-token minimum, 5-minute TTL).

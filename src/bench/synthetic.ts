/** Deterministic synthetic data for benchmarks (seeded PRNG, no I/O). */

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = [
  "account", "buffer", "cache", "client", "config", "cursor", "deploy", "event", "filter", "handler", "index", "invoice",
  "ledger", "metric", "order", "packet", "parser", "queue", "record", "report", "request", "retry", "schema", "session",
  "shard", "signal", "stream", "token", "tracker", "upload", "user", "vector", "window", "worker",
];

function pick<T>(rand: () => number, list: readonly T[]): T {
  return list[Math.floor(rand() * list.length)] as T;
}

/** TypeScript-looking source text of roughly `approxTokens` estimated tokens. */
export function syntheticSource(seed: number, approxTokens: number): string {
  const rand = mulberry32(seed);
  const lines: string[] = [`// module ${seed}: generated fixture`, ""];
  let budget = approxTokens * 3.6; // ≈ characters
  let k = 0;
  while (budget > 0) {
    const a = pick(rand, WORDS);
    const b = pick(rand, WORDS);
    const n = Math.floor(rand() * 1000);
    const block = [
      `/** Computes the ${a} ${b} score for shard ${n}. */`,
      `export function ${a}${b[0]?.toUpperCase()}${b.slice(1)}${k}(input: ${a[0]?.toUpperCase()}${a.slice(1)}Input): number {`,
      `  const base = input.${b}Count * ${n % 17} + ${k};`,
      `  if (base > ${n}) return base - input.offset; // clamp ${a}`,
      `  return Math.max(0, base + ${(n % 7) + 1});`,
      `}`,
      "",
    ].join("\n");
    lines.push(block);
    budget -= block.length;
    k++;
  }
  return lines.join("\n");
}

/** A skill (name, description, markdown body of roughly `approxTokens`). */
export function syntheticSkill(index: number, approxTokens: number): { name: string; description: string; body: string } {
  const rand = mulberry32(10_000 + index);
  const topic = `${pick(rand, WORDS)}-${pick(rand, WORDS)}`;
  const name = `synthetic-${topic}-${index}`;
  const description = `Handle ${topic.replace("-", " ")} tasks: validation, migration and troubleshooting of ${pick(rand, WORDS)} pipelines. Use when the user mentions ${topic.replace("-", " ")}.`;
  const body: string[] = [`# ${topic}`, ""];
  let budget = approxTokens * 3.6;
  let step = 1;
  while (budget > 0) {
    const line = `${step}. Check the ${pick(rand, WORDS)} ${pick(rand, WORDS)} before touching the ${pick(rand, WORDS)}; record the ${pick(rand, WORDS)} id and compare it with the previous ${pick(rand, WORDS)} snapshot.`;
    body.push(line);
    budget -= line.length;
    step++;
    if (step % 8 === 0) body.push("", `## Phase ${step / 8}`, "");
  }
  return { name, description, body: body.join("\n") };
}

export interface SyntheticFact {
  id: string;
  text: string;
  question: string;
  answer: string;
}

const SERVICES = ["billing", "search", "checkout", "auth", "notifications", "analytics", "inventory", "shipping", "payments", "reporting"];
const ATTRS: { attr: string; values: string[]; q: (s: string) => string; t: (s: string, v: string) => string }[] = [
  {
    attr: "branch",
    values: ["release-7", "main", "stable-2026", "hotfix-12", "trunk"],
    q: (s) => `Which git branch does the ${s} service deploy from?`,
    t: (s, v) => `The ${s} service deploys from the ${v} branch.`,
  },
  {
    attr: "database",
    values: ["Postgres 16", "MySQL 8.4", "DynamoDB", "SQLite", "CockroachDB"],
    q: (s) => `What database backs the ${s} service?`,
    t: (s, v) => `The ${s} service stores its data in ${v}.`,
  },
  {
    attr: "owner",
    values: ["Aiko Tanaka", "Wei Zhang", "Priya Natarajan", "Lucas Moreau", "Sofia Rossi"],
    q: (s) => `Who owns the ${s} service on-call rotation?`,
    t: (s, v) => `${v} owns the on-call rotation for the ${s} service.`,
  },
  {
    attr: "region",
    values: ["ap-northeast-1", "us-east-2", "eu-west-1", "ap-southeast-2", "us-west-2"],
    q: (s) => `In which cloud region is the ${s} service hosted?`,
    t: (s, v) => `The ${s} service is hosted in the ${v} region.`,
  },
];

/** Facts about services, each with a paraphrased question. */
export function syntheticFacts(count: number): SyntheticFact[] {
  const rand = mulberry32(42);
  const facts: SyntheticFact[] = [];
  for (let i = 0; facts.length < count; i++) {
    const service = SERVICES[i % SERVICES.length] as string;
    const a = ATTRS[Math.floor(i / SERVICES.length) % ATTRS.length];
    if (!a) break;
    const value = pick(rand, a.values);
    facts.push({ id: `fact-${facts.length}`, text: a.t(service, value), question: a.q(service), answer: value });
  }
  return facts;
}

/** Chit-chat filler used to pad prior-session transcripts. */
export function fillerSentence(rand: () => number): string {
  return `We also discussed the ${pick(rand, WORDS)} ${pick(rand, WORDS)} cleanup and agreed to revisit the ${pick(rand, WORDS)} dashboard next sprint.`;
}

const SERVICES_ZH = ["计费", "搜索", "结算", "认证", "通知", "分析", "库存", "物流", "支付", "报表"];
const ATTRS_ZH: { values: string[]; q: (s: string) => string; t: (s: string, v: string) => string }[] = [
  { values: ["release-7", "main", "stable-2026", "hotfix-12", "trunk"], q: (s) => `${s}服务是从哪个 git 分支部署的？`, t: (s, v) => `${s}服务从 ${v} 分支部署。` },
  { values: ["Postgres 16", "MySQL 8.4", "DynamoDB", "SQLite", "CockroachDB"], q: (s) => `${s}服务用的是什么数据库？`, t: (s, v) => `${s}服务的数据存放在 ${v} 数据库中。` },
  { values: ["田中爱子", "张伟", "李娜", "王芳", "佐藤健"], q: (s) => `谁负责${s}服务的值班？`, t: (s, v) => `${v}负责${s}服务的值班轮换。` },
  { values: ["ap-northeast-1", "us-east-2", "eu-west-1", "ap-southeast-2", "us-west-2"], q: (s) => `${s}服务托管在哪个云区域？`, t: (s, v) => `${s}服务托管在 ${v} 区域。` },
];

/** Chinese counterparts of syntheticFacts (CJK recall check). */
export function syntheticFactsZh(count: number): SyntheticFact[] {
  const rand = mulberry32(43);
  const facts: SyntheticFact[] = [];
  for (let i = 0; facts.length < count; i++) {
    const service = SERVICES_ZH[i % SERVICES_ZH.length] as string;
    const a = ATTRS_ZH[Math.floor(i / SERVICES_ZH.length) % ATTRS_ZH.length];
    if (!a) break;
    const value = pick(rand, a.values);
    facts.push({ id: `zh-${facts.length}`, text: a.t(service, value), question: a.q(service), answer: value });
  }
  return facts;
}

export function fillerSentenceZh(rand: () => number): string {
  const topics = ["看板清理", "告警降噪", "依赖升级", "日志归档", "权限梳理", "成本复盘"];
  return `我们还讨论了${pick(rand, topics)}的问题，决定下个迭代再处理${pick(rand, topics)}。`;
}

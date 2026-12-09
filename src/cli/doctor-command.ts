import { existsSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { loadAgentDefinitions } from "../agents/definitions.js";
import { BACKENDS, detectBackends, parseBackendModel, type BackendId } from "../backends/index.js";
import { loadBudgetPolicy } from "../budget/index.js";
import { errorMessage } from "../core/errors.js";
import { lstat, readFile, realpath } from "node:fs/promises";
import { fileMcpTrustStore, mcpConfigDigest, parseMcpConfigText } from "../mcp/index.js";
import { hasAnthropicCredentials } from "../providers/anthropic.js";
import { isOpenAIHost, OPENAI_PREFIX, OpenAICompatibleProvider, openAIOptionsFromEnv } from "../providers/openai-compatible.js";
import { loadPricingFile } from "../pricing/file.js";
import { loadEvalSuites } from "../evals/suite.js";
import { buildWorkflow, loadWorkflowFiles, workflowFileProblems } from "../orchestration/workflow-file.js";
import { findBrowser } from "../orchestration/png.js";
import { openWorkspaceSkills, skillLoadErrorText, validateSkill } from "../skills/index.js";
import { describeFileError, relativeToWorkspace, shortWorkspacePath } from "../storage/workspace.js";
import { Forge } from "../forge.js";
import { readProjectInstructions } from "../agents/project-instructions.js";
import { hashPath, readPluginLock } from "../plugins/install.js";
import { terminalSafeLines } from "./session.js";
import { printJson, resolvePaths, type Command } from "./commands.js";
import { parseProviderFlags } from "./provider-flags.js";
import { style } from "./format.js";

export interface DoctorCheck {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

export const doctorCommand: Command = {
  usage: "doctor",
  summary: "Check Node, credentials, workspace, agents, skills, budgets, workflows, evals, prices, agent CLIs, MCP trust, installed plugins and project instructions",
  async run(args, io) {
    const paths = resolvePaths(args, io);
    const checks: DoctorCheck[] = [];
    const add = (name: string, status: DoctorCheck["status"], detail: string) => checks.push({ name, status, detail });
    // A file that did not load: named once, by its path in the workspace, in front of its message.
    const fileError = (file: string, message: string) => {
      const d = describeFileError(paths.root, file, message);
      return `${d.file}: ${d.message}`;
    };

    const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
    add("node", major > 22 || (major === 22 && minor >= 6) ? "ok" : "fail", `v${process.versions.node} (need >= 22.6)`);
    // The default provider from the environment (FORGE_PROVIDER), if any: what every command uses without --provider.
    let defaultProvider: string | undefined;
    try {
      defaultProvider = parseProviderFlags({}, io.env).provider;
      if (defaultProvider) add("provider", "ok", `FORGE_PROVIDER=${defaultProvider}: the default for run, chat, workflow, eval and dashboard runs`);
    } catch (err) {
      add("provider", "fail", errorMessage(err));
    }
    const needsAnthropic = defaultProvider === undefined || defaultProvider === "anthropic";
    add(
      "credentials",
      // FORGE_PROVIDER=anthropic without credentials: every run without --provider fails.
      hasAnthropicCredentials(io.env) ? "ok" : defaultProvider === "anthropic" ? "fail" : needsAnthropic ? "warn" : "ok",
      hasAnthropicCredentials(io.env)
        ? "ANTHROPIC_API_KEY/ANTHROPIC_AUTH_TOKEN set"
        : needsAnthropic
          ? "no Anthropic credentials — use an agent CLI (--provider claude-code|codex|gemini, or FORGE_PROVIDER=claude-code for every command), an OpenAI-compatible API (--provider openai) or --provider echo (offline)"
          : `no Anthropic credentials (not needed: FORGE_PROVIDER=${defaultProvider})`,
    );
    add("workspace", existsSync(paths.forgeDir) ? "ok" : "warn", existsSync(paths.forgeDir) ? paths.forgeDir : `no .forge/ under ${paths.root} — run forge init`);

    const defs = await loadAgentDefinitions(join(paths.forgeDir, "agents"));
    // Loaded is not usable: build each agent as a run would (its tools, delegates, MCP config), offline.
    const unbuildable = new Map<string, string>();
    if (defs.agents.length) {
      let forge: Forge | undefined;
      try {
        forge = await Forge.open({ root: paths.root, record: false, budgets: false, provider: "echo" });
        for (const a of defs.agents) {
          try {
            forge.agent(a.name);
          } catch (err) {
            unbuildable.set(a.name, errorMessage(err));
          }
        }
      } catch {
        // The workspace itself did not open: the checks below say why.
      } finally {
        await forge?.close();
      }
    }
    const agentProblems = [...defs.errors.map((e) => fileError(e.file, e.message)), ...unbuildable.values()];
    if (agentProblems.length) add("agents", "fail", agentProblems.join("; "));
    else add("agents", defs.agents.length ? "ok" : "warn", defs.agents.length ? defs.agents.map((a) => a.name).join(", ") : "none defined (built-in assistant is used)");

    try {
      const skills = await openWorkspaceSkills(paths.root);
      const list = skills.list({ includeDisabled: true });
      const errors = list.flatMap((s) => validateSkill(s).filter((i) => i.level === "error").map((i) => `${s.name}: ${i.message}`));
      errors.push(...skills.errors.map((e) => `${shortWorkspacePath(paths.root, e.dir)}: ${relativeToWorkspace(paths.root, skillLoadErrorText(e))}`));
      add("skills", errors.length ? "fail" : "ok", errors.length ? errors.join("; ") : `${list.length} skills (${skills.list().length} enabled)`);
    } catch (err) {
      add("skills", "fail", errorMessage(err));
    }

    try {
      const policy = await loadBudgetPolicy(paths.budgetsFile);
      add("budgets", policy.limits.length ? "ok" : "warn", policy.limits.length ? `${policy.limits.length} limits` : "no budget limits — runs are uncapped");
    } catch (err) {
      add("budgets", "fail", errorMessage(err));
    }

    // Agent CLIs for cross-vendor runs. Missing ones only matter if an agent asks for them.
    const wanted = new Set(defs.agents.map((a) => (a.model ? parseBackendModel(a.model)?.backend : undefined)).filter(Boolean));
    // The default provider is used by every agent without a model of another vendor.
    if (defaultProvider && defaultProvider !== "anthropic" && defaultProvider !== "echo" && defaultProvider !== "openai") wanted.add(defaultProvider as BackendId);
    for (const b of await detectBackends(io.env, paths.root)) {
      const users = defs.agents.filter((a) => a.model && parseBackendModel(a.model)?.backend === b.id).map((a) => a.name);
      const usedBy = users.length ? `; used by ${users.join(", ")}` : b.id === defaultProvider ? "; the default provider (FORGE_PROVIDER)" : "";
      if (b.installed && b.login && !b.login.loggedIn) add(b.id, wanted.has(b.id) ? "fail" : "warn", `${b.detail}, not logged in — ${BACKENDS[b.id].loginHint}${usedBy}`);
      else if (b.installed) add(b.id, "ok", `${b.detail}${b.login ? `, logged in${b.login.method ? ` (${b.login.method})` : ""}` : " (login not checked)"}${usedBy}`);
      else add(b.id, wanted.has(b.id) ? "fail" : "warn", `${b.detail}${usedBy}`);
    }

    const workflows = await loadWorkflowFiles(join(paths.forgeDir, "workflows"));
    // Parsed is not runnable: build each one as `workflow run` would (agents that exist, no cycles).
    const agentNames = new Set([...defs.agents.map((a) => a.name), "assistant"]);
    const unrunnable: string[] = [];
    for (const w of workflows.workflows) {
      try {
        buildWorkflow(w, (name) => {
          if (!agentNames.has(name)) throw new Error(`unknown agent "${name}" (agents: ${[...agentNames].sort().join(", ")})`);
          const broken = unbuildable.get(name);
          if (broken) throw new Error(broken);
          return { name, instructions: "" };
        });
      } catch (err) {
        // ("workflow <name>: …" from the builder: the name is in front already.)
        unrunnable.push(`${w.name}: ${errorMessage(err).replace(`workflow ${w.name}: `, "")}`);
        continue;
      }
      // Files it names that are not there (a render step's logo): its run would stop before it starts.
      for (const p of await workflowFileProblems(w, paths.root)) unrunnable.push(`${w.name}: ${p}`);
    }
    const workflowProblems = [...workflows.errors.map((e) => fileError(e.file, e.message)), ...unrunnable];
    if (workflowProblems.length) add("workflows", "fail", workflowProblems.join("; "));
    else if (workflows.workflows.length) add("workflows", "ok", workflows.workflows.map((w) => `${w.name} (${w.nodes.length} node${w.nodes.length === 1 ? "" : "s"})`).join(", "));
    // --png draws a workflow's SVG images as PNG files with a local browser: said where a workflow makes images.
    if (workflows.workflows.some((w) => w.nodes.some((n) => n.render) || (w.outputs ?? []).some((o) => o.type === "image"))) {
      try {
        const browser = await findBrowser(io.env);
        // A snap browser (Ubuntu's chromium) has a /tmp of its own: it cannot read the pages forge writes there.
        const snap = browser ? /[\\/]snap[\\/]/.test(await realpath(browser.bin).catch(() => browser.bin)) : false;
        add(
          "png",
          !browser || snap ? "warn" : "ok",
          !browser
            ? "no Chrome, Chromium or Edge found: --png (PNG files next to the SVGs saved) needs one, or FORGE_CHROME_BIN; the dashboard's Download PNG works without"
            : snap
              ? `${browser.bin} is a snap, which cannot read forge's temporary files: set FORGE_CHROME_BIN to a Chrome that is not a snap for --png`
              : `--png (PNG files next to the SVGs saved) draws with ${browser.bin}`,
        );
      } catch (err) {
        add("png", "fail", errorMessage(err));
      }
    }

    const evals = await loadEvalSuites(join(paths.forgeDir, "evals"));
    if (evals.errors.length) add("evals", "fail", evals.errors.map((e) => fileError(e.file, e.message)).join("; "));
    else if (evals.suites.length) add("evals", "ok", evals.suites.map((x) => `${x.name} (${x.cases.length} case${x.cases.length === 1 ? "" : "s"})`).join(", "));

    const pricing = await loadPricingFile(join(paths.forgeDir, "pricing.json"));
    if (pricing.errors.length) add("pricing", "fail", pricing.errors.join("; "));
    else if (pricing.models.length) add("pricing", "ok", `.forge/pricing.json: ${pricing.models.length} model price(s) (${pricing.models.map((m) => m.id).join(", ")})`);

    // OpenAI-compatible API (OpenAI, Ollama, vLLM, …): only reported when configured or used.
    const openai = openAIOptionsFromEnv(io.env);
    const openaiUsers = defs.agents.filter((a) => a.model?.startsWith(OPENAI_PREFIX)).map((a) => a.name);
    if (openai.baseUrl || openai.apiKey || openaiUsers.length || defaultProvider === "openai") {
      const usedBy = openaiUsers.length ? `; used by ${openaiUsers.join(", ")}` : "";
      try {
        // The provider's own checks, so doctor never calls "ok" what a run would refuse.
        const provider = new OpenAICompatibleProvider(openai);
        const missingKey = isOpenAIHost(provider.baseUrl) && !openai.apiKey;
        add(
          "openai",
          missingKey ? (openaiUsers.length || defaultProvider === "openai" ? "fail" : "warn") : "ok",
          `${provider.baseUrl} (${openai.apiKey ? "key set" : "no key"}${missingKey ? " — set OPENAI_API_KEY, or FORGE_OPENAI_BASE_URL for a local server" : ""}; not contacted)${usedBy}`,
        );
      } catch (err) {
        add("openai", "fail", `${errorMessage(err)}${usedBy}`);
      }
    }

    // Agents that read AGENTS.md / CLAUDE.md: is there one?
    const readers = defs.agents.filter((a) => a.projectInstructions);
    if (readers.length) {
      const found = new Map<string, string[]>();
      const missing: string[] = [];
      const none: string[] = [];
      for (const a of readers) {
        try {
          const pi = await readProjectInstructions(paths.root, a.projectInstructions as true | string);
          if (pi) found.set(pi.file, [...(found.get(pi.file) ?? []), a.name]);
          // `true` reads AGENTS.md / CLAUDE.md when there is one (none is fine); a named file must be there.
          else if (a.projectInstructions === true) none.push(a.name);
          else missing.push(`${a.name} (${a.projectInstructions} not found)`);
        } catch (err) {
          missing.push(`${a.name}: ${errorMessage(err)}`);
        }
      }
      const reading = [...found].map(([file, names]) => `${names.join(", ")} read ${file}`).join("; ");
      add(
        "instructions",
        missing.length ? "warn" : "ok",
        [reading, none.length ? `${none.join(", ")}: no AGENTS.md or CLAUDE.md yet (read when there is one)` : "", missing.length ? `missing for ${missing.join(", ")}` : ""].filter(Boolean).join("; "),
      );
    }

    // Installed plugins: is what they put in the workspace still as installed?
    try {
      const lock = await readPluginLock(paths);
      const plugins = Object.values(lock.plugins);
      if (plugins.length) {
        const drift: string[] = [];
        for (const p of plugins) {
          let changed = 0;
          let gone = 0;
          for (const f of p.files) {
            const full = join(paths.root, f.path);
            if (!existsSync(full)) gone++;
            else if ((await hashPath(full)) !== f.sha256) changed++;
          }
          if (changed || gone) drift.push(`${p.name}: ${[changed ? `${changed} changed` : "", gone ? `${gone} missing` : ""].filter(Boolean).join(", ")} since install (forge plugin update ${p.name} puts them back)`);
        }
        add("plugins", drift.length ? "warn" : "ok", drift.length ? drift.join("; ") : plugins.map((p) => `${p.name}${p.version ? ` ${p.version}` : ""}`).join(", "));
      }
    } catch (err) {
      add("plugins", "fail", errorMessage(err));
    }

    const mcpFile = [join(paths.forgeDir, "mcp.json"), join(paths.root, ".mcp.json")].find((f) => existsSync(f));
    if (mcpFile) {
      try {
        const shown = relative(paths.root, mcpFile) || mcpFile;
        if ((await lstat(mcpFile)).isSymbolicLink()) throw new Error(`${shown} is a symlink: its MCP servers are not loaded (copy the file instead)`);
        const text = await readFile(mcpFile, "utf8");
        const cfg = parseMcpConfigText(text, mcpFile, { env: { ...process.env, FORGE_ROOT: paths.root } });
        const names = cfg.servers.map((s) => s.name).join(", ") || "no servers";
        const usedBy = defs.agents.filter((a) => a.mcp === true || (Array.isArray(a.mcp) && a.mcp.length > 0)).map((a) => a.name);
        if (cfg.servers.length > 0 && !(await fileMcpTrustStore().isTrusted(mcpFile, mcpConfigDigest(text)))) {
          add("mcp", "warn", `${shown}: ${names} — not trusted yet, servers will not start: review it, then run forge mcp trust`);
        } else {
          add("mcp", "ok", `${shown}: ${names}${cfg.servers.length ? " (trusted)" : ""}${usedBy.length ? `; used by ${usedBy.join(", ")}` : ""}`);
        }
      } catch (err) {
        add("mcp", "fail", errorMessage(err));
      }
    }

    if (args.values["json"]) printJson(io, checks);
    else
      for (const c of checks) {
        const mark = c.status === "ok" ? style(io, "green", "✓") : c.status === "warn" ? style(io, "yellow", "!") : style(io, "red", "✗");
        io.out(`${mark} ${c.name.padEnd(12)} ${terminalSafeLines(c.detail)}`);
      }
    return checks.some((c) => c.status === "fail") ? 1 : 0;
  },
};

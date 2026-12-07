# Ecosystem: plugging forge into other tools

forge is meant to sit next to the agent tools you already use, not replace
them. This page lists every integration point in one place.

| Direction | What | Where |
|-----------|------|-------|
| other tools → forge | **`forge mcp serve`**: forge's agents, workflows, memory, skills and costs as MCP tools for Claude Code, Claude Desktop, Cursor, Codex, Gemini CLI or any MCP client | [below](#forge-as-an-mcp-server) |
| forge → other tools | MCP servers in `.forge/mcp.json` / `.mcp.json` as tools for forge agents | [README](../README.md#cli), `forge mcp list` |
| forge → vendor CLIs | agents that run inside Claude Code, Codex CLI or Gemini CLI, with forge's tools bridged in | [BACKENDS.md](BACKENDS.md) |
| traces → observability | OpenTelemetry (OTLP/JSON) export for Jaeger, Tempo, Langfuse… | `forge export` |
| code → forge | the library: `Forge.open()`, `forge.run()`, `forgeMcpTools()` … | [README](../README.md#library) |

## forge as an MCP server

`forge mcp serve` speaks MCP over stdio, so any MCP client can use a forge
workspace:

| Tool | What it does |
|------|--------------|
| `run_agent` | run one of the workspace's agents on a task (its own tools, skills, memory, model) and return the answer with a cost line |
| `list_agents` | the agents it may run, with models, tools, skills and delegates |
| `run_workflow` / `list_workflows` | run a multi-agent workflow from `.forge/workflows` |
| `search_memory` / `remember` | the workspace's long-term memory — the same memory forge agents recall, so what one client stores, every agent and client can find |
| `list_skills` / `load_skill` / `read_skill_resource` | the workspace's skills library (progressive disclosure, same secret-file refusals as inside a run) |
| `cost_report` | spend by agent (real and simulated separately) and where each budget limit stands |

Runs started this way are ordinary forge runs: they are traced (`forge runs`,
the dashboard), their cost goes to the ledger and counts against
`.forge/budgets.json`, and the context policy applies.

### Hooking it up

Claude Code:

```bash
claude mcp add forge -- forge mcp serve --root /path/to/project
```

Claude Desktop, Cursor and other clients that read a JSON config
(`claude_desktop_config.json`, `.cursor/mcp.json`, …):

```json
{
  "mcpServers": {
    "forge": {
      "command": "forge",
      "args": ["mcp", "serve", "--root", "/path/to/project"]
    }
  }
}
```

Until the package is published, use the checkout instead of `forge`:
`"command": "node", "args": ["/path/to/agent-forge/bin/forge.js", "mcp", "serve", "--root", "/path/to/project"]`
after `npm run build` (or `npx tsx /path/to/agent-forge/src/cli/main.ts …`).

Credentials come from the environment the client starts forge with
(`ANTHROPIC_API_KEY`, or an agent CLI you are logged in to with
`--provider claude-code`). Most clients let you set `env` per server; never
put keys in the config of a shared repository.

### Options

| Option | Effect |
|--------|--------|
| `--tools run_agent,search_memory` | offer only these tools |
| `--agents researcher,writer` | only these agents can be run (also limits `run_workflow` to workflows that use only them) |
| `--provider`, `--model`, `--access`, `--context` | as for `forge run` |
| `--timeout 600` | longest run in seconds (default 600; a call may ask for less with `timeout_seconds`) |
| `--max-concurrent 4` | tool calls running at once; more wait their turn |
| `--yes` | approve `write_file` / `run_command` for agents that list them, and start an untrusted MCP config. Without it those are denied: there is no terminal to ask on, stdin carries the protocol |

### Safety

- The client's model decides when to call `run_agent`, and a prompt injection
  in what that model reads can make it call it too. Put a limit in
  `.forge/budgets.json` (`forge budget set --scope global --max-usd 5 --window day`)
  before connecting a client you use all day.
- Side-effecting tools stay denied unless you start the server with `--yes`.
- stdout carries only protocol messages; forge's own log lines go to stderr
  (most clients show them in their MCP log).
- When the client cancels a call (`notifications/cancelled`) the run is
  aborted; when the client exits, every run still going is aborted too.

### From code

```ts
import { Forge, forgeMcpTools, serveMcpStdio } from "agent-forge";

const forge = await Forge.open({ root: "/path/to/project" });
const tools = await forgeMcpTools(forge, { tools: ["run_agent", "search_memory"] });
const server = serveMcpStdio({ ...tools, input: process.stdin, output: process.stdout });
await server.done;
await forge.close();
```

`forgeMcpTools()` also plugs into `startMcpToolServer()` for Streamable HTTP
on 127.0.0.1 with a bearer token (the transport forge uses for its own tool
bridge).

**Verified:** offline, end to end — forge's own MCP client starts
`forge mcp serve --provider echo`, lists the tools, runs an agent, and the
server exits by itself when the client closes stdin. Not yet tried from Claude
Desktop or Cursor themselves.

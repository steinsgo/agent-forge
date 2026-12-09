import { describe, expect, it } from "vitest";
import { AgentRuntime } from "../agents/index.js";
import { EventBus, type ForgeEvent } from "../core/events.js";
import { ScriptedProvider } from "../providers/scripted.js";
import { Workflow } from "./workflow.js";

const runtime = () => {
  const bus = new EventBus();
  const events: ForgeEvent[] = [];
  bus.on("*", (e) => events.push(e));
  return { runtime: new AgentRuntime({ provider: new ScriptedProvider(["x"]), bus }), events };
};

describe("a stopped workflow (issue #6)", () => {
  it("starts no step after the stop, even between steps, and ends as stopped", async () => {
    const { runtime: rt, events } = runtime();
    const stop = new AbortController();
    const ran: string[] = [];
    const wf = new Workflow("w", [
      { id: "a", fn: () => (ran.push("a"), stop.abort(new Error("stopped from the dashboard")), "A") },
      { id: "b", deps: ["a"], fn: () => (ran.push("b"), "B") },
      { id: "c", deps: ["b"], fn: () => (ran.push("c"), "C") },
    ]);
    const r = await wf.run(rt, "t", { signal: stop.signal });
    expect(ran).toEqual(["a"]);
    expect(r).toMatchObject({ status: "error", stopped: true });
    expect(r.nodes["a"]?.status).toBe("ok");
    expect(r.nodes["b"]).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "workflow.end", status: "stopped" });
  });

  it("is not stopped when the stop comes after every step finished", async () => {
    const { runtime: rt, events } = runtime();
    const stop = new AbortController();
    const wf = new Workflow("w", [{ id: "a", fn: () => "A" }, { id: "b", deps: ["a"], fn: () => (stop.abort(), "B") }]);
    const r = await wf.run(rt, "t", { signal: stop.signal });
    expect(r.status).toBe("ok");
    expect(r.stopped).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "workflow.end", status: "ok" });
  });
});

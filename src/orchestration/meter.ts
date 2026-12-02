import type { EventBus } from "../core/events.js";
import { addUsage, emptyUsage, type Usage } from "../core/types.js";

/**
 * Sums model usage and cost for one trace (a root run plus every sub-agent it
 * spawned) by listening to `model.response` events. Patterns use it to report
 * the true cost of a multi-agent job, not just the root agent's own calls.
 */
export class TraceMeter {
  usage: Usage = emptyUsage();
  costUsd = 0;
  calls = 0;
  private readonly off: () => void;

  constructor(bus: EventBus, readonly traceId: string) {
    this.off = bus.on("model.response", (e) => {
      if (e.traceId !== traceId) return;
      this.usage = addUsage(this.usage, e.usage);
      this.costUsd += e.costUsd;
      this.calls++;
    });
  }

  stop(): { usage: Usage; costUsd: number; calls: number } {
    this.off();
    return { usage: this.usage, costUsd: this.costUsd, calls: this.calls };
  }
}

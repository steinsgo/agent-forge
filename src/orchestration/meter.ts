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
  /** Models called without a price (their cost is counted as 0, i.e. unknown). */
  readonly unpriced = new Set<string>();
  /** Calls an offline provider made up (their usage and cost are simulated), and their cost. */
  simulated = 0;
  simulatedCostUsd = 0;
  private readonly off: () => void;

  constructor(bus: EventBus, readonly traceId: string) {
    this.off = bus.on("model.response", (e) => {
      if (e.traceId !== traceId) return;
      this.usage = addUsage(this.usage, e.usage);
      this.costUsd += e.costUsd;
      this.calls++;
      if (e.unpriced) this.unpriced.add(e.model);
      if (e.simulated) {
        this.simulated++;
        this.simulatedCostUsd += e.costUsd;
      }
    });
  }

  stop(): { usage: Usage; costUsd: number; calls: number; unpriced: string[]; simulated: number; simulatedCostUsd: number } {
    this.off();
    return { usage: this.usage, costUsd: this.costUsd, calls: this.calls, unpriced: [...this.unpriced].sort(), simulated: this.simulated, simulatedCostUsd: this.simulatedCostUsd };
  }
}

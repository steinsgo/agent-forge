import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { NodeResult, WorkflowCheckpoint } from "./workflow.js";
import { writeFileAtomic } from "../storage/safe-write.js";

export interface FileCheckpoint extends WorkflowCheckpoint {
  readonly file: string;
  clear(): Promise<void>;
}

interface CheckpointDoc {
  workflow: string;
  task: string;
  savedAt: string;
  nodes: Record<string, NodeResult>;
}

/**
 * JSON checkpoint for one (workflow, task) pair. A file written for a different
 * workflow or task is ignored on load, so a resume never mixes up jobs.
 */
export function fileCheckpoint(file: string, meta: { workflow: string; task: string }): FileCheckpoint {
  return {
    file,
    async load() {
      try {
        const doc = JSON.parse(await readFile(file, "utf8")) as CheckpointDoc;
        if (doc.workflow !== meta.workflow || doc.task !== meta.task) return undefined;
        return doc.nodes;
      } catch {
        return undefined;
      }
    },
    async save(nodes) {
      await mkdir(dirname(file), { recursive: true });
      const doc: CheckpointDoc = { ...meta, savedAt: new Date().toISOString(), nodes };
      await writeFileAtomic(file, JSON.stringify(doc, null, 2));
    },
    async clear() {
      await rm(file, { force: true });
    },
  };
}

/** Default checkpoint location for a workflow + task inside a .forge directory. */
export function checkpointPath(forgeDir: string, workflow: string, task: string): string {
  const hash = createHash("sha256").update(task).digest("hex").slice(0, 10);
  return join(forgeDir, "checkpoints", `${workflow}-${hash}.json`);
}

/** A workflow run's saved progress: what a failed or stopped run left behind (a run that finishes clears its own). */
export interface SavedWorkflowRun {
  file: string;
  workflow: string;
  task: string;
  savedAt: string;
  nodes: Record<string, NodeResult>;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * The checkpoints in a .forge directory, newest first. Only files that are what `fileCheckpoint`
 * writes, at the name `checkpointPath` gives their (workflow, task), are listed; node results are
 * reduced to their known fields.
 */
export async function listCheckpoints(forgeDir: string): Promise<SavedWorkflowRun[]> {
  const dir = join(forgeDir, "checkpoints");
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: SavedWorkflowRun[] = [];
  for (const name of names) {
    const file = join(dir, name);
    try {
      const st = await lstat(file);
      if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
      const doc: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!isObject(doc) || typeof doc["workflow"] !== "string" || typeof doc["task"] !== "string" || !isObject(doc["nodes"])) continue;
      if (checkpointPath(forgeDir, doc["workflow"], doc["task"]) !== file) continue;
      const nodes: Record<string, NodeResult> = {};
      for (const [id, n] of Object.entries(doc["nodes"])) {
        if (!isObject(n) || (n["status"] !== "ok" && n["status"] !== "error" && n["status"] !== "skipped")) continue;
        nodes[id] = {
          status: n["status"],
          attempts: typeof n["attempts"] === "number" ? n["attempts"] : 0,
          durationMs: typeof n["durationMs"] === "number" ? n["durationMs"] : 0,
          ...(typeof n["error"] === "string" ? { error: n["error"] } : {}),
          ...(typeof n["errorCode"] === "string" ? { errorCode: n["errorCode"] } : {}),
        };
      }
      out.push({ file, workflow: doc["workflow"], task: doc["task"], savedAt: typeof doc["savedAt"] === "string" ? doc["savedAt"] : st.mtime.toISOString(), nodes });
    } catch {
      // not a readable checkpoint: skip it
    }
  }
  return out.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
}

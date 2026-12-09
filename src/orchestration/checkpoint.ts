import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { NodeResult, WorkflowCheckpoint } from "./workflow.js";
import type { ResolvedNodeSettings } from "./node-settings.js";
import { writeFileAtomic } from "../storage/safe-write.js";

export interface FileCheckpoint extends WorkflowCheckpoint {
  readonly file: string;
  clear(): Promise<void>;
  /** The model settings the saved run started with (absent in checkpoints written before they were kept). */
  loadSettings(): Promise<Record<string, unknown> | undefined>;
  /** Notes the saved run added to steps' prompts: a resume goes on with them. */
  loadNotes(): Promise<Record<string, string> | undefined>;
  /** Text the saved run was given for steps (they did not run): a resume gives it again. */
  loadGiven(): Promise<Record<string, string> | undefined>;
  /** The trace of the run whose progress this is (absent in checkpoints written before it was kept). */
  loadTraceId(): Promise<string | undefined>;
}

interface CheckpointDoc {
  workflow: string;
  task: string;
  savedAt: string;
  nodes: Record<string, NodeResult>;
  /** Each agent node's model and effort for this run: a resume goes on with them. */
  settings?: Record<string, ResolvedNodeSettings>;
  /** Notes added to steps' prompts for this run: a resume adds them again. */
  notes?: Record<string, string>;
  /** Text given for steps of this run (they do not run): a resume gives it again. */
  given?: Record<string, string>;
  /** The trace of the run that saved this progress. */
  traceId?: string;
}

/**
 * JSON checkpoint for one (workflow, task) pair. A file written for a different
 * workflow or task is ignored on load, so a resume never mixes up jobs.
 */
export function fileCheckpoint(
  file: string,
  meta: { workflow: string; task: string; settings?: Record<string, ResolvedNodeSettings>; notes?: Record<string, string>; given?: Record<string, string>; traceId?: string },
): FileCheckpoint {
  const read = async (): Promise<CheckpointDoc | undefined> => {
    try {
      const doc = JSON.parse(await readFile(file, "utf8")) as CheckpointDoc;
      return doc && doc.workflow === meta.workflow && doc.task === meta.task ? doc : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    file,
    async load() {
      return (await read())?.nodes;
    },
    async loadSettings() {
      const settings = (await read())?.settings;
      return settings && typeof settings === "object" && !Array.isArray(settings) ? (settings as Record<string, unknown>) : undefined;
    },
    async loadNotes() {
      const notes = (await read())?.notes;
      if (!notes || typeof notes !== "object" || Array.isArray(notes)) return undefined;
      const out = Object.fromEntries(Object.entries(notes).filter(([, v]) => typeof v === "string" && v.length <= 2000));
      return Object.keys(out).length ? out : undefined;
    },
    async loadGiven() {
      const given = (await read())?.given;
      if (!given || typeof given !== "object" || Array.isArray(given)) return undefined;
      const out: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [k, v] of Object.entries(given)) if (typeof v === "string" && v.trim() && v.length <= 100_000) out[k] = v;
      return Object.keys(out).length ? out : undefined;
    },
    async loadTraceId() {
      const id = (await read())?.traceId;
      return typeof id === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(id) ? id : undefined;
    },
    async save(nodes) {
      await mkdir(dirname(file), { recursive: true });
      const { settings, notes, given, traceId, ...rest } = meta;
      const doc: CheckpointDoc = {
        ...rest,
        savedAt: new Date().toISOString(),
        nodes,
        ...(settings ? { settings } : {}),
        ...(notes && Object.keys(notes).length ? { notes } : {}),
        ...(given && Object.keys(given).length ? { given } : {}),
        ...(traceId ? { traceId } : {}),
      };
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

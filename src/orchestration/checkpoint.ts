import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { NodeResult, WorkflowCheckpoint } from "./workflow.js";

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
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(doc, null, 2), "utf8");
      await rename(tmp, file);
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

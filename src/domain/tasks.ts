import { createHash } from "node:crypto";
import type { Task } from "@modelcontextprotocol/server/ext/tasks";
import type { ClientModes } from "./elicitation.js";

export class TaskBusy extends Error {}
export const TASK_TTL = 86_400_000;
export const TASK_LIMITS = { active: 128, perUser: 8, perSource: 32, retained: 10_000 };
export const localTaskId = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const isTerminal = (status: Task["status"]) =>
  status === "completed" || status === "failed" || status === "cancelled";

export interface TaskTarget {
  owner: string;
  oauthClientId?: string | null | undefined;
  source: string;
  prefix: string;
  tool: string;
  signature: string;
  modes: ClientModes;
}

export interface TaskProgress {
  status: Task["status"];
  expires: Date;
  progress: number | null;
}

export interface TaskRecord extends TaskTarget, TaskProgress {
  id: string;
  remote: string;
  lease: string;
  created: Date;
}

export interface TaskSummary extends TaskProgress {
  id: string;
  tool: string;
  created: Date;
  checked: Date;
}

export interface TaskJournal {
  reserve(target: TaskTarget): Promise<string | undefined>;
  commit(owner: string, id: string, remote: string, state: TaskProgress): Promise<void>;
  discard(owner: string, id: string): Promise<void>;
  acquire(owner: string, id: string): Promise<TaskRecord | undefined>;
  release(record: TaskRecord, state?: TaskProgress): Promise<void>;
  history(owner: string): Promise<TaskSummary[]>;
  prune(): Promise<void>;
}

export function progressOf(task: Task, now = Date.now()): TaskProgress {
  const at = Date.parse(task.createdAt);
  const last = Date.parse(task.lastUpdatedAt);
  if (!task.taskId.trim() || Buffer.byteLength(task.taskId) > 512 || /[\u0000-\u001f\u007f]/.test(task.taskId)
      || !Number.isFinite(at) || !Number.isFinite(last) || last < at || at > now + 300_000
      || (task.ttlMs !== null && (!Number.isSafeInteger(task.ttlMs) || task.ttlMs <= 0))) {
    throw new Error("Invalid upstream task");
  }
  const expiry = Math.min(now + TASK_TTL, at + (task.ttlMs ?? TASK_TTL));
  if (expiry <= now) throw new Error("Expired upstream task");
  // Only a bounded numeric percentage may enter the history. Never persist
  // free-form status messages, server errors, input requests or tool results.
  const match = /(?:^|\s)(100|[0-9]{1,2})%(?:\s|$)/.exec(task.statusMessage?.slice(0, 200) ?? "");
  return { status: task.status, expires: new Date(expiry), progress: match ? Number(match[1]) : null };
}

export function publicTask(id: string, task: Task, state: TaskProgress): Task {
  const at = Date.parse(task.createdAt);
  return {
    taskId: id, status: state.status, createdAt: new Date(at).toISOString(),
    lastUpdatedAt: new Date(task.lastUpdatedAt).toISOString(),
    ttlMs: state.expires.getTime() - at,
    pollIntervalMs: Math.max(1000, Math.min(task.pollIntervalMs ?? 5000, 60_000)),
    ...(state.progress !== null && { statusMessage: state.progress + "%" }),
  };
}

// The opaque key changes with the prompt, destination or policy. A later
// update must still match a fresh, authorized tasks/get, even after restart.
export function inputKey(record: TaskRecord, revision: string, key: string, request: unknown) {
  return "q_" + createHash("sha256").update(JSON.stringify(
    [record.id, record.remote, record.signature, revision, key, request],
  )).digest("base64url");
}

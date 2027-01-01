import { TasksExtension, type TaskStore } from "@modelcontextprotocol/server/ext/tasks";
import type { TaskActor, TaskRelay } from "../application/taskRelay.js";
import { clientModes } from "./elicitation.js";

export type GatewayTasks = { relay: TaskRelay; actor: TaskActor };

/** The SDK owns the request envelope and capability checks. One adapter per HTTP request. */
export function taskExtension({ relay, actor }: GatewayTasks) {
  const store: TaskStore = {
    // Only an upstream's durable handle can create a Gateway mapping.
    async create() { throw new Error("Upstream task required"); },
    async get(id) {
      const task = await relay.control(actor, id, "get");
      return task === true ? undefined : task;
    },
    async update(id, answers) { return await relay.control(actor, id, "update", answers) === true; },
    async cancel(id) { return await relay.control(actor, id, "cancel") === true; },
  };
  return new TasksExtension(store, {
    principal(ctx) {
      actor.modes = clientModes(ctx);
      return actor.principal.userId;
    },
  });
}

// SPDX-License-Identifier: AGPL-3.0-only
import { createApp } from "./app.ts";
import {
  runScheduledBackup,
  type ScheduledControllerLike,
  type ScheduledEnv,
} from "./backup-schedule.ts";
import { Book } from "./book.ts";
import { closable } from "./closed.ts";
import { McpGateway } from "./mcp-gateway.ts";

export { Book, McpGateway };

const app = createApp();
const worker = closable({
  fetch: (request: Request, env: never, context: never) =>
    app.fetch(request, env, context),
  scheduled(controller: ScheduledControllerLike, env: ScheduledEnv): Promise<void> {
    return runScheduledBackup(controller, env);
  },
});

export default {
  fetch: worker.fetch,
  scheduled: worker.scheduled,
};

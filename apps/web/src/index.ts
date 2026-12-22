// SPDX-License-Identifier: AGPL-3.0-only
import { createApp } from "./app.ts";
import {
  runScheduledBackup,
  type ScheduledControllerLike,
  type ScheduledEnv,
} from "./backup-schedule.ts";
import { Book } from "./book.ts";
import { McpGateway } from "./mcp-gateway.ts";

export { Book, McpGateway };

export default {
  fetch: createApp().fetch,
  scheduled(controller: ScheduledControllerLike, env: ScheduledEnv): Promise<void> {
    return runScheduledBackup(controller, env);
  },
};

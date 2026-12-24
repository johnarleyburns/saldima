// SPDX-License-Identifier: AGPL-3.0-only
import { type EraserEnv, eraseDeletedAccounts } from "./erase.ts";

/** No `fetch`: nothing on the internet can reach this Worker. */
export default {
  async scheduled(
    controller: { readonly scheduledTime: number },
    env: EraserEnv,
  ): Promise<void> {
    const done = await eraseDeletedAccounts(env, controller.scheduledTime);
    console.log("archive_erase", JSON.stringify(done));
  },
};

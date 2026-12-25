// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Finished work that stays off until the owner turns it on, in
 * `wrangler.jsonc`. Off is the default everywhere, and only the exact text
 * `on` enables a flag, so a typo can never switch one on.
 */
export const FEATURE_FLAGS = [
  "APP_SIGNUP",
  "APPLE_BILLING",
  "ACCOUNT_DELETION",
  "ACCOUNT_PURGE",
  "SITE_CLOSED",
] as const;

export type FeatureFlag = (typeof FEATURE_FLAGS)[number];

/** Mixed into a Worker or Durable Object env type. */
export type FeatureFlagEnv = { readonly [flag in FeatureFlag]?: string };

export function featureEnabled(env: FeatureFlagEnv, flag: FeatureFlag): boolean {
  return env[flag] === "on";
}

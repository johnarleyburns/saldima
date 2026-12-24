// SPDX-License-Identifier: AGPL-3.0-only

import type { ProvisionEmail } from "../provision.ts";
import { sendSmtpEmail } from "./smtp.ts";

export interface EmailEnv {
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  FROM_EMAIL?: string;
  /** Test-only stand-in for a real SMTP connection. */
  EMAIL?: ProvisionEmail;
}

/** The SMTP sender this deployment is configured for, if it is. */
export function smtpEmailPort(env: EmailEnv): ProvisionEmail | undefined {
  if (env.EMAIL) return env.EMAIL;
  const host = env.SMTP_HOST;
  const user = env.SMTP_USER;
  const pass = env.SMTP_PASS;
  if (!host || !user || !pass) return undefined;
  const port = Number(env.SMTP_PORT ?? "587");
  const from = env.FROM_EMAIL ?? user;
  return {
    send: (message) => sendSmtpEmail({ host, port, user, pass, from }, message),
  };
}

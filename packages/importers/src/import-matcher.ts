// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Naive-Bayes-style payee/history suggestion for bank-statement import rows,
 * plus per-payee rule matching. Deliberately pure and deterministic: the
 * same row, rules and historical postings always yield the same account.
 */

export interface PayeeRule {
  readonly payee: string;
  readonly accountId: string;
}

export interface PastPosting {
  readonly description: string;
  readonly accountId: string;
}

export type SuggestionSource = "rule" | "history" | "none";

export interface ImportSuggestion {
  readonly accountId: string | null;
  readonly source: SuggestionSource;
  readonly confidence: number;
  readonly matchedPayee?: string | undefined;
}

const STOP_WORDS = new Set(["the", "and", "for", "with", "from", "autopay"]);

/** Case/punctuation-insensitive payee key used by rules and matching. */
export function normalizePayee(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokens(value: string): string[] {
  const key = normalizePayee(value);
  if (!key) return [];
  return key.split(" ").filter((token) => token.length > 2 && !STOP_WORDS.has(token));
}

export function normalizePayeeRules(raw: unknown): PayeeRule[] {
  if (!Array.isArray(raw)) return [];
  const rules: PayeeRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const payee = (item as { payee?: unknown }).payee;
    const accountId = (item as { account_id?: unknown }).account_id;
    if (typeof payee !== "string" || typeof accountId !== "string") continue;
    if (!normalizePayee(payee) || !accountId) continue;
    rules.push({ payee, accountId });
  }
  return rules;
}

/**
 * Suggests an account for one statement row: an exact (normalized) per-payee
 * rule first, then a token-frequency naive Bayes score over the book's past
 * posted transaction descriptions. Returns `none` when there is no evidence
 * instead of guessing a default account.
 */
export function suggestAccountForRow(
  row: {
    readonly payee?: string | undefined;
    readonly memo?: string | undefined;
    readonly category?: string | undefined;
  },
  rules: readonly PayeeRule[],
  history: readonly PastPosting[],
): ImportSuggestion {
  const payeeText = [row.payee ?? "", row.memo ?? "", row.category ?? ""].join(" ");
  const normalized = normalizePayee(payeeText);
  if (!normalized) {
    return { accountId: null, source: "none", confidence: 0 };
  }
  for (const rule of rules) {
    const ruleKey = normalizePayee(rule.payee);
    if (
      ruleKey &&
      (normalized === ruleKey ||
        normalized.startsWith(`${ruleKey} `) ||
        normalized.includes(` ${ruleKey} `) ||
        normalized.endsWith(` ${ruleKey}`))
    ) {
      return {
        accountId: rule.accountId,
        source: "rule",
        confidence: 1,
        matchedPayee: rule.payee,
      };
    }
  }
  const rowTokens = new Set(tokens(payeeText));
  if (rowTokens.size === 0) {
    return { accountId: null, source: "none", confidence: 0 };
  }
  const scores = new Map<string, number>();
  const tokenTotals = new Map<string, number>();
  for (const posting of history) {
    const descTokens = tokens(posting.description);
    if (descTokens.length === 0) continue;
    let overlap = 0;
    for (const token of descTokens) {
      if (rowTokens.has(token)) overlap += 1;
      tokenTotals.set(token, (tokenTotals.get(token) ?? 0) + 1);
    }
    if (overlap === 0) continue;
    // Weight rarer matching tokens higher (naive Bayes/IDF-like), cap the
    // contribution of very long descriptions so one historical string with
    // repeated tokens can't dominate the whole vote.
    let score = 0;
    for (const token of new Set(descTokens)) {
      if (!rowTokens.has(token)) continue;
      const frequency = tokenTotals.get(token) ?? 1;
      score += overlap / descTokens.length / Math.sqrt(frequency);
    }
    scores.set(posting.accountId, (scores.get(posting.accountId) ?? 0) + score);
  }
  let bestAccount: string | null = null;
  let bestScore = 0;
  let totalScore = 0;
  for (const [accountId, score] of scores) {
    totalScore += score;
    if (
      score > bestScore ||
      (score === bestScore && bestAccount !== null && accountId < bestAccount)
    ) {
      bestScore = score;
      bestAccount = accountId;
    }
  }
  if (!bestAccount || bestScore <= 0) {
    return { accountId: null, source: "none", confidence: 0 };
  }
  return {
    accountId: bestAccount,
    source: "history",
    confidence: totalScore > 0 ? Math.min(1, bestScore / totalScore) : 0,
  };
}

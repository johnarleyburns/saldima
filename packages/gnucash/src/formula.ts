// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Safe, exact arithmetic evaluator for GnuCash scheduled-transaction
 * formulas (`debit-formula` / `credit-formula` inside the `sched-xaction`
 * KVP frame). Desktop GnuCash stores a formula string there and evaluates it
 * when an instance posts; this engine supports the arithmetic subset those
 * formulas use in practice -- decimals, unary +/- signs, parentheses, `+`,
 * `-`, `*`, `/`, and integer `^` powers -- with exact rational `Money`
 * throughout (no JavaScript numbers, no `eval`).
 */

import {
  addMoney,
  divideMoney,
  type Money,
  multiplyMoney,
  negateMoney,
  parseDecimal,
} from "./money.ts";

interface Token {
  readonly kind: "number" | "operator" | "left" | "right";
  readonly text: string;
}

function tokenize(formula: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < formula.length) {
    const char = formula[index] as string;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "(") {
      tokens.push({ kind: "left", text: char });
      index += 1;
      continue;
    }
    if (char === ")") {
      tokens.push({ kind: "right", text: char });
      index += 1;
      continue;
    }
    if ("+-*/^".includes(char)) {
      tokens.push({ kind: "operator", text: char });
      index += 1;
      continue;
    }
    if (/\d/.test(char) || char === ".") {
      const match = /^(?:\d+(?:\.\d*)?|\.\d+)/.exec(formula.slice(index));
      if (!match)
        throw new RangeError(`invalid formula near "${formula.slice(index)}"`);
      tokens.push({ kind: "number", text: match[0] });
      index += match[0].length;
      continue;
    }
    throw new RangeError(`unsupported character "${char}" in scheduled formula`);
  }
  return tokens;
}

function powExact(base: Money, exponent: number): Money {
  if (!Number.isInteger(exponent) || exponent < 0) {
    throw new RangeError("formula exponent must be a non-negative whole number");
  }
  let result: Money = { num: 1n, denom: 1n };
  for (let step = 0; step < exponent; step += 1) {
    result = multiplyMoney(result, base);
  }
  return result;
}

/**
 * Evaluates an arithmetic formula to an exact rational amount. Throws a
 * `RangeError` for malformed or unsupported formulas, and for division by
 * zero, rather than silently returning a fallback value.
 */
export function evaluateScheduledFormula(formula: string): Money {
  const tokens = tokenize(formula);
  if (tokens.length === 0) throw new RangeError("empty scheduled formula");
  let position = 0;
  const peek = (): Token | undefined => tokens[position];
  const consume = (): Token => {
    const token = tokens[position];
    if (!token) throw new RangeError("unexpected end of scheduled formula");
    position += 1;
    return token;
  };

  const parseExpression = (): Money => {
    let value = parseTerm();
    for (
      let token = peek();
      token?.kind === "operator" && "+-".includes(token.text);
      token = peek()
    ) {
      consume();
      const right = parseTerm();
      value =
        token.text === "+"
          ? addMoney(value, right)
          : addMoney(value, negateMoney(right));
    }
    return value;
  };

  const parseTerm = (): Money => {
    let value = parsePower();
    for (
      let token = peek();
      token?.kind === "operator" && "*/".includes(token.text);
      token = peek()
    ) {
      consume();
      const right = parsePower();
      value =
        token.text === "*" ? multiplyMoney(value, right) : divideMoney(value, right);
    }
    return value;
  };

  const parsePower = (): Money => {
    const base = parseUnary();
    const token = peek();
    if (token?.kind === "operator" && token.text === "^") {
      consume();
      const exponentValue = parseUnary();
      if (
        exponentValue.denom !== 1n ||
        exponentValue.num > 10000n ||
        exponentValue.num < 0n
      ) {
        throw new RangeError("formula exponent must be a small whole number");
      }
      return powExact(base, Number(exponentValue.num));
    }
    return base;
  };

  const parseUnary = (): Money => {
    const token = peek();
    if (token?.kind === "operator" && (token.text === "+" || token.text === "-")) {
      consume();
      const value = parseUnary();
      return token.text === "-" ? negateMoney(value) : value;
    }
    return parsePrimary();
  };

  const parsePrimary = (): Money => {
    const token = consume();
    if (token.kind === "number") return parseDecimal(token.text);
    if (token.kind === "left") {
      const value = parseExpression();
      const closing = consume();
      if (closing.kind !== "right") {
        throw new RangeError("missing closing parenthesis in scheduled formula");
      }
      return value;
    }
    throw new RangeError(`unexpected token "${token.text}" in scheduled formula`);
  };

  const result = parseExpression();
  if (position !== tokens.length) {
    throw new RangeError(
      `unexpected token "${tokens[position]?.text ?? ""}" in scheduled formula`,
    );
  }
  return result;
}

// SPDX-License-Identifier: AGPL-3.0-only

/**
 * Per-account cumulative-balance checkpoints, so `GncXmlDocument` can
 * answer "this account's balance as of date D" without walking splits.
 *
 * Each account's checkpoints are held in dense parallel typed-array columns
 * (split index, day ordinal, value numerator/denominator and cumulative
 * numerator/denominator) rather than one JS object with two boxed `Money`
 * objects per split. On `gronewald-gl-full.gnucash` this index alone used
 * ~62 MB of heap as objects; the columnar form is about 40 bytes per split
 * (~10 MB for 256,232 splits). The public API and exact rational semantics
 * are unchanged.
 */

import { addMoney, equalsMoney, type Money, money, subtractMoney } from "./money.ts";
import { MoneyVector } from "./money-vector.ts";
import { StringPool } from "./string-pool.ts";
import { Uint32Column } from "./typed-columns.ts";

const INITIAL_CAPACITY = 8;
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

function assertInt64(value: bigint, label: string): void {
  if (value < INT64_MIN || value > INT64_MAX) {
    throw new RangeError(`${label} does not fit in a signed 64-bit integer: ${value}`);
  }
}

export interface BuildEntry {
  readonly accountGuid: string;
  readonly splitIndex: number;
  readonly day: string;
  readonly value: Money;
}

class CheckpointList {
  splitIndices: Uint32Array;
  dayIds: Uint32Array;
  valueNum: BigInt64Array;
  valueDen: BigInt64Array;
  cumulativeNum: BigInt64Array;
  cumulativeDen: BigInt64Array;
  length = 0;

  constructor(capacity = INITIAL_CAPACITY) {
    const size = Math.max(1, capacity);
    this.splitIndices = new Uint32Array(size);
    this.dayIds = new Uint32Array(size);
    this.valueNum = new BigInt64Array(size);
    this.valueDen = new BigInt64Array(size);
    this.cumulativeNum = new BigInt64Array(size);
    this.cumulativeDen = new BigInt64Array(size);
  }

  private ensureCapacity(needed: number): void {
    if (needed <= this.splitIndices.length) return;
    let capacity = this.splitIndices.length;
    while (capacity < needed) capacity *= 2;
    const splitIndices = new Uint32Array(capacity);
    splitIndices.set(this.splitIndices);
    const dayIds = new Uint32Array(capacity);
    dayIds.set(this.dayIds);
    const valueNum = new BigInt64Array(capacity);
    valueNum.set(this.valueNum);
    const valueDen = new BigInt64Array(capacity);
    valueDen.set(this.valueDen);
    const cumulativeNum = new BigInt64Array(capacity);
    cumulativeNum.set(this.cumulativeNum);
    const cumulativeDen = new BigInt64Array(capacity);
    cumulativeDen.set(this.cumulativeDen);
    this.splitIndices = splitIndices;
    this.dayIds = dayIds;
    this.valueNum = valueNum;
    this.valueDen = valueDen;
    this.cumulativeNum = cumulativeNum;
    this.cumulativeDen = cumulativeDen;
  }

  setValueAt(
    index: number,
    splitIndex: number,
    dayId: number,
    value: Money,
    cumulative: Money,
  ): void {
    assertInt64(value.num, "numerator");
    assertInt64(value.denom, "denominator");
    assertInt64(cumulative.num, "numerator");
    assertInt64(cumulative.denom, "denominator");
    this.splitIndices[index] = splitIndex;
    this.dayIds[index] = dayId;
    this.valueNum[index] = value.num;
    this.valueDen[index] = value.denom;
    this.cumulativeNum[index] = cumulative.num;
    this.cumulativeDen[index] = cumulative.denom;
  }

  private valueAt(index: number): Money {
    return money(this.valueNum[index] as bigint, this.valueDen[index] as bigint);
  }

  private cumulativeAt(index: number): Money {
    return money(
      this.cumulativeNum[index] as bigint,
      this.cumulativeDen[index] as bigint,
    );
  }

  private setCumulative(index: number, value: Money): void {
    assertInt64(value.num, "numerator");
    assertInt64(value.denom, "denominator");
    this.cumulativeNum[index] = value.num;
    this.cumulativeDen[index] = value.denom;
  }

  insertAt(position: number, splitIndex: number, dayId: number, value: Money): void {
    const newLength = this.length + 1;
    this.ensureCapacity(newLength);
    if (position < this.length) {
      const count = this.length - position;
      this.splitIndices.copyWithin(position + 1, position, position + count);
      this.dayIds.copyWithin(position + 1, position, position + count);
      this.valueNum.copyWithin(position + 1, position, position + count);
      this.valueDen.copyWithin(position + 1, position, position + count);
      this.cumulativeNum.copyWithin(position + 1, position, position + count);
      this.cumulativeDen.copyWithin(position + 1, position, position + count);
    }
    const prior = position > 0 ? this.cumulativeAt(position - 1) : money(0n);
    const cumulative = addMoney(prior, value);
    this.length = newLength;
    this.setValueAt(position, splitIndex, dayId, value, cumulative);
    for (let index = position + 1; index < this.length; index++) {
      this.setCumulative(index, addMoney(this.cumulativeAt(index), value));
    }
  }

  removeAt(position: number, removedValue: Money): void {
    const count = this.length - position - 1;
    if (count > 0) {
      const start = position + 1;
      this.splitIndices.copyWithin(position, start, start + count);
      this.dayIds.copyWithin(position, start, start + count);
      this.valueNum.copyWithin(position, start, start + count);
      this.valueDen.copyWithin(position, start, start + count);
      this.cumulativeNum.copyWithin(position, start, start + count);
      this.cumulativeDen.copyWithin(position, start, start + count);
    }
    this.length -= 1;
    for (let index = position; index < this.length; index++) {
      this.setCumulative(index, subtractMoney(this.cumulativeAt(index), removedValue));
    }
  }

  adjustValue(position: number, newValue: Money): void {
    const previous = this.valueAt(position);
    const delta = subtractMoney(newValue, previous);
    if (equalsMoney(delta, money(0n))) return;
    this.setValueAt(
      position,
      this.splitIndices[position] as number,
      this.dayIds[position] as number,
      newValue,
      this.cumulativeAt(position),
    );
    for (let index = position; index < this.length; index++) {
      this.setCumulative(index, addMoney(this.cumulativeAt(index), delta));
    }
  }
}

export class AccountBalanceIndex {
  private readonly checkpoints = new Map<string, CheckpointList>();

  constructor(private readonly dayPool: StringPool = new StringPool()) {}

  /**
   * Compact incremental builder used by the streaming XML parser: avoids
   * materializing one `BuildEntry` object (and a boxed `Money`) per split.
   */
  static builder(): {
    add(accountGuid: string, splitIndex: number, day: string, value: Money): void;
    finish(): AccountBalanceIndex;
  } {
    const accountPool = new StringPool();
    const dayPool = new StringPool();
    const dayValues: string[] = [];
    const accountIds = new Uint32Column();
    const dayIds = new Uint32Column();
    const splitIndices = new Uint32Column();
    const values = new MoneyVector();
    const entriesByAccount: number[][] = [];

    return {
      add(accountGuid, splitIndex, day, value) {
        const accountId = accountPool.intern(accountGuid);
        const dayId = dayPool.intern(day);
        if (dayValues.length === dayId) dayValues.push(dayPool.get(dayId));
        const entryIndex = splitIndices.length;
        accountIds.push(accountId);
        dayIds.push(dayId);
        splitIndices.push(splitIndex);
        values.push(value);
        let list = entriesByAccount[accountId];
        if (!list) {
          list = [];
          entriesByAccount[accountId] = list;
        }
        list.push(entryIndex);
      },
      finish() {
        const rankById = new Int32Array(dayValues.length);
        const ids = dayValues.map((_, id) => id);
        ids.sort((a, b) => {
          const left = dayValues[a] as string;
          const right = dayValues[b] as string;
          return left < right ? -1 : left > right ? 1 : 0;
        });
        for (let rank = 0; rank < ids.length; rank++) {
          rankById[ids[rank] as number] = rank;
        }
        const index = new AccountBalanceIndex(dayPool);
        for (let accountId = 0; accountId < entriesByAccount.length; accountId++) {
          const list = entriesByAccount[accountId];
          if (!list || list.length === 0) continue;
          list.sort(
            (a, b) =>
              (rankById[dayIds.get(a) as number] as number) -
              (rankById[dayIds.get(b) as number] as number),
          );
          const compact = new CheckpointList(list.length);
          compact.length = list.length;
          let cumulative = money(0n);
          for (let i = 0; i < list.length; i++) {
            const entry = list[i] as number;
            const value = values.get(entry);
            cumulative = addMoney(cumulative, value);
            compact.setValueAt(
              i,
              splitIndices.get(entry),
              dayIds.get(entry),
              value,
              cumulative,
            );
          }
          index.checkpoints.set(accountPool.get(accountId), compact);
        }
        return index;
      },
    };
  }

  static build(entries: Iterable<BuildEntry>): AccountBalanceIndex {
    const index = new AccountBalanceIndex();
    const byAccount = new Map<string, BuildEntry[]>();
    for (const entry of entries) {
      const list = byAccount.get(entry.accountGuid);
      if (list) list.push(entry);
      else byAccount.set(entry.accountGuid, [entry]);
    }
    for (const [accountGuid, list] of byAccount) {
      list.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
      const compact = new CheckpointList(list.length);
      compact.length = list.length;
      let cumulative = money(0n);
      for (let i = 0; i < list.length; i++) {
        const entry = list[i] as BuildEntry;
        cumulative = addMoney(cumulative, entry.value);
        compact.setValueAt(
          i,
          entry.splitIndex,
          index.dayPool.intern(entry.day),
          entry.value,
          cumulative,
        );
      }
      index.checkpoints.set(accountGuid, compact);
    }
    return index;
  }

  recordSplit(
    accountGuid: string,
    splitIndex: number,
    day: string,
    value: Money,
  ): void {
    const dayId = this.dayPool.intern(day);
    let list = this.checkpoints.get(accountGuid);
    if (!list) {
      list = new CheckpointList();
      this.checkpoints.set(accountGuid, list);
    }
    // Insert after every existing same-day-or-earlier checkpoint.
    let low = 0;
    let high = list.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      const existingDay = this.dayPool.get(list.dayIds[mid] as number);
      if (existingDay <= day) low = mid + 1;
      else high = mid;
    }
    list.insertAt(low, splitIndex, dayId, value);
  }

  removeSplit(accountGuid: string, splitIndex: number): void {
    const list = this.checkpoints.get(accountGuid);
    let position = -1;
    if (list) {
      for (let i = 0; i < list.length; i++) {
        if (list.splitIndices[i] === splitIndex) {
          position = i;
          break;
        }
      }
    }
    if (!list || position < 0) {
      throw new RangeError(
        `unknown split index ${splitIndex} for account ${accountGuid}`,
      );
    }
    const removed = money(
      list.valueNum[position] as bigint,
      list.valueDen[position] as bigint,
    );
    list.removeAt(position, removed);
  }

  adjustSplitValue(accountGuid: string, splitIndex: number, newValue: Money): void {
    const list = this.checkpoints.get(accountGuid);
    let position = -1;
    if (list) {
      for (let i = 0; i < list.length; i++) {
        if (list.splitIndices[i] === splitIndex) {
          position = i;
          break;
        }
      }
    }
    if (!list || position < 0) {
      throw new RangeError(
        `unknown split index ${splitIndex} for account ${accountGuid}`,
      );
    }
    list.adjustValue(position, newValue);
  }

  balanceAsOf(accountGuid: string, asOf?: string): Money {
    const list = this.checkpoints.get(accountGuid);
    if (!list || list.length === 0) return money(0n);
    if (asOf === undefined) {
      return money(
        list.cumulativeNum[list.length - 1] as bigint,
        list.cumulativeDen[list.length - 1] as bigint,
      );
    }
    const day = asOf.slice(0, 10);
    let low = 0;
    let high = list.length - 1;
    let result = -1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const existingDay = this.dayPool.get(list.dayIds[mid] as number);
      if (existingDay <= day) {
        result = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    if (result === -1) return money(0n);
    return money(
      list.cumulativeNum[result] as bigint,
      list.cumulativeDen[result] as bigint,
    );
  }
}

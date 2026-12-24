<!-- SPDX-License-Identifier: AGPL-3.0-only -->

# MCP contract, version 1

`contract/tools.v1.json` is the source of truth: full JSON Schemas (draft 2020-12), annotations and a valid example for each tool. This page is the readable index. `?` marks an optional field.

## Conventions

- Transport: Streamable HTTP, `POST https://mcp.saldima.com/mcp`, JSON-RPC 2.0, one JSON response. The app sends protocol version `2025-11-25`, calls `initialize` once per launch and then `tools/call`.
- Results: read `result.structuredContent`. The text block carries the same JSON for older clients.
- Errors: `result.isError` is true and `structuredContent.error` is `{code, message, retryable}`. A JSON-RPC `error` means a bug or an unknown tool, not something to show.
- Money: decimal strings, raw GnuCash sign. Dates: `YYYY-MM-DD`. Instants: ISO 8601 UTC. Ids: 32 hex characters.
- Clients ignore fields they do not know. Servers never remove or retype one.

## Error codes

| Code                         | Meaning                                                     | Retry |
| ---------------------------- | ----------------------------------------------------------- | ----- |
| `invalid_argument`           | Input failed validation                                     | no    |
| `not_found`                  | Unknown or deleted id                                       | no    |
| `conflict`                   | State does not allow it, such as a receipt already attached | no    |
| `rate_limited`               | Too many calls                                              | later |
| `too_large`                  | Image over 4 MiB                                            | no    |
| `subscription_required`      | No access; show Subscribe                                   | no    |
| `app_only`                   | App tool called by another client                           | no    |
| `bank_unreachable`           | SimpleFIN did not answer                                    | yes   |
| `bank_token_used`            | Setup token already claimed or invalid                      | no    |
| `purchase_not_found`         | Apple does not know that transaction                        | yes   |
| `purchase_belongs_elsewhere` | Another Saldima account uses that subscription              | no    |
| `apple_unreachable`          | App Store API did not answer                                | yes   |
| `internal`                   | Anything else; details only in the log                      | yes   |

## Public tools

Seen by ChatGPT, Claude and the app.

| Tool                               | Phase | Input                                      | Output                                                                                                    | Kind           |
| ---------------------------------- | ----- | ------------------------------------------ | --------------------------------------------------------------------------------------------------------- | -------------- |
| `get_overview`                     | W3    | none                                       | `contract_version`, `book`, `as_of`, `generated_at`, `totals`, `summary`, `accounts`, `bank`, `freshness` | read           |
| `get_account_activity`             | W3    | `account_id`, `limit`?, `cursor`?          | `account_id`, `currency`, `balance`, `credit_normal`, `entries`, `next_cursor`                            | read           |
| `search_transactions`              | I3    | `query`?, `has_doc_link`?, `limit`?        | `transactions`                                                                                            | read, existing |
| `get_transaction`                  | W3    | `transaction_id`                           | `transaction`                                                                                             | read, existing |
| `list_bank_links`                  | W2    | none                                       | `links`                                                                                                   | read           |
| `sync_bank_links`                  | W2    | `link_ids`?                                | `results`, `pending`                                                                                      | write          |
| `list_pending_bank_transactions`   | W2    | `link_id`?, `status`?, `limit`?, `cursor`? | `items`, `total`, `next_cursor`                                                                           | read           |
| `commit_pending_bank_transactions` | W2    | `items`, `dry_run`?                        | `results`, `pending`, `dry_run`                                                                           | write          |
| `get_receipt`                      | W3    | `transaction_id`                           | `transaction_id`, `mime_type`, `size_bytes`                                                               | read           |

## App-only tools

Listed and callable only for client `saldima-ios`. "Works unpaid" means it skips the subscription check.

| Tool                        | Phase | Input                                                                                                                | Output                                                                                                | Kind                      |
| --------------------------- | ----- | -------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------- |
| `create_receipt`            | W3    | `idempotency_key`, `image`?, `date`, `description`, `amount`, `expense_account_id`, `payment_account_id`, `dry_run`? | `transaction_id`, `possible_matches`, `dry_run`                                                       | write                     |
| `attach_receipt`            | W3    | `idempotency_key`, `transaction_id`, `image`, `replace`?                                                             | `transaction_id`, `replaced`                                                                          | write                     |
| `claim_simplefin_token`     | W3    | `setup_token`                                                                                                        | `connection_id`, `bank_accounts`, `eligible_accounts`                                                 | write                     |
| `create_bank_link`          | W3    | `connection_id`, `simplefin_account_id`, `account_id`                                                                | `link_id`                                                                                             | write                     |
| `delete_bank_link`          | W3    | `link_id`                                                                                                            | `deleted`, `discarded_pending`                                                                        | destructive               |
| `get_subscription`          | W6    | none                                                                                                                 | `access`, `source`, `status`, `renews_at`, `will_renew`, `manage`, `app_account_token`, `product_ids` | read, works unpaid        |
| `redeem_app_store_purchase` | W6    | `transaction_id`                                                                                                     | `access`, `source`, `status`, `renews_at`, `will_renew`, `manage`, `app_account_token`, `product_ids` | write, works unpaid       |
| `create_export_link`        | W7    | none                                                                                                                 | `url`, `expires_at`, `filename`                                                                       | read, works unpaid        |
| `delete_saldima_account`    | W7    | `confirm`                                                                                                            | `purge_after`, `apple_subscription_active`                                                            | destructive, works unpaid |

## What each tool does

- **`get_overview`**: One-call home view: every visible account with its balance, net worth, and how many bank transactions are waiting for review.
- **`get_account_activity`**: One account's transactions, newest first, with a running balance after each and a cursor for older ones.
- **`search_transactions`**: EXISTING tool. The Receipts tab asks for transactions with a linked file.
- **`get_transaction`**: EXISTING tool. Its output shape is frozen as it is today; only structuredContent and this outputSchema are added.
- **`list_bank_links`**: Linked bank accounts, when each last synced, and how many of its transactions await review.
- **`sync_bank_links`**: Fetches new transactions from the linked banks (read-only at the bank) and queues them for review. Posts nothing to the book and moves no money.
- **`list_pending_bank_transactions`**: Bank transactions waiting for review, each with a suggested category and any transaction already in the book that looks like the same one.
- **`commit_pending_bank_transactions`**: Records reviewed bank transactions: import posts one, match ties it to a transaction already in the book, skip hides it, restore brings a skipped one back. All items succeed or none do.
- **`get_receipt`**: The receipt image attached to a transaction. The image itself is returned as an MCP image content block.
- **`create_receipt`**: Posts an expense and attaches its receipt photo in one step. With dry_run, posts nothing and returns transactions that may already record this purchase.
- **`attach_receipt`**: Attaches a receipt photo to a transaction that is already in the book.
- **`claim_simplefin_token`**: Exchanges a one-time SimpleFIN setup token for a connection and lists the bank accounts it covers.
- **`create_bank_link`**: Links one bank account from a claimed connection to a BANK account in the book.
- **`delete_bank_link`**: Stops syncing one bank account. Imported transactions stay in the book.
- **`get_subscription`**: Whether this account has access, who bills it, and the token StoreKit must send with a purchase.
- **`redeem_app_store_purchase`**: Checks an App Store transaction with Apple and unlocks the account.
- **`create_export_link`**: A single-use link, valid for five minutes, that downloads the current book as a .gnucash file.
- **`delete_saldima_account`**: Locks the whole account now and permanently deletes it after seven days.

## Example: reviewing two transactions

```json
{
  "method": "tools/call",
  "params": {
    "name": "commit_pending_bank_transactions",
    "arguments": {
      "items": [
        {
          "id": "c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1",
          "action": "import",
          "account_id": "77777777777777777777777777777777"
        },
        {
          "id": "c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2",
          "action": "match",
          "transaction_id": "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"
        }
      ]
    }
  }
}
```

```json
{
  "structuredContent": {
    "results": [
      {
        "id": "c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1",
        "status": "imported",
        "transaction_id": "f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1f1"
      },
      {
        "id": "c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2c2",
        "status": "matched",
        "transaction_id": "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"
      }
    ],
    "pending": 1,
    "dry_run": false
  }
}
```

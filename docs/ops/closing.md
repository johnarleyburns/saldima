<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# The hosted service is closed

The owner closed saldima.com and the MCP connector on 2026-12-24, after downloading his books.

## What is off

`SITE_CLOSED` is `on` in the production part of `wrangler.jsonc`. The Worker answers every host itself:

| Asked for                     | Answer                                       |
| ----------------------------- | -------------------------------------------- |
| `/` and `/privacy`            | A short page that says it is closed          |
| `/health`                     | Healthy, so that a deploy is not rolled back |
| MCP, `/api/`, `/.well-known/` | 410 with a JSON error                        |
| Anything else                 | 410 with the same short page                 |

The nightly backup, the monthly archive and the deletion follow-ups do not run either.

## What is still there

Nothing was deleted: the books and their last 30 versions, receipts and uploaded statements in R2, the
monthly archive, and accounts, bank links and settings in the Durable Objects. Copies in the daily
backup bucket expire by themselves after 30 days, and no new ones are made.

A downloaded `.gnucash` file does not contain receipt photos or uploaded statement files. They exist
only in this storage.

## Opening it again

Remove the `SITE_CLOSED` line and merge. Everything is as it was.

## Deleting for good

Only on the owner's explicit word, because it cannot be undone. It covers three R2 buckets, the KV
namespace, both Durable Object classes, the Worker, its routes and its secrets. Also his to do: end
the SimpleFIN connections, the Stripe products and webhook, and the ChatGPT and Claude connectors.

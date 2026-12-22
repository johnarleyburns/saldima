<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Can Saldima add GnuCash Scheme/Guile custom reports?

Investigated: 2026-12-20, against desktop GnuCash 5.x's report architecture
(read for behaviour only; no GnuCash or Guile code was copied or linked).

## What a GnuCash Scheme report actually is

A desktop GnuCash custom report is a Guile Scheme module loaded into the
GnuCash application process. It is not a declarative report template:

- It calls GnuCash's Guile bindings (`gnc:define-report`, option/register APIs,
  `gnc:html-document`, account/split/commodity/price query functions, engine
  functions exposed through SWIG, and arbitrary Guile libraries).
- It runs inside GnuCash's own Guile runtime with access to the in-process
  engine, filesystem and (in some setups) network/environment. Report scripts
  are trusted user code, in the same way a GnuCash extension is.
- GnuCash discovers user reports from `.scm` files (for example its
  `saved-reports-2.8` configuration and user report directories). Their output
  is HTML/SXML rendered by the GnuCash report framework; PDFs are produced by
  printing that HTML.
- The API surface is large and version-sensitive. GnuCash's standard reports
  themselves are Scheme code (GPL-2.0-or-later), and a custom report is
  normally expected to run inside GnuCash's Guile environment, not a generic
  Scheme interpreter.

## Options considered

### 1. Embed a Scheme/Guile interpreter in the Saldima Worker/Book DO

**Feasible as an interpreter, not as GnuCash custom-report compatibility.**
Guile itself is GPL and cannot be linked, vendored or imported under Saldima's
AGPL/third-party-license policy. A permissively licensed JS Scheme interpreter
exists, but it would not provide the GnuCash Guile API, engine objects,
HTML/SXML report framework, option registration or standard report helpers —
so ordinary GnuCash `.scm` reports would mostly fail, and we would be
advertising a compatibility we do not have.

Even for a Saldima-specific Scheme dialect, running untrusted scripts inside a
Durable Object is a poor fit: one DO holds a tenant's decrypted book; arbitrary
code could read all of it, attempt exfiltration, spin CPU/memory, or interfere
with request state. Workers/Durable Objects have no process-level isolation
between tenant data and script execution, a 128 MB memory ceiling, CPU/wall-time
limits and no filesystem/process sandbox matching desktop GnuCash. We would
have to build a restricted interpreter, capability wall, timeout/abort loop
(JS cannot always interrupt a tight synchronous loop), and a whole report API
surface just to run scripts that are not real GnuCash reports.

**Impact:** high engineering cost, new security review and attack surface,
license conflict for Guile, misleading compatibility, no reuse of the existing
TypeScript report engine, and added operational risk for every tenant.

### 2. Run desktop GnuCash/report renderer in a separate isolated container

Cloudflare Containers could run a separate process with GnuCash/GnuCash CLI
(or a purpose-built Guile runner) to render user `.scm` reports. This is the
only path that could execute real GnuCash reports, and it stays outside the
Worker's linked code (GPL stays in a separate program). It is still a large
product change:

- We would have to export the tenant's decrypted `.gnucash` book from the Book
  DO to a container and run GnuCash against it. That temporarily places
  plaintext book data outside the DO/R2 envelope and requires a new trust
  boundary, cleanup/erasure guarantees and audit story.
- Arbitrary user Scheme is arbitrary execution: container sandboxing, egress
  blocking, resource quotas, per-tenant isolation, cold-start cost and a
  security policy for what a report script may read/write.
- GnuCash version drift: reports depend on the GnuCash version's Scheme API.
  Supporting "any custom report" means supporting a matrix of GnuCash
  versions, container images and report failures.
- Async latency/cost: report requests become container jobs rather than
  in-request TypeScript; Workers/DO memory and streaming constraints mean
  upload/download/queue plumbing, and the app's zero-third-party-script/CSP
  model still should not blindly inject arbitrary report HTML into signed-in
  pages.
- No write-path support: GnuCash reports are read-only views, and custom
  reports would still not give APIs for Saldima's web/MCP write flows.

**Impact:** possible as a paid/opt-in integration later, but it is effectively
a new product surface and security domain (external compute, plaintext
hand-off, untrusted code), not a small feature. It would need explicit owner
approval, a threat model, cost limits and a compatibility/support policy.

### 3. Re-implement a declarative report builder / interpreter instead

We already ship the practical user needs: saved report configurations, monthly
multicolumn reports, custom date/account/currency options, CSV/Excel/TXF
exports, a general-ledger CSV/Excel export, and read-only backup/exports. A
declarative report configuration can be stored in the book's metadata and
rendered by our TypeScript engine without executing code. That is safe,
testable, works in workerd, and keeps exports open (`.gnucash`, SQLite, CSV,
Excel, TXF). It is not source-compatible with GnuCash `.scm` files, and we
should say so plainly.

## Recommendation

Keep **custom Scheme/Guile reports out of scope** for the hosted Worker
product and the universal MCP connector. Do not add a Scheme interpreter to the
Book DO or Workers runtime. If real GnuCash report compatibility becomes an
explicit owner priority later, evaluate option 2 as a separate, opt-in,
isolated container service with its own threat model, license review, cost cap
and disclosure — never as code loaded into the tenant DO — and in the meantime
keep improving declarative saved/multicolumn reports and open downloads.

This matches the current parity matrix: Saldima ships built-in GnuCash
workflows (with partial areas recorded in `docs/plans/gnucash-parity.md`),
including SQLite export/import, business objects, lots and
payments, aging, budgets, scheduled transactions, securities/portfolio,
online quote fetching, Book Options company details and built-in invoice/bill
print layouts, account Income Tax Info fields and Opening Balance helper, the
Advanced Portfolio/Investment Lots/IFRS Cost Basis/Price Scatter/Balance
Forecast/Transaction Breakdown reports, and the core report suite), and the
only deliberate product non-goals remain custom Scheme reports and online
banking beyond SimpleFIN.

_Re-confirmed during the 2026-12-22 release parity audit: the recommendation
above is unchanged. An in-Worker Scheme interpreter cannot run real GnuCash
Guile reports (`gnc:define-report`, engine SWIG bindings, SXML/HTML report
framework) without a new isolated container service and security/trust review,
so custom Scheme reports remain out of scope for this release._

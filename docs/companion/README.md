<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Saldima companion: start here

Design and plan for the iPhone companion app and the MCP work behind it.

**Order: finish `PLAN-WEB.md`, close gate G-WEB, then do `PLAN-IOS.md`.**

1. J reads `OWNER-TASKS.md`, changes any default, and opens `mockups/index.html`.
2. Commit this folder in each repo as its own small PR.
3. Start OpenCode in `~/github/saldima` with the first prompt below.

These documents are the same in both repos, except the plan. The copy in `saldima` is the
original. Change it there first.

## Prompts for OpenCode

OpenCode reads `CLAUDE.md` when a repo has no `AGENTS.md`. Neither repo has one; do not add
one, because it would hide `CLAUDE.md`.

**Web, each session**

> Read CLAUDE.md, docs/companion/SPEC.md, docs/companion/MCP-CONTRACT.md and
> docs/companion/PLAN-WEB.md. Find the first unticked item. Tell me in three lines what you
> will change and which test will fail first. Then do that one item by the plan's rules: failing
> test, smallest change, all gates, PR with auto-merge, wait for the production deploy and
> health check. Then continue with the next item. Stop at the end of the phase, at an owner
> task that blocks you, or if anything contradicts the plan.

**iOS, each session (only after G-WEB)**

> Read CLAUDE.md, docs/companion/SPEC.md, docs/companion/MCP-CONTRACT.md and
> docs/companion/PLAN-IOS.md. Confirm fixtures/companion/contract.json exists on
> main in johnarleyburns/saldima; if not, stop. Do the first unticked item by the plan's rules. You are on
> Linux: test packages in Docker and use the apple CI job to compile the app. Do not auto-merge
> a HOLD item. Stop at the end of the phase and list what I should check on my phone.

**Phase review, in a fresh session**

> Review phase W2 (change as needed) as a sceptic. Read the spec section and the merged diffs.
> For each acceptance test in the plan, find the real test and say whether it would fail if the
> feature were broken. List gaps only. Change nothing.

Use the review prompt after W2, W4, W5, W6 and W7. Those phases handle money records, sign-in,
payment and deletion.

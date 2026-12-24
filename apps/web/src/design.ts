// SPDX-License-Identifier: AGPL-3.0-only

/**
 * One stylesheet for every server-rendered page. It mirrors the iOS design
 * language: indigo accent, rounded cards, colour-coded account types, a
 * translucent app bar and light/dark support. No external fonts or CDNs.
 */
export const designCss = `
:root {
  --accent: #4f46e5;
  --accent-strong: #4338ca;
  --accent-soft: color-mix(in srgb, var(--accent) 12%, transparent);
  --bg: #f6f6fb;
  --panel: #ffffff;
  --text: #17171d;
  --muted: #5d5d6b;
  --border: rgba(23, 23, 29, 0.10);
  --shadow: 0 10px 30px rgba(24, 24, 40, 0.08);
  --radius: 16px;
  color-scheme: light dark;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
  font-synthesis: none;
}
@media (prefers-color-scheme: dark) {
  :root {
    --accent: #7c86ff;
    --accent-strong: #9aa2ff;
    --accent-soft: color-mix(in srgb, var(--accent) 22%, transparent);
    --bg: #0e0f14;
    --panel: #171923;
    --text: #f2f2f7;
    --muted: #a5a5b4;
    --border: rgba(255, 255, 255, 0.12);
    --shadow: 0 12px 34px rgba(0, 0, 0, 0.45);
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  background:
    radial-gradient(60rem 40rem at 110% -10%, color-mix(in srgb, var(--accent) 14%, transparent), transparent 60%),
    radial-gradient(50rem 30rem at -10% 0%, color-mix(in srgb, #22d3ee 10%, transparent), transparent 55%),
    var(--bg);
  color: var(--text);
  line-height: 1.55;
  /*
   * A single unbroken long token in running text (the Settings page's own
   * "Book <64-char tenantId hash>" and the setup page's "Create the owner
   * account for <tenantId>." -- real SHA-256 hex, not space-separated) has
   * no break opportunity, so a narrow phone viewport can't wrap it. Without
   * this, the browser widens the layout viewport to fit that one word
   * (measured: 542px on a 412px-wide device) while the visual viewport
   * stays at the real device width, and scales the whole page down to
   * compensate -- not just a visual nuisance: it desyncs every subsequent
   * coordinate a tap (real or Playwright's) resolves against, so taps land
   * on the wrong element anywhere below the overflowing text (this is what
   * made the password-change form intercept clicks meant for Sign out,
   * nowhere near either visually). overflow-wrap (inherited) is the
   * systemic fix -- any future long, unbroken identifier shown as plain
   * text anywhere in the app gets the same protection the code selector's
   * own overflow-wrap: anywhere below already gives code blocks, instead
   * of each page having to remember to wrap its own IDs.
   */
  overflow-wrap: anywhere;
}
main { width: min(64rem, 100% - 2.5rem); margin: 0 auto; padding: 2rem 0 5rem; }
main.narrow { width: min(28rem, 100% - 2.5rem); }
h1 { font-size: clamp(1.9rem, 4vw, 2.6rem); line-height: 1.15; letter-spacing: -0.02em; margin: 0 0 .4rem; }
h2 { font-size: 1.2rem; margin: 2rem 0 .75rem; letter-spacing: -0.01em; }
p { margin: .4rem 0 1rem; }
a { color: var(--accent-strong); }
.muted { color: var(--muted); font-size: .92rem; }
.brand { display: inline-flex; align-items: center; gap: .55rem; font-weight: 700; letter-spacing: -0.01em; color: var(--text); text-decoration: none; }
.brand::before {
  content: ""; width: 1.5rem; height: 1.5rem; border-radius: .55rem;
  background: linear-gradient(135deg, var(--accent), #22d3ee);
  box-shadow: 0 4px 14px color-mix(in srgb, var(--accent) 40%, transparent);
}
.appbar {
  position: sticky; top: 0; z-index: 10;
  display: flex; align-items: center; justify-content: space-between; gap: 1rem;
  padding: .8rem 1.2rem; margin: 0 auto 1.6rem; width: min(64rem, 100% - 1.5rem);
  background: color-mix(in srgb, var(--panel) 78%, transparent);
  border: 1px solid var(--border); border-radius: 999px; box-shadow: var(--shadow);
  backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
}
.nav-toggle-checkbox { position: absolute; opacity: 0; width: 1px; height: 1px; }
.nav-toggle-label {
  cursor: pointer; display: inline-flex; align-items: center; gap: .4rem;
  min-height: 2.5rem; padding: 0 1rem; border-radius: 999px; font-weight: 600; user-select: none;
}
.nav-toggle-label::before { content: "☰"; }
.nav-toggle-checkbox:checked ~ .nav-toggle-label::before { content: "✕"; }
.nav-toggle-checkbox:focus-visible ~ .nav-toggle-label { outline: 3px solid var(--accent-soft); }
.nav-panel {
  display: none; flex-direction: column; gap: .15rem;
  position: absolute; right: 0; top: calc(100% + .6rem); min-width: 12rem;
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius);
  padding: .5rem; box-shadow: var(--shadow); z-index: 20;
}
.nav-toggle-checkbox:checked ~ .nav-panel { display: flex; }
.appbar nav a, .nav-ai-link {
  display: inline-flex; align-items: center; min-height: 2.5rem; padding: 0 .9rem;
  border-radius: 10px; color: var(--text); text-decoration: none; font-weight: 550;
}
.appbar nav a:hover, .appbar nav a[aria-current="page"], .nav-ai-link:hover {
  background: var(--accent-soft); color: var(--accent-strong);
}
.nav-ai-link {
  width: auto; margin-top: 0; background: none; border: 0; box-shadow: none;
  font: inherit; cursor: pointer; justify-content: flex-start;
}
.nav-group { margin: 0; }
.nav-group > summary {
  list-style: none; display: inline-flex; align-items: center; gap: .3rem;
  min-height: 2.5rem; padding: 0 .9rem; border-radius: 10px; cursor: pointer;
  font-weight: 550; user-select: none;
}
.nav-group > summary::-webkit-details-marker { display: none; }
.nav-group > summary::after { content: "▾"; font-size: .75em; color: var(--muted); }
.nav-group[open] > summary::after { content: "▴"; }
.nav-group > summary:hover { background: var(--accent-soft); color: var(--accent-strong); }
.nav-group-items .nav-ai-link {
  max-width: 14rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.nav-group-items .nav-ai-link { display: block; line-height: 2.5rem; text-align: left; }
.freshness { display: flex; flex-wrap: wrap; gap: 0 1rem; font-size: .85rem; }
.nav-open-book { color: var(--accent-strong); cursor: default; }
.nav-open-book::before { content: "✓"; margin-right: .4rem; }
.nav-group-items {
  display: flex; flex-direction: column; gap: .1rem; padding: .3rem 0 .3rem 1.3rem;
}
/*
 * The hierarchical nav (Books, 5 disclosure groups incl. "Connect AI", Help)
 * needs ~1030px of real viewport width before it fits the appbar on one
 * row in both desktop-chromium and desktop-firefox (measured: wraps to two
 * cramped rows at 1020px in Chromium and 1030px in Firefox, inside what
 * this breakpoint used to call "desktop"). 72rem (1152px) keeps a real
 * margin above that measured fit point -- rather than matching it exactly
 * and risking the same silent-wrap regression the next time a nav item is
 * added -- so there is no viewport width where "desktop mode" is active
 * but the row still wraps. flex-wrap: nowrap below makes that a guarantee
 * instead of a hope: if a future nav addition ever doesn't fit here, it
 * overflows visibly (easy to spot in review) instead of silently folding
 * into the cramped, ambiguous two-row state this was fixing.
 */
@media (min-width: 72rem) {
  .nav-toggle-label { display: none; }
  .nav-panel {
    display: flex !important; flex-direction: row; flex-wrap: nowrap; gap: .35rem;
    position: static; min-width: 0; background: none; border: 0; box-shadow: none; padding: 0;
  }
  .appbar nav a, .nav-ai-link { border-radius: 999px; }
  .nav-group { position: relative; }
  .nav-group-items {
    position: absolute; top: calc(100% + .4rem); left: 0; min-width: 11rem;
    flex-direction: column; gap: .15rem; padding: .5rem;
    background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius);
    box-shadow: var(--shadow); z-index: 25;
  }
}
.ai-popover {
  max-width: 28rem; width: min(28rem, 100% - 2rem); margin: auto;
  border: 1px solid var(--border); border-radius: var(--radius);
  background: var(--panel); color: var(--text); box-shadow: var(--shadow);
  padding: 1.25rem 1.4rem;
}
.ai-popover::backdrop { background: rgba(10, 10, 20, .55); }
.ai-popover h2 { margin-top: 0; }
.ai-popover ol { padding-left: 1.2rem; }
.ai-popover li { margin: .35rem 0; }
.ai-popover code { margin: .3rem 0; }
.ai-popover button { margin-top: 1rem; }
.card {
  background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius);
  padding: 1.25rem 1.35rem; box-shadow: var(--shadow);
}
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: 1rem; }
/*
 * A .grid card whose content is prose, not a short link list (the Reports
 * hub's Export card and its paragraph on QuickBooks importers): spans the
 * whole row instead of wrapping that paragraph into a tall 15rem column on
 * desktop. No effect on mobile, where .grid is already one column.
 */
.grid > .card-wide { grid-column: 1 / -1; }
.summary { display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: .9rem; margin: 1.25rem 0 1.5rem; }
.stat { border-radius: var(--radius); padding: 1rem 1.1rem; color: white; box-shadow: var(--shadow); }
.stat .label { font-size: .8rem; font-weight: 600; opacity: .85; text-transform: uppercase; letter-spacing: .06em; }
.stat .value { font-size: 1.6rem; font-weight: 650; font-variant-numeric: tabular-nums; }
.stat.accent { background: linear-gradient(135deg, var(--accent), color-mix(in srgb, var(--accent) 55%, #22d3ee)); }
.stat.green { background: linear-gradient(135deg, #0f9d76, #34d399); }
.stat.blue { background: linear-gradient(135deg, #2563eb, #60a5fa); }
.hero { padding: 3.5rem 0 2rem; }
.hero .lede { font-size: 1.1rem; color: var(--muted); max-width: 38rem; }
.cta {
  display: inline-flex; align-items: center; justify-content: center; gap: .5rem;
  min-height: 2.9rem; padding: 0 1.4rem; margin-right: .6rem; margin-top: .6rem;
  border-radius: 999px; background: linear-gradient(135deg, var(--accent), var(--accent-strong));
  color: white; font-weight: 650; text-decoration: none; border: 0;
  box-shadow: 0 8px 24px color-mix(in srgb, var(--accent) 35%, transparent);
}
.cta.secondary { background: transparent; color: var(--text); border: 1px solid var(--border); box-shadow: none; }
label { display: block; margin-top: 1rem; font-weight: 600; font-size: .92rem; }
input, select, textarea {
  width: 100%; min-height: 2.9rem; margin-top: .35rem; padding: .6rem .8rem;
  font: inherit; color: inherit; background: var(--panel);
  border: 1px solid var(--border); border-radius: 12px;
}
/*
 * Checkboxes and radios opt out of the text-input sizing above (width:
 * 100%, min-height: 2.9rem): with it, every "<label><input type=checkbox>
 * Text</label>" in the app (Edit account's Hidden/Placeholder, Reconcile's
 * cleared rows, Schedule C's Qualified Joint Venture toggle, scheduled
 * transactions' Post automatically/Enabled, the bank import's duplicates
 * option) rendered as a large empty square centred on its own line with the
 * label text pushed onto the line below. Now the box sits inline at the start of its
 * label, aligned with its first line of text, on every viewport. :where()
 * keeps this at plain-element specificity so a component class (e.g. the
 * visually hidden .nav-toggle-checkbox) still wins.
 */
input:where([type="checkbox"], [type="radio"]) {
  width: 1.15rem; height: 1.15rem; min-height: 0; margin: 0; padding: 0;
  flex: none; accent-color: var(--accent);
}
label:has(> input:where([type="checkbox"], [type="radio"])) {
  display: flex; align-items: flex-start; gap: .6rem; font-weight: 550; cursor: pointer;
}
/* Optically centred on the label's first line (a long label may wrap). */
label > input:where([type="checkbox"], [type="radio"]) { margin-top: .2rem; }
.journal li > label { margin-top: 0; }
input:focus, select:focus, textarea:focus {
  outline: 3px solid var(--accent-soft); border-color: var(--accent);
}
/*
 * text-decoration: none -- .button is applied to plenty of <a> elements
 * (report period presets and Summary/Detailed toggles, the Accounts
 * toolbar, Add client/vendor/receipt, New invoice/bill, Reconcile, Clear,
 * Cancel), which otherwise kept the browser's default link underline and
 * read as underlined link text inside a button rather than a button.
 */
button, .button {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 2.9rem; padding: 0 1.1rem; margin-top: 1.2rem; width: 100%;
  font: inherit; font-weight: 650; color: white; cursor: pointer; text-decoration: none;
  background: linear-gradient(135deg, var(--accent), var(--accent-strong));
  border: 0; border-radius: 12px;
  box-shadow: 0 8px 22px color-mix(in srgb, var(--accent) 30%, transparent);
}
button.secondary, .button.secondary {
  background: color-mix(in srgb, var(--accent) 7%, var(--panel));
  color: var(--text);
  border: 1px solid color-mix(in srgb, var(--accent) 38%, var(--border));
  box-shadow: none;
}
button.secondary:hover, .button.secondary:hover {
  background: var(--accent-soft); color: var(--accent-strong); border-color: var(--accent);
}
button.danger, .danger { background: #b91c1c; box-shadow: none; }
/*
 * An inline action row for several related buttons that belong side by
 * side (Accounts' Back/Add account/Import/Export/Sync-all, Invoices' New
 * invoice/Clients, Bills' New bill/Vendors, Reconcile's Update/Finish,
 * Audit's Search/Clear, the MCP consent screen's Approve/Deny). button,
 * .button above default to width: 100% because most buttons on this
 * site are a single submit under a form (login, signup, "Rename
 * company"), where full width is correct -- a toolbar group opts out of
 * that default instead of every page fighting it with inline styles.
 * Mobile keeps each action a full-width, easy-to-tap row (unchanged from
 * today); the desktop breakpoint below switches to one inline row once
 * there is real room for it, matching how a real toolbar reads.
 */
.actions { display: flex; flex-direction: column; gap: .6rem; margin: 1.2rem 0; }
.actions > form { display: contents; }
.actions > a, .actions > button, .actions > .button, .actions > form > button {
  margin: 0;
}
@media (min-width: 48rem) {
  .actions { flex-direction: row; flex-wrap: wrap; align-items: center; }
  .actions > a, .actions > button, .actions > .button, .actions > form > button {
    width: auto;
  }
}
/*
 * A simple task form -- a handful of stacked label/input pairs ending in
 * one or two submit buttons (New Book, Rename Book, Audit's and the
 * Journal's search filters, each report's date-range filter, and every
 * New/Edit account, client, vendor, receipt, price, budget, scheduled
 * transaction, invoice/bill line and bank-link form) inherits the page's
 * own wide main width with no cap of its own, so it stretches edge to
 * edge on a real desktop screen -- the same uncapped-width shape as the
 * .actions bug above, just on the field/button that fills that width
 * rather than a row of several. .form-card bounds it to a sensible card
 * width instead, matching how a real desktop app sizes a form dialog to
 * its content instead of the viewport; a full-width button *inside* that
 * bounded card is still correct (PR #172's own point) because the card
 * itself is no longer huge. Forms built around a genuine list or grid of
 * rows -- reconcile's checklist, the budget grid, a report's own result
 * table -- are deliberately NOT given this class: those need the real
 * width. Pure width, no border or background of its own, so it composes
 * with whatever classes (e.g. .card) already describe the form's look.
 */
.form-card { max-width: 30rem; }
/*
 * A filter bar: the parameters a list or report is filtered by (every
 * report page's As-of / From-To date range and its Account picker, the
 * period presets and Summary/Detailed toggle, the Audit and Journal search
 * fields). It is not a task form, so it is deliberately not a .form-card:
 * a 30rem card of stacked label/input pairs is the mobile layout, and on
 * a real desktop screen it left the date range as two stacked full-width
 * inputs and four stacked full-width preset buttons in a narrow column with
 * the rest of the row empty (owner report on the Income Statement).
 *
 * Markup: .filter-fields holds one .filter-field (label + control) per
 * parameter, then the submit button (or an .actions group); .filter-presets
 * holds one .filter-group of preset/toggle links per kind.
 *
 * Reconcile's Statement date / Statement ending balance pair reuses
 * .filter-fields on its own (no submit button in that row -- Update and
 * Finish sit under the checklist): two short inputs that otherwise
 * stretched across the full 64rem content width on desktop.
 *
 * Mobile (base): unchanged shape -- every field, the submit button and
 * every preset stacked full width, easy to tap. Desktop (>= 48rem, the same
 * breakpoint .actions uses): the fields sit side by side on one row at a
 * fixed, content-appropriate width (a date input never stretches edge to
 * edge, the concern .form-card originally fixed), bottom-aligned with the
 * submit button at the end of the row, and the presets become one compact
 * row of inline pills beneath.
 */
.filter-group { display: flex; flex-direction: column; gap: .6rem; margin-top: 1rem; }
.filter-group > .button { margin: 0; }
@media (min-width: 48rem) {
  .filter-fields { display: flex; flex-wrap: wrap; align-items: flex-end; gap: .75rem 1rem; }
  .filter-field { flex: 0 1 12rem; min-width: 10rem; }
  .filter-field.wide { flex: 1 1 16rem; max-width: 24rem; }
  .filter-field > label { margin-top: 0; }
  .filter-fields > button, .filter-fields > .button { width: auto; margin: 0; padding: 0 1.6rem; }
  .filter-fields > .actions { margin: 0; }
  .filter-presets { display: flex; flex-wrap: wrap; align-items: center; gap: .6rem 1.5rem; margin-top: 1rem; }
  .filter-group { flex-direction: row; flex-wrap: wrap; gap: .4rem; margin-top: 0; }
  .filter-group > .button { width: auto; min-height: 2.25rem; padding: 0 .9rem; font-size: .9rem; }
}
/*
 * A journal-entry form (New transaction): Date + Description, then one
 * .split-row (Account + Amount) per split. Mobile (base) is the same stacked
 * shape as a .form-card. On desktop it reads like a real register entry
 * instead of twelve stacked Account/Amount fields in a 30rem column:
 * Date and Description share the first row, each split is one
 * Account | Amount row, and the first split's labels act as the column
 * headers -- later rows' labels stay in the DOM (each field keeps its own
 * accessible name, "Account (optional)" etc.) but are visually hidden.
 */
.entry-form { max-width: 30rem; }
@media (min-width: 48rem) {
  .entry-form { max-width: 52rem; }
  .entry-head { display: grid; grid-template-columns: 12rem 1fr; gap: 1rem; }
  .split-rows { margin-top: 1.25rem; }
  .split-row { display: grid; grid-template-columns: 1fr 11rem; gap: 1rem; margin-top: .5rem; }
  .split-row label { margin-top: 0; }
  .split-row + .split-row label {
    position: absolute; width: 1px; height: 1px; overflow: hidden;
    clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap;
  }
  .split-row + .split-row input, .split-row + .split-row select { margin-top: 0; }
  .split-amount input { text-align: right; font-variant-numeric: tabular-nums; }
  .entry-form > button { width: auto; padding: 0 1.6rem; }
}
/*
 * A longer task form split into labelled groups of related settings (New
 * scheduled transaction: Transaction, Schedule, Posting, Splits). Each
 * group is a borderless <fieldset> with a <legend>, so the grouping is real
 * markup screen readers announce, not just spacing. Inside a group a
 * .form-row holds the .form-field (label + control) pairs that belong side
 * by side. Mobile (base): every field still stacks full width. Desktop:
 * a .form-row is a grid of equal columns (two, or three with .cols-3),
 * bottom-aligned so the controls line up even when one label wraps to a
 * second line -- the same idea as .filter-bar's fields, for a form rather
 * than a filter. Combine with .entry-form for its 52rem desktop width and
 * its Account | Amount .split-row grid.
 */
fieldset.form-section { border: 0; margin: 1.75rem 0 0; padding: 0; min-width: 0; }
.form-section > legend { padding: 0; font-weight: 700; font-size: 1.05rem; }
.form-section > legend + p { margin: .35rem 0 0; }
@media (min-width: 48rem) {
  .form-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0 1rem; align-items: end; }
  .form-row.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
.error { padding: .8rem 1rem; border-radius: 12px; background: #7f1d1d; color: white; }
.notice { padding: .8rem 1rem; border-radius: 12px; background: #78350f; color: white; }
code { display: block; overflow-wrap: anywhere; padding: .8rem; background: var(--accent-soft); border-radius: 10px; }
.qr { max-width: 15rem; margin: 1rem auto; padding: .75rem; background: white; border-radius: 16px; }
.qr svg { display: block; width: 100%; height: auto; }
.appfoot {
  margin: 3.5rem auto 0; width: min(64rem, 100% - 2.5rem);
  padding-top: 1rem; border-top: 1px solid var(--border);
  font-size: .9rem; color: var(--muted); display: flex; gap: 1rem; flex-wrap: wrap;
}
.appfoot a { color: inherit; }
/*
 * Logged-out marketing page (apps/web/src/app.ts's "/" handler) only, below
 * the hero. One .marketing section per topic, a real-screenshot gallery
 * (.shotgrid), and a pricing callout (.pricebox) -- everything else on
 * that page reuses .card/.cta/.grid above.
 */
.marketing { margin: 4rem 0; }
.marketing h2 { font-size: 1.6rem; margin: 0 0 .6rem; }
.marketing .section-lede { color: var(--muted); max-width: 42rem; font-size: 1.02rem; }
.eyebrow {
  display: inline-flex; align-items: center; padding: .3rem .8rem; margin-bottom: 1rem;
  border-radius: 999px; background: var(--accent-soft); color: var(--accent-strong);
  font-size: .8rem; font-weight: 650; letter-spacing: .02em;
}
/*
 * Desktop and mobile screenshots show in two separate galleries rather than
 * side by side in one card: a 390px-wide mobile screenshot and a 1440px
 * desktop one have very different aspect ratios, and an earlier version
 * that put both in one flex row let the mobile image overflow its grid
 * cell into the next column. Desktop shots get a wide card each (one or
 * two per row); mobile shots get a row of narrow phone-width thumbnails.
 */
.shotgrid { display: grid; grid-template-columns: repeat(auto-fit, minmax(22rem, 1fr)); gap: 1.75rem; margin-top: 1.75rem; }
.shotgrid-mobile {
  display: grid; grid-template-columns: repeat(auto-fit, minmax(9rem, 11rem)); gap: 1.25rem;
  margin-top: 1.25rem; max-width: 46rem;
}
.shot { margin: 0; }
.shot img {
  display: block; width: 100%; border-radius: 12px; border: 1px solid var(--border);
  box-shadow: var(--shadow); background: var(--panel);
}
.shot figcaption { margin-top: .6rem; font-size: .92rem; color: var(--muted); }
.shotgrid-mobile figcaption { font-size: .82rem; }
.priceboxes { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: 1rem; margin-top: 1.5rem; }
.pricebox { text-align: center; }
.pricebox .price { font-size: 2.2rem; font-weight: 700; letter-spacing: -0.01em; }
.pricebox .price small { font-size: 1rem; font-weight: 550; color: var(--muted); }
.pricebox .save { color: var(--accent-strong); font-weight: 600; font-size: .88rem; }
.accounts { list-style: none; margin: 0; padding: 0; }
.accounts li { padding: .1rem 0; }
.accounts details { margin: 0; }
.accounts summary, .accounts .account-row {
  flex-wrap: wrap;
  list-style: none; display: flex; align-items: center; gap: .5rem;
  min-height: 2.75rem; cursor: pointer; border-bottom: 1px solid var(--border);
}
.accounts .account-row { cursor: default; padding-left: 1.4rem; }
.accounts .freshness { flex-basis: 100%; order: 1; padding-bottom: .4rem; }
.accounts summary .freshness { padding-left: 1.5rem; }
.accounts summary::-webkit-details-marker { display: none; }
.accounts summary::before {
  content: "▸"; color: var(--muted); width: 1rem; transition: transform .15s ease;
}
.accounts details[open] > summary::before { content: "▾"; }
.accounts summary a { color: var(--text); text-decoration: none; }
.accounts summary a:hover strong { color: var(--accent-strong); }
.accounts ul { list-style: none; margin: 0 0 0 1.5rem; padding: 0; }
.accounts a { color: var(--text); text-decoration: none; }
.amount { margin-left: auto; font-variant-numeric: tabular-nums; font-weight: 600; }
/*
 * Financial-statement table conventions (balance sheet, income statement,
 * trial balance, cash flow, account summary, transaction report): dollar
 * amounts right-aligned in their own column, sub-accounts indented under
 * their parent, a rule above a subtotal, and the final grand total of a
 * statement double-ruled -- the same conventions desktop GnuCash's own HTML
 * reports and standard practice (QuickBooks, Xero) use. Negative amounts on
 * these reports are parenthesized, never a bare minus sign (see
 * formatReportMoney in book.ts); this table CSS only handles layout.
 */
table { width: 100%; border-collapse: collapse; font-size: .95rem; }
table th, table td { text-align: left; padding: .45rem .6rem; border-bottom: 1px solid var(--border); vertical-align: top; }
table th.amount, table td.amount { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; margin-left: 0; }
/*
 * A mapping table (bank import's Statement category -> Account, the
 * QuickBooks review's New accounts -> Type): one <select> per row. Its
 * page used to wrap it in a 30rem .form-card, squeezing the table into a
 * 480px column on desktop (long category names wrapped onto three lines)
 * under a full-width Preview card; it now spans the content width like
 * that Preview. Centre each row's text on its select instead of leaving
 * it top-aligned above the control's own top margin.
 */
table.mapping-table td { vertical-align: middle; }
table.mapping-table td > select { margin-top: 0; }
table tr.total td { font-weight: 700; border-top: 2px solid var(--text); }
table tr.total.grand-total td { border-bottom: 3px double var(--text); }
table td.indent-1 { padding-left: 1.75rem; }
table td.indent-2 { padding-left: 3.25rem; }
table td.indent-3 { padding-left: 4.75rem; }
table td.indent-4 { padding-left: 6.25rem; }
.button.active, button.active { background: var(--accent-soft); color: var(--accent-strong); border: 1px solid var(--accent); box-shadow: none; }
.journal { list-style: none; margin: .5rem 0 0; padding: 0; }
.journal li { display: flex; justify-content: space-between; gap: 1rem; padding: .3rem 0; border-bottom: 1px solid var(--border); }
.chip {
  display: inline-flex; align-items: center; padding: .12rem .5rem;
  border-radius: 999px; font-size: .74rem; font-weight: 650; letter-spacing: .02em;
  background: var(--accent-soft); color: var(--accent-strong);
}
.type-asset, .type-bank, .type-cash, .type-receivable { background: rgba(16, 185, 129, .16); color: #0f766e; }
.type-liability, .type-credit, .type-payable { background: rgba(239, 68, 68, .14); color: #b91c1c; }
.type-income { background: rgba(13, 148, 136, .16); color: #0f766e; }
.type-expense { background: rgba(139, 92, 246, .16); color: #6d28d9; }
.type-equity { background: rgba(79, 70, 229, .16); color: #4338ca; }
@media (prefers-color-scheme: dark) {
  .type-asset, .type-bank, .type-cash, .type-receivable,
  .type-income { color: #6ee7b7; }
  .type-liability, .type-credit, .type-payable { color: #fca5a5; }
  .type-expense { color: #c4b5fd; }
  .type-equity { color: #a5b4fc; }
}
`;

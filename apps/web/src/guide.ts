// SPDX-License-Identifier: AGPL-3.0-only

import { escapeHtml } from "./auth.ts";
import { designCss } from "./design.ts";
import { legalFooter } from "./legal.ts";

/**
 * The public, real-screenshot "Using Saldima" getting-started guide
 * (`/guide`). Every screen it shows is a real Saldima page -- not a mockup
 * -- captured by `scripts/capture-guide-screenshots.mjs` against a real
 * running dev server with the same synthetic, anonymised fixture
 * convention `scripts/capture-marketing-screenshots.mjs` already
 * established for the logged-out marketing page's own product shots (a
 * throwaway demo tenant, a fixture `.gnucash` file, never real customer
 * data). Served on every host (the apex and each book's own address),
 * exactly like `/terms` and `/privacy` in `app.ts`, so it's reachable both
 * by a logged-out visitor from the marketing page and by a signed-in owner
 * from the in-app Help page without leaving their book.
 *
 * Every instructional sentence below describes real, current behaviour --
 * checked against the actual route handlers in `apps/web/src/book.ts`
 * (`setupPage`/`setup`, `booksPage`, `accountsPage`/`newAccountPage`,
 * `journalPage`/`newTransactionPage`, `reportsPage`/`incomeStatementPage`,
 * `importPage`, `importQuickbooksIifPage`, `bankAccountsPage`) rather than
 * generic SaaS boilerplate.
 * AI connectors are deliberately *not* re-explained here: `landingPage()`
 * already mentions them to logged-out visitors in prose only, with no
 * hyperlink, because `/app/help/connect-ai` lives behind sign-in and a
 * real tenant host -- a bare link to it from this page would 404 for
 * anyone reading from the apex. This guide follows that same precedent
 * instead of adding a broken link.
 */

const GUIDE_CSS = `
.guide-steps { counter-reset: guide-step; }
.guide-steps > .marketing { counter-increment: guide-step; }
.guide-steps > .marketing h2::before {
  content: counter(guide-step) ". "; color: var(--accent-strong);
}
`;

interface GuideShot {
  readonly file: string;
  readonly alt: string;
  readonly caption: string;
  readonly desktop: readonly [number, number];
  readonly mobile?: readonly [number, number];
}

function shotFigure(shot: GuideShot, variant: "desktop" | "mobile"): string {
  const dims = variant === "desktop" ? shot.desktop : shot.mobile;
  if (!dims) return "";
  return `<figure class="shot">
<img src="/screenshots/${shot.file}-${variant}.png" width="${dims[0]}" height="${dims[1]}" loading="lazy" alt="${shot.alt}, ${variant} view">
<figcaption>${shot.caption}</figcaption>
</figure>`;
}

interface GuideStep {
  readonly id: string;
  readonly heading: string;
  readonly body: string;
  readonly shots: readonly GuideShot[];
}

// Real screens, in the order a genuinely new owner actually meets them:
// sign up and get a first book, look at Accounts and add one, post a
// transaction in the Journal, run a report once there's something to
// report on, then the two alternate on-ramps (bring an existing GnuCash
// file, or link a bank) that don't require typing in history by hand.
const STEPS: readonly GuideStep[] = [
  {
    id: "create-your-first-book",
    heading: "Create your first book",
    body: `<p class="section-lede">Every book starts at its own setup page (the one-time link your signup email, or your self-hosted install, gives you). One form creates the owner account <em>and</em> the book together: pick a starter chart of accounts, then set your name, email and password. Saldima then requires two-factor authentication before you can sign in -- there's no way to skip it, even on a brand-new book.</p>
<p>Picking "Personal" here seeds a small starter chart of accounts (Assets, Liabilities, Equity, Income, Expenses, with a checking and savings account already under Assets:Bank) so Accounts and the Journal aren't empty on your very first visit. Other templates (Small business, Freelancer / consultant, Property rental, Insurance agency and more) seed a chart shaped for that kind of book instead.</p>`,
    shots: [
      {
        file: "guide-setup",
        alt: "The book setup page with the owner's name, email and chart-of-accounts template filled in",
        caption:
          "Set up this book -- one form creates the owner account and picks a starter chart of accounts.",
        desktop: [1440, 900],
        mobile: [390, 844],
      },
    ],
  },
  {
    id: "accounts",
    heading: "The Accounts page, and adding your own account",
    body: `<p class="section-lede">Accounts is Saldima's chart of accounts: a tree you fold and unfold with the triangles, with each account's running balance next to it. Placeholder accounts (shown without an amount) just group their children and can't receive postings directly.</p>
<p>Add account is a short form: a name, an account type (Asset, Bank, Income, Expense and the rest of GnuCash's own types), and an optional parent to nest it under -- leave the parent as "No parent (top level)" for a new top-level category, or pick an existing placeholder to slot it in underneath one. Clicking an account name anywhere in the app opens its real register (the same General Journal, filtered to just that account) instead of a separate editor.</p>`,
    shots: [
      {
        file: "guide-new-account",
        alt: "The Add account form with a name and account type filled in",
        caption:
          "Add account -- a name, a type, and an optional parent to nest it under.",
        desktop: [1440, 900],
      },
      {
        file: "guide-accounts",
        alt: "The Accounts page listing a chart of accounts with real balances",
        caption: "Accounts -- the real chart of accounts, balances rolled up live.",
        desktop: [1440, 900],
        mobile: [390, 844],
      },
    ],
  },
  {
    id: "journal",
    heading: "Post a transaction in the Journal",
    body: `<p class="section-lede">The General Journal lists every transaction in the book, newest first, and is also where you post a new one. Double-entry means every transaction is made of at least two splits -- one account per leg, with signed amounts -- and Saldima refuses to post it unless those amounts actually sum to zero. Two splits are required; the form offers twelve split rows and accepts additional split fields, so you can enter a transaction with tax or fee legs directly, without a bulk import. The new form takes an optional check/reference number, transaction currency and linked file or URL (GnuCash's Associate File/Location), and its description field autocompletes from recent transactions.</p>
<p>Each amount is stored as an exact fraction, matching how desktop GnuCash itself stores money -- never a rounded decimal -- so the books stay exact across however many transactions you post. The Journal filters by text, account, date range, split amount range and reconcile state, and clicking a split's account opens that account's register. Click any transaction to see its full detail, edit its date, description, check number, currency, linked location, notes or splits (with memo and action) in place, duplicate it with fresh split ids, or delete it behind an explicit confirmation; Void, Unvoid and Reverse remain available for audit-friendly removal.</p>`,
    shots: [
      {
        file: "guide-new-transaction",
        alt: "The New transaction form with a description and two balanced splits filled in",
        caption:
          "New transaction -- each split takes a signed amount; the splits used must sum to zero.",
        desktop: [1440, 900],
      },
      {
        file: "guide-journal",
        alt: "The General Journal page listing posted transactions",
        caption: "General Journal -- every posting, searchable, like GnuCash's own.",
        desktop: [1440, 900],
        mobile: [390, 844],
      },
    ],
  },
  {
    id: "reports",
    heading: "Run a report",
    body: `<p class="section-lede">Saldima's Reports page includes Balance Sheet, Trial Balance, Portfolio Report, Advanced Portfolio, Investment Lots, Capital Gains, IFRS Cost Basis, Price Scatter, Balance Forecast and Average Balance under Assets &amp; Liabilities; Income Statement, Cash Flow Statement, Equity Statement, Sales Tax Summary (GST/VAT) and Multicolumn Report under Income &amp; Expense; Owner Report (one customer/vendor/employee/job's invoices/bills, payments and running balance), Customer Summary (profit by customer), Customer/Vendor/Employee/Job Document Summary and A/R and A/P Aging under Business; and General Ledger, Register Report (Account Report), Account Summary, Transaction Report, Transaction Breakdown, Reconciliation Report, Future Scheduled Transactions Summary, Income/Expense/Assets/Liabilities/Net Worth/Cash Flow charts (including GnuCash's Cash Flow Barchart with Money In/Money Out/Net Flow) and Saved report configurations under More reports, plus Budget Reports (including Budget Flow, Budget Chart, Budget Income Statement and Budget Balance Sheet) from each budget. Income/Expenses vs. Day of Week charts are there too. Every report reads the exact same posted splits as Accounts and the Journal -- there's no separate reporting database to keep in sync. Monthly Multicolumn reports, Saved report configurations, optional report-currency conversion on the five core reports and Schedule C/E TXF export are built too. Custom Scheme/Guile reports and non-SimpleFIN online banking are not supported (see the repo's docs/research/scheme-custom-reports.md feasibility investigation).</p>
<p>Each report has its own date range (or as-of date for the Balance Sheet) and a full account-by-account breakdown, plus a "Print / Save as PDF" link that drops the app's own navigation so your browser's built-in Print-to-PDF produces a clean page for an accountant.</p>`,
    shots: [
      {
        file: "guide-report",
        alt: "The Income Statement report page showing revenue and expense totals",
        caption:
          "Income Statement -- one of Saldima's built-in reports, reading real posted splits.",
        desktop: [1440, 900],
      },
    ],
  },
  {
    id: "quickbooks-and-tax-exports",
    heading: "Export for your accountant: QuickBooks, Excel, and tax schedules",
    body: `<p class="section-lede">Reports also has Export and Tax schedules cards beside the reports above. Export gives you a real QuickBooks Desktop <code>.IIF</code> file -- the full chart of accounts and every transaction, in the format desktop QuickBooks imports -- plus a chart-of-accounts and journal-entries CSV/Excel pair shaped for QuickBooks Online's common third-party importer tools (SaasAnt Transactions, Rightworks Transaction Pro). QuickBooks Online's own Import Data screen can bring in the chart of accounts (you match up its columns as you upload); for the journal, a third-party importer is the realistic path -- not a one-click "import into QuickBooks Online" button. Tax schedules reshapes the same numbers into Schedule C or Schedule E line items instead -- not tax advice, and every report says so plainly; have your tax professional confirm every line before you file. The Transaction Report (under "More reports") also has its own general-ledger CSV and Excel export, a plain listing for an auditor. For the full change trail rather than just the numbers, Settings &rarr; Audit lists every change any user or AI client has made to the book, filterable by who, what or description, and its "Export CSV" link downloads every matching entry, not just the ones on screen.</p>
<p>Import works the other way too: Accounts &rarr; Import now has a QuickBooks Desktop card alongside the existing bank-transaction one. Upload a real <code>.IIF</code> export and you get a full preview -- new accounts, transactions, and anything that doesn't balance -- before anything is posted, the same preview-then-confirm shape as importing a bank statement.</p>`,
    shots: [
      {
        file: "guide-reports-export",
        alt: "The Reports page showing the Export card (QuickBooks IIF/CSV/Excel) and the Tax schedules card (Schedule C/E)",
        caption:
          "Reports -- Export (QuickBooks IIF/CSV/Excel) and Tax schedules (Schedule C/E), alongside the core reports.",
        desktop: [1440, 1450],
      },
      {
        file: "guide-quickbooks-import",
        alt: "The Import a GnuCash book page showing the QuickBooks Desktop import card",
        caption:
          "Import a GnuCash book -- now with a QuickBooks Desktop (.IIF) card too.",
        desktop: [1440, 1009],
      },
    ],
  },
  {
    id: "import",
    heading: "Already use GnuCash? Import your file",
    body: `<p class="section-lede">This is Saldima's headline promise: Accounts &rarr; Import takes the real <code>.gnucash</code> file you already have -- XML (plain or gzip-compressed, the format desktop GnuCash saves by default) or SQLite -- and replaces the active book's accounts and transactions with it. Nothing to re-enter by hand and nothing proprietary to migrate into. Whole-book import accepts GnuCash XML up to 120 MB decompressed (gzip uploads up to 16 MB; plain ledgers from 16 MB up are stored in this book's Durable Object SQLite storage), and GnuCash SQLite file uploads up to 4 MB; larger books are refused without changing the current book.</p>
<p>Importing only ever touches the one book you have active when you do it, so it's safe to create a fresh, empty book first (Books &rarr; New Book) just to hold the import, if you'd rather keep a hand-entered book separate. And it runs the other direction too: every book has a one-click, lossless <code>.gnucash</code> export, so you're never stuck inside Saldima if you ever want your file back out.</p>
<p>For day-to-day bank and brokerage downloads, Accounts &rarr; Import also stages QIF, CSV, OFX/QFX and MT940 statements for mapping and duplicate-checked posting. CSV uploads can pick columns and the date order manually for unusual bank layouts, and investment QIF/OFX/QFX records post through mapped STOCK/MUTUAL accounts with quantities, commissions and splits.</p>`,
    shots: [
      {
        file: "guide-import",
        alt: "The Import a GnuCash book page with a real .gnucash file chosen",
        caption: "Import a GnuCash book -- accepts a real .gnucash file in XML format.",
        desktop: [1440, 900],
      },
    ],
  },
  {
    id: "bank-link",
    heading: "Link a bank account (optional)",
    body: `<p class="section-lede">Settings &rarr; Linked bank accounts connects a real bank or card through <a href="https://bridge.simplefin.org">SimpleFIN Bridge</a>, a separate service you sign up for and pay directly -- Saldima never asks for your online-banking password. SimpleFIN gives you a one-time Setup Token; paste it in here and choose which Saldima account (an existing Bank/Cash/Credit account, or a new one you add first) it feeds.</p>
<p>Once it is linked, a connected AI assistant can refresh it too: ask it to refresh your bank accounts and show what is new, then say what to record. The connection only reads, so it can never move your money.</p>
<p>Nothing syncs on its own: you tap Sync (or Backfill, for history further back) whenever you want new transactions pulled in, and they're matched against what's already posted with duplicate detection before anything lands in your book.</p>`,
    shots: [
      {
        file: "guide-bank-link",
        alt: "The Link a bank account page with its Setup Token field, ready to paste a token into",
        caption:
          "Link a bank account -- paste a SimpleFIN Setup Token; nothing syncs on its own.",
        desktop: [1440, 900],
      },
    ],
  },
];

function stepSection(step: GuideStep): string {
  const desktopFigures = step.shots
    .map((shot) => shotFigure(shot, "desktop"))
    .join("\n");
  const mobileFigures = step.shots
    .map((shot) => shotFigure(shot, "mobile"))
    .filter(Boolean)
    .join("\n");
  return `<section class="marketing" id="${step.id}">
<h2>${step.heading}</h2>
${step.body}
<div class="shotgrid">
${desktopFigures}
</div>
${mobileFigures ? `<p class="muted" style="margin-top:1.5rem">...and on your phone's browser, no app to install:</p><div class="shotgrid-mobile">${mobileFigures}</div>` : ""}
</section>`;
}

export function guidePage(demoUrl: string | null = null): string {
  const demoCta = demoUrl
    ? `<a class="cta secondary" href="${escapeHtml(demoUrl)}">Try the live demo</a>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Using Saldima: a real walkthrough — Saldima</title>
<meta name="description" content="A real, step-by-step guide to using Saldima: create your first book, add an account, post a transaction, run a report, import an existing GnuCash file, and link a bank account. Real screenshots of the actual app.">
<style>${designCss}${GUIDE_CSS}</style></head>
<body>
<header class="appbar"><a class="brand" href="/">Saldima</a><nav><a href="/signin">Sign in</a><a href="/signup">Start</a><a href="https://github.com/johnarleyburns/saldima">Source</a></nav></header>
<main>

<section class="hero">
<span class="eyebrow">Getting started</span>
<h1>Using Saldima: a real walkthrough</h1>
<p class="lede">Every screenshot below is a real Saldima page, not a mockup -- captured from the actual app running against a throwaway demo book (synthetic data only, never a real customer's). This walks through the real first-run journey: create a book, look at Accounts, post a transaction, run a report, then the two ways to skip typing history in by hand.</p>
<a class="cta" href="/signup">Start your book — $5/month</a>
<a class="cta secondary" href="/signin">Sign in</a>
${demoCta}
</section>

<div class="guide-steps">
${STEPS.map(stepSection).join("\n")}
</div>

<section class="marketing">
<h2>What's next</h2>
<p class="section-lede">Your book is always yours: Accounts &rarr; Export downloads a complete, lossless <code>.gnucash</code> file (plus GnuCash's account-tree CSV and per-account QIF and CSV exports) any time, subscribed or not. Once you're signed in, the menu's Connect AI section adds your book to Claude, ChatGPT or Gemini for free, over a connection only you approve -- Help has a full step-by-step setup guide for each. And Help itself (in the menu on every signed-in page) keeps a concise chapter-by-chapter reference for the same app.</p>
<p class="section-lede">Saldima also backs up your books automatically: the 30 most recent encrypted versions per company are available in Settings &rarr; Backups, encrypted daily copies rotate in a separate backup bucket for 30 days, and a separate write-only archive keeps one encrypted copy per book per month indefinitely. Restoring a backup creates a new version instead of overwriting existing data.</p>
<a class="cta" href="/signup">Start your book — $5/month</a>
<a class="cta secondary" href="/signin">Sign in to your book</a>
${demoCta}
</section>

</main>
${legalFooter()}
</body></html>`;
}

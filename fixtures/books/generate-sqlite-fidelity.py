# SPDX-License-Identifier: AGPL-3.0-only
"""Builds fixtures/books/sqlite-fidelity.* with the real GnuCash engine.

Dev-time only (needs python3-gnucash, GnuCash 5.x); never run by CI or the
app. See fixtures/books/README.md for what the fixture covers and how the
committed files were produced:

    python3 -I fixtures/books/generate-sqlite-fidelity.py base OUT.gnucash
    python3 -I fixtures/books/generate-sqlite-fidelity.py splice IN OUT
    python3 -I fixtures/books/generate-sqlite-fidelity.py convert SRC_URI DST_URI
    python3 -I fixtures/books/generate-sqlite-fidelity.py scrub FILE.sqlite.gnucash

`base` uses the GnuCash bindings to create an XML book full of the data
the bindings can make (commodities, an account tree with every
account-level setting, multi-currency, voided and reconciled
transactions, lots, prices, customers, vendors, employees, jobs, tax
tables, bill terms, posted invoices and bills with payments). `splice`
adds what the bindings cannot create -- a scheduled transaction with its
template transaction, a budget, and KVP slots of every remaining type --
as GnuCash XML text. `convert` is desktop File -> Save As: it opens a book
in one backend and saves it, through the engine, into another. `scrub`
empties GnuCash's `gnclock` table (it records the generating machine's
hostname and PID) and compacts the file; it touches no book data.
"""

import datetime
import gzip
import sqlite3
import sys

from gnucash import Account, GncNumeric, GncPrice, Session, SessionOpenMode, Split, Transaction
import gnucash.gnucash_core_c as c
from gnucash.gnucash_business import (
    GNC_AMT_TYPE_PERCENT,
    BillTerm,
    Customer,
    Employee,
    Entry,
    Invoice,
    Job,
    TaxTable,
    TaxTableEntry,
    Vendor,
)


def ts(y, m, d):
    return datetime.datetime(y, m, d, 10, 59, 0, tzinfo=datetime.timezone.utc)


def base(out_path):
    s = Session("xml://" + out_path, SessionOpenMode.SESSION_NEW_OVERWRITE)
    book = s.book
    table = book.get_table()
    usd = table.lookup("CURRENCY", "USD")
    eur = table.lookup("CURRENCY", "EUR")
    acme = c.gnc_commodity_new(
        book.instance, "Acme & Sons <Ltd>", "NASDAQ", "ACME", "000123456", 10000
    )
    c.gnc_commodity_set_quote_flag(acme, True)
    c.gnc_commodity_set_quote_source(acme, c.gnc_quote_source_lookup_by_internal("yahoo_json"))
    c.gnc_commodity_set_quote_tz(acme, "America/New_York")
    c.gnc_commodity_table_insert(table.instance, acme)
    from gnucash import GncCommodity

    acme = GncCommodity(instance=acme)
    root = book.get_root_account()

    def account(parent, name, kind, commodity=usd):
        a = Account(book)
        a.BeginEdit()
        a.SetName(name)
        a.SetType(kind)
        a.SetCommodity(commodity)
        a.CommitEdit()
        parent.append_child(a)
        return a

    assets = account(root, "Assets", c.ACCT_TYPE_ASSET)
    assets.SetPlaceholder(True)
    assets.SetDescription("Everything we own")
    checking = account(assets, "Checking éè & <co>", c.ACCT_TYPE_BANK)
    checking.SetCode("1010")
    checking.SetNotes("Main account\nsecond line")
    checking.SetColor("#1c8f3c")
    checking.SetLastNum("1042")
    checking.SetReconcileLastDate(int(ts(2025, 3, 31).timestamp()))
    checking.SetReconcileLastInterval(1, 0)
    checking.SetLowerBalanceLimit(GncNumeric(-50000, 100))
    checking.SetHigherBalanceLimit(GncNumeric(1000000, 100))
    checking.SetIncludeSubAccountBalances(True)
    checking.SetSortOrder("date")
    checking.SetSortReversed(True)
    checking.SetFilter("0x001f||amount||0||0||all")
    euro = account(assets, "Euro Savings", c.ACCT_TYPE_BANK, eur)
    brokerage = account(assets, "Brokerage", c.ACCT_TYPE_STOCK, acme)
    brokerage.SetNonStdSCU(True)
    brokerage.SetCommoditySCU(1000)
    receivable = account(assets, "Accounts Receivable", c.ACCT_TYPE_RECEIVABLE)
    old = account(assets, "Old Savings", c.ACCT_TYPE_BANK)
    old.SetHidden(True)
    liabilities = account(root, "Liabilities", c.ACCT_TYPE_LIABILITY)
    payable = account(liabilities, "Accounts Payable", c.ACCT_TYPE_PAYABLE)
    tax_payable = account(liabilities, "Sales Tax", c.ACCT_TYPE_LIABILITY)
    card = account(liabilities, "Card", c.ACCT_TYPE_CREDIT)
    equity = account(root, "Equity", c.ACCT_TYPE_EQUITY)
    opening = account(equity, "Opening Balances", c.ACCT_TYPE_EQUITY)
    opening.SetIsOpeningBalance(True)
    income = account(root, "Income", c.ACCT_TYPE_INCOME)
    sales = account(income, "Sales", c.ACCT_TYPE_INCOME)
    sales.SetTaxRelated(True)
    sales.SetTaxUSCode("N293")
    sales.SetTaxUSPayerNameSource("current")
    sales.SetTaxUSCopyNumber(2)
    expenses = account(root, "Expenses", c.ACCT_TYPE_EXPENSE)
    groceries = account(expenses, "Groceries", c.ACCT_TYPE_EXPENSE)
    rent = account(expenses, "Rent", c.ACCT_TYPE_EXPENSE)
    fees = account(expenses, "Bank Fees", c.ACCT_TYPE_EXPENSE)

    def txn(currency, when, desc, num, splits, notes=None, entered=None):
        t = Transaction(book)
        t.BeginEdit()
        t.SetCurrency(currency)
        t.SetDate(when.day, when.month, when.year)
        t.SetDescription(desc)
        t.SetNum(num)
        if notes:
            t.SetNotes(notes)
        made = []
        for acct, value, amount, memo, action, rec in splits:
            sp = Split(book)
            sp.SetParent(t)
            sp.SetAccount(acct)
            sp.SetValue(value)
            sp.SetAmount(amount)
            sp.SetMemo(memo)
            sp.SetAction(action)
            sp.SetReconcile(rec)
            made.append(sp)
        t.CommitEdit()
        if entered:
            t.BeginEdit()
            t.SetDateEnteredSecs(entered)
            t.CommitEdit()
        return t, made

    n = GncNumeric
    txn(usd, ts(2025, 1, 2), "Opening balance", "", [
        (checking, n(500000, 100), n(500000, 100), "", "", "y"),
        (opening, n(-500000, 100), n(-500000, 100), "", "", "n"),
    ], entered=int(ts(2025, 1, 2).timestamp()))
    t, made = txn(usd, ts(2025, 1, 5), "Payroll \"January\" <net>", "DEP-77", [
        (checking, n(400000, 100), n(400000, 100), "January pay", "Deposit", "y"),
        (sales, n(-400000, 100), n(-400000, 100), "gross & net", "", "n"),
    ], notes="Notes with\nnewline & <angle>")
    made[0].SetDateReconciledSecs(int(ts(2025, 1, 31).timestamp()))
    # Euro savings funded from USD checking: a multi-currency transaction
    # (value in USD, quantity in EUR).
    txn(usd, ts(2025, 1, 10), "Move to euro savings", "1001", [
        (euro, n(108000, 100), n(100000, 100), "1000 EUR @ 1.08", "", "c"),
        (checking, n(-108000, 100), n(-108000, 100), "", "", "c"),
    ])
    # A EUR-currency transaction touching a USD account.
    txn(eur, ts(2025, 1, 12), "Euro bank fee", "", [
        (fees, n(250, 100), n(270, 100), "fee", "", "n"),
        (euro, n(-250, 100), n(-250, 100), "", "", "f"),
    ])
    # Stock buy and partial sell, both in one lot.
    buy, buy_splits = txn(usd, ts(2025, 2, 3), "Buy ACME", "1002", [
        (brokerage, n(151234, 100), n(10000, 1000), "10 sh", "Buy", "c"),
        (checking, n(-151234, 100), n(-151234, 100), "to broker", "", "n"),
    ])
    sell, sell_splits = txn(usd, ts(2025, 2, 20), "Sell ACME", "", [
        (brokerage, n(-80000, 100), n(-4000, 1000), "4 sh", "Sell", "n"),
        (checking, n(80000, 100), n(80000, 100), "", "", "n"),
    ])
    from gnucash import GncLot

    lot = GncLot(book)
    lot.begin_edit()
    lot.set_title("Lot ACME 2025-02")
    lot.set_notes("first lot")
    lot.commit_edit()
    brokerage.BeginEdit()
    c.xaccAccountInsertLot(brokerage.instance, lot.instance)
    brokerage.CommitEdit()
    lot.add_split(buy_splits[0])
    lot.add_split(sell_splits[0])
    voided, _ = txn(usd, ts(2025, 2, 25), "Mistaken charge", "1003", [
        (groceries, n(1999, 100), n(1999, 100), "oops", "", "n"),
        (card, n(-1999, 100), n(-1999, 100), "", "", "n"),
    ])
    voided.Void("entered twice")
    t, _ = txn(usd, ts(2025, 3, 12), "Corner market", "1004", [
        (groceries, n(8765, 100), n(8765, 100), "weekly shop", "", "n"),
        (groceries, n(1235, 100), n(1235, 100), "", "", "n"),
        (card, n(-10000, 100), n(-10000, 100), "", "", "n"),
    ])
    t.BeginEdit()
    t.SetDocLink("https://example.test/receipt?id=1&x=2")
    t.CommitEdit()

    pricedb = book.get_price_db()
    for when, value, currency, commodity, source in [
        (ts(2025, 2, 3), n(1512340, 10000), usd, acme, "user:price-editor"),
        (ts(2025, 2, 20), n(200000, 1000), usd, acme, "user:price"),
        (ts(2025, 1, 10), n(108, 100), usd, eur, "user:xfer-dialog"),
    ]:
        p = GncPrice(book)
        p.begin_edit()
        p.set_commodity(commodity)
        p.set_currency(currency)
        p.set_time64(when)
        p.set_value(value)
        p.set_source_string(source)
        p.set_typestr("last")
        p.commit_edit()
        pricedb.add_price(p)

    # Business objects.
    term = BillTerm(book)
    term.BeginEdit()
    term.SetName("Net 30")
    term.SetDescription("Due in 30 days, 2% if paid in 10")
    term.SetType(c.GNC_TERM_TYPE_DAYS)
    term.SetDueDays(30)
    term.SetDiscountDays(10)
    term.SetDiscount(n(2, 1))
    term.CommitEdit()
    prox = BillTerm(book)
    prox.BeginEdit()
    prox.SetName("EOM+")
    prox.SetDescription("Proximo")
    prox.SetType(c.GNC_TERM_TYPE_PROXIMO)
    prox.SetDueDays(15)
    prox.SetCutoff(25)
    prox.CommitEdit()
    tax = TaxTable(book, "State 7%", TaxTableEntry(tax_payable, True, n(700000, 100000)))
    tax2 = TaxTable(book, "Flat fee", TaxTableEntry(tax_payable, False, n(150, 100)))
    _ = tax2
    customer = Customer(book, "C001", usd, "Bill & Bob <Industries>")
    customer.BeginEdit()
    addr = customer.GetAddr()
    addr.SetName("Bill & Bob")
    addr.SetAddr1("201 Nowhere street")
    addr.SetAddr2("Suite 5")
    addr.SetPhone("555-0100")
    addr.SetEmail("bb@example.test")
    ship = customer.GetShipAddr()
    ship.SetName("Warehouse")
    ship.SetAddr1("9 Dock road")
    customer.SetNotes("Pays on time")
    customer.SetDiscount(n(5, 1))
    customer.SetCredit(n(100000, 100))
    customer.SetTerms(term)
    customer.SetTaxTable(tax)
    customer.SetTaxTableOverride(True)
    customer.SetTaxIncluded(c.GNC_TAXINCLUDED_NO)
    customer.CommitEdit()
    inactive = Customer(book, "C002", usd, "Gone Ltd")
    inactive.SetActive(False)
    vendor = Vendor(book, "V001", usd, "Dependable vendor")
    vendor.BeginEdit()
    vendor.GetAddr().SetName("Dep Vendor")
    vendor.GetAddr().SetAddr1("1 Supply way")
    vendor.SetNotes("Office supplies")
    vendor.SetTerms(prox)
    vendor.SetTaxTable(tax)
    vendor.SetTaxTableOverride(True)
    vendor.SetTaxIncluded(c.GNC_TAXINCLUDED_YES)
    vendor.CommitEdit()
    employee = Employee(book, "E001", usd, "Reliable employee")
    employee.BeginEdit()
    employee.GetAddr().SetName("Rel Employee")
    employee.SetUsername("rel")
    employee.SetLanguage("en")
    employee.SetAcl("all")
    employee.SetWorkday(n(8, 1))
    employee.SetRate(n(2500, 100))
    employee.SetCCard(card)
    employee.CommitEdit()
    job = Job(book, "J001", customer, "Website build")
    job.SetReference("PO-99")

    inv = Invoice(book, "INV-1", usd, customer)
    inv.BeginEdit()
    inv.SetDateOpened(ts(2025, 3, 1))
    inv.SetNotes("Thanks for your business")
    inv.SetBillingID("REF-1")
    inv.SetTerms(term)
    inv.CommitEdit()
    e = Entry(book, inv)
    e.BeginEdit()
    e.SetDate(ts(2025, 3, 1))
    e.SetDateEntered(ts(2025, 3, 1))
    e.SetDescription("Consulting")
    e.SetAction("Hours")
    e.SetNotes("phase 1")
    e.SetQuantity(n(10, 1))
    e.SetInvAccount(sales)
    e.SetInvPrice(n(15000, 100))
    e.SetInvTaxTable(tax)
    e.SetInvTaxable(True)
    e.SetInvTaxIncluded(False)
    e.SetInvDiscount(n(10, 1))
    e.SetInvDiscountType(GNC_AMT_TYPE_PERCENT)
    e.SetInvDiscountHow(c.GNC_DISC_PRETAX)
    e.CommitEdit()
    inv.PostToAccount(receivable, ts(2025, 3, 2), ts(2025, 4, 1), "posted", True, False)
    inv.ApplyPayment(None, checking, n(50000, 100), n(1), ts(2025, 3, 20), "part", "CHK-9")

    jinv = Invoice(book, "INV-2", usd, job)
    jinv.SetDateOpened(ts(2025, 3, 5))
    je = Entry(book, jinv)
    je.SetDate(ts(2025, 3, 5))
    je.SetDateEntered(ts(2025, 3, 5))
    je.SetDescription("Draft line")
    je.SetQuantity(n(1, 1))
    je.SetInvAccount(sales)
    je.SetInvPrice(n(9999, 100))

    bill = Invoice(book, "BILL-1", usd, vendor)
    bill.SetDateOpened(ts(2025, 3, 3))
    be = Entry(book, bill)
    be.SetDate(ts(2025, 3, 3))
    be.SetDateEntered(ts(2025, 3, 3))
    be.SetDescription("Paper")
    be.SetQuantity(n(3, 1))
    be.SetBillAccount(groceries)
    be.SetBillPrice(n(1250, 100))
    be.SetBillTaxable(True)
    be.SetBillTaxTable(tax)
    be.SetBillable(True)
    bill.PostToAccount(payable, ts(2025, 3, 4), ts(2025, 3, 31), "bill posted", True, False)

    exp = Invoice(book, "EXP-1", usd, employee)
    exp.SetDateOpened(ts(2025, 3, 6))
    ee = Entry(book, exp)
    ee.SetDate(ts(2025, 3, 6))
    ee.SetDateEntered(ts(2025, 3, 6))
    ee.SetDescription("Taxi")
    ee.SetQuantity(n(1, 1))
    ee.SetBillAccount(fees)
    ee.SetBillPrice(n(4200, 100))
    ee.SetBillPayment(c.GNC_PAYMENT_CARD)

    s.save()
    s.end()


SPLICE_SLOTS = """
  <slot>
    <slot:key>saldima-fixture</slot:key>
    <slot:value type="frame">
      <slot>
        <slot:key>an-int64</slot:key>
        <slot:value type="integer">-9007199254740993</slot:value>
      </slot>
      <slot>
        <slot:key>a-double</slot:key>
        <slot:value type="double">0.1</slot:value>
      </slot>
      <slot>
        <slot:key>a-numeric</slot:key>
        <slot:value type="numeric">-123456789012345/1000</slot:value>
      </slot>
      <slot>
        <slot:key>a-gdate</slot:key>
        <slot:value type="gdate">
          <gdate>2024-02-29</gdate>
        </slot:value>
      </slot>
      <slot>
        <slot:key>a-timespec</slot:key>
        <slot:value type="timespec">
          <ts:date>2025-06-30 23:15:01 +0000</ts:date>
        </slot:value>
      </slot>
      <slot>
        <slot:key>a-guid</slot:key>
        <slot:value type="guid">0123456789abcdef0123456789abcdef</slot:value>
      </slot>
      <slot>
        <slot:key>empty string</slot:key>
        <slot:value type="string"></slot:value>
      </slot>
      <slot>
        <slot:key>a-list</slot:key>
        <slot:value type="list">
          <slot:value type="string">first &amp; foremost</slot:value>
          <slot:value type="integer">2</slot:value>
          <slot:value type="frame">
            <slot>
              <slot:key>inner</slot:key>
              <slot:value type="string">in a list</slot:value>
            </slot>
          </slot:value>
        </slot:value>
      </slot>
      <slot>
        <slot:key>nested</slot:key>
        <slot:value type="frame">
          <slot>
            <slot:key>deeper/with slash</slot:key>
            <slot:value type="string">slash key</slot:value>
          </slot>
        </slot:value>
      </slot>
    </slot:value>
  </slot>
"""


def splice(in_path, out_path):
    xml = gzip.open(in_path, "rt", encoding="utf-8").read()
    # Extra slot types on the book's own slots.
    import re

    marker = "<book:slots>"
    if marker in xml:
        xml = xml.replace(marker, marker + SPLICE_SLOTS, 1)
    else:
        book_id = re.search(r"<book:id type=\"guid\">[0-9a-f]{32}</book:id>\n", xml)
        assert book_id
        xml = (
            xml[: book_id.end()]
            + "<book:slots>"
            + SPLICE_SLOTS
            + "</book:slots>\n"
            + xml[book_id.end() :]
        )

    def guid_of(name):
        m = re.search(
            r"<act:name>" + re.escape(name) + r"</act:name>\s*<act:id type=\"guid\">([0-9a-f]{32})</act:id>",
            xml,
        )
        assert m, name
        return m.group(1)

    rent = guid_of("Rent")
    checking = guid_of("Checking éè &amp; &lt;co&gt;")
    groceries = guid_of("Groceries")
    cur = """<trn:currency>
    <cmdty:space>CURRENCY</cmdty:space>
    <cmdty:id>USD</cmdty:id>
  </trn:currency>"""

    def template_split(split_guid, account, debit, credit, debit_num, credit_num):
        return f"""    <trn:split>
      <split:id type="guid">{split_guid}</split:id>
      <split:reconciled-state>n</split:reconciled-state>
      <split:value>0/100</split:value>
      <split:quantity>0/1</split:quantity>
      <split:account type="guid">{{TEMPLATE}}</split:account>
      <split:slots>
        <slot>
          <slot:key>sched-xaction</slot:key>
          <slot:value type="frame">
            <slot>
              <slot:key>account</slot:key>
              <slot:value type="guid">{account}</slot:value>
            </slot>
            <slot>
              <slot:key>credit-formula</slot:key>
              <slot:value type="string">{credit}</slot:value>
            </slot>
            <slot>
              <slot:key>credit-numeric</slot:key>
              <slot:value type="numeric">{credit_num}</slot:value>
            </slot>
            <slot>
              <slot:key>debit-formula</slot:key>
              <slot:value type="string">{debit}</slot:value>
            </slot>
            <slot>
              <slot:key>debit-numeric</slot:key>
              <slot:value type="numeric">{debit_num}</slot:value>
            </slot>
          </slot:value>
        </slot>
      </split:slots>
    </trn:split>
"""

    def schedxaction(sx, name, template, splits_xml, txn_guid, extra, recurrences):
        tmpl_acct = f"""<gnc:account version="2.0.0">
  <act:name>{template}</act:name>
  <act:id type="guid">{template}</act:id>
  <act:type>BANK</act:type>
  <act:commodity>
    <cmdty:space>template</cmdty:space>
    <cmdty:id>template</cmdty:id>
  </act:commodity>
  <act:commodity-scu>1</act:commodity-scu>
  <act:parent type="guid">{{ROOT}}</act:parent>
</gnc:account>
"""
        tmpl_txn = f"""<gnc:transaction version="2.0.0">
  <trn:id type="guid">{txn_guid}</trn:id>
  {cur}
  <trn:date-posted>
    <ts:date>2025-04-01 10:59:00 +0000</ts:date>
  </trn:date-posted>
  <trn:date-entered>
    <ts:date>2025-04-01 10:59:00 +0000</ts:date>
  </trn:date-entered>
  <trn:description>{name}</trn:description>
  <trn:splits>
{splits_xml.replace("{TEMPLATE}", template)}  </trn:splits>
</gnc:transaction>
"""
        sched = f"""<gnc:schedxaction version="2.0.0">
  <sx:id type="guid">{sx}</sx:id>
  <sx:name>{name}</sx:name>
{extra}
  <sx:templ-acct type="guid">{template}</sx:templ-acct>
  <sx:schedule>
{recurrences}
  </sx:schedule>
</gnc:schedxaction>
"""
        return tmpl_acct, tmpl_txn, sched

    def recurrence(mult, period, start, weekend=None):
        wa = f"\n      <recurrence:weekend_adj>{weekend}</recurrence:weekend_adj>" if weekend else ""
        return f"""    <gnc:recurrence version="1.0.0">
      <recurrence:mult>{mult}</recurrence:mult>
      <recurrence:period_type>{period}</recurrence:period_type>
      <recurrence:start>
        <gdate>{start}</gdate>
      </recurrence:start>{wa}
    </gnc:recurrence>"""

    rent_splits = template_split("8d" * 16, rent, "1200.00", "", "120000/100", "0/1") + template_split(
        "8e" * 16, checking, "", "1200.00", "0/1", "120000/100"
    )
    a1, t1, s1 = schedxaction(
        "8a" * 16,
        "Monthly rent &amp; fees",
        "8b" * 16,
        rent_splits,
        "8c" * 16,
        """  <sx:enabled>y</sx:enabled>
  <sx:autoCreate>y</sx:autoCreate>
  <sx:autoCreateNotify>n</sx:autoCreateNotify>
  <sx:advanceCreateDays>3</sx:advanceCreateDays>
  <sx:advanceRemindDays>5</sx:advanceRemindDays>
  <sx:instanceCount>2</sx:instanceCount>
  <sx:start>
    <gdate>2025-01-31</gdate>
  </sx:start>
  <sx:last>
    <gdate>2025-02-28</gdate>
  </sx:last>
  <sx:end>
    <gdate>2025-12-31</gdate>
  </sx:end>""",
        recurrence(1, "end of month", "2025-01-31", "back"),
    )
    groc_splits = template_split("7d" * 16, groceries, "50.00", "", "5000/100", "0/1") + template_split(
        "7e" * 16, checking, "", "50.00", "0/1", "5000/100"
    )
    a2, t2, s2 = schedxaction(
        "7f" * 16,
        "Groceries twice weekly",
        "6b" * 16,
        groc_splits,
        "6c" * 16,
        """  <sx:enabled>n</sx:enabled>
  <sx:autoCreate>n</sx:autoCreate>
  <sx:autoCreateNotify>y</sx:autoCreateNotify>
  <sx:advanceCreateDays>0</sx:advanceCreateDays>
  <sx:advanceRemindDays>0</sx:advanceRemindDays>
  <sx:instanceCount>0</sx:instanceCount>
  <sx:start>
    <gdate>2025-03-03</gdate>
  </sx:start>
  <sx:num-occur>20</sx:num-occur>
  <sx:rem-occur>20</sx:rem-occur>""",
        recurrence(1, "week", "2025-03-03") + "\n" + recurrence(1, "week", "2025-03-06", "forward"),
    )
    m = re.search(r"<book:id type=\"guid\">[0-9a-f]{32}</book:id>", xml)
    assert m
    template_root = "5f" * 16
    root_acct = f"""<gnc:account version="2.0.0">
  <act:name>Template Root</act:name>
  <act:id type="guid">{template_root}</act:id>
  <act:type>ROOT</act:type>
  <act:commodity>
    <cmdty:space>template</cmdty:space>
    <cmdty:id>template</cmdty:id>
  </act:commodity>
  <act:commodity-scu>1</act:commodity-scu>
</gnc:account>
"""
    templates = (
        "<gnc:template-transactions>\n"
        + root_acct
        + (a1 + a2).replace("{ROOT}", template_root)
        + t1
        + t2
        + "</gnc:template-transactions>\n"
    )
    budget = f"""<gnc:budget version="2.0.0">
  <bgt:id type="guid">{"9a" * 16}</bgt:id>
  <bgt:name>2025 &amp; beyond</bgt:name>
  <bgt:description>Yearly plan</bgt:description>
  <bgt:num-periods>12</bgt:num-periods>
  <bgt:recurrence version="1.0.0">
    <recurrence:mult>1</recurrence:mult>
    <recurrence:period_type>month</recurrence:period_type>
    <recurrence:start>
      <gdate>2025-01-01</gdate>
    </recurrence:start>
  </bgt:recurrence>
  <bgt:slots>
    <slot>
      <slot:key>{groceries}</slot:key>
      <slot:value type="frame">
        <slot>
          <slot:key>0</slot:key>
          <slot:value type="numeric">40000/100</slot:value>
        </slot>
        <slot>
          <slot:key>2</slot:key>
          <slot:value type="numeric">45000/100</slot:value>
        </slot>
      </slot:value>
    </slot>
    <slot>
      <slot:key>{rent}</slot:key>
      <slot:value type="frame">
        <slot>
          <slot:key>11</slot:key>
          <slot:value type="numeric">120000/100</slot:value>
        </slot>
      </slot:value>
    </slot>
  </bgt:slots>
</gnc:budget>
<gnc:budget version="2.0.0">
  <bgt:id type="guid">{"9c" * 16}</bgt:id>
  <bgt:name>Quarterly</bgt:name>
  <bgt:num-periods>4</bgt:num-periods>
  <bgt:recurrence version="1.0.0">
    <recurrence:mult>3</recurrence:mult>
    <recurrence:period_type>month</recurrence:period_type>
    <recurrence:start>
      <gdate>2025-01-01</gdate>
    </recurrence:start>
  </bgt:recurrence>
</gnc:budget>
"""
    # Template transactions, schedules and budgets go after the last real
    # transaction, before the business objects (GnuCash's own write order).
    insert_at = xml.rfind("</gnc:transaction>") + len("</gnc:transaction>\n")
    xml = xml[:insert_at] + templates + s1 + s2 + budget + xml[insert_at:]
    with gzip.open(out_path, "wt", encoding="utf-8") as f:
        f.write(xml)


def convert(src, dst):
    s = Session(src, SessionOpenMode.SESSION_BREAK_LOCK)
    s.ensure_all_data_loaded()
    book = s.get_book()
    raw = c.qof_session_new(book.instance)
    c.qof_session_begin(raw, dst, SessionOpenMode.SESSION_NEW_OVERWRITE)
    assert c.qof_session_get_error(raw) == 0
    if dst.startswith("xml:"):
        c.qof_session_safe_save(raw, None)
    else:
        # qof_session_save skips a clean book and the bindings expose no
        # mark-dirty call, so make (and revert) a no-op root-description edit.
        root = book.get_root_account()
        old = root.GetDescription()
        root.BeginEdit()
        root.SetDescription(old + "x")
        root.SetDescription(old)
        root.CommitEdit()
        c.qof_session_save(raw, None)
    err = c.qof_session_get_error(raw)
    assert err == 0, err
    c.qof_session_end(raw)
    s.end()


def scrub(path):
    db = sqlite3.connect(path)
    db.execute("DELETE FROM gnclock")
    db.commit()
    db.execute("VACUUM")
    db.close()


if __name__ == "__main__":
    command = sys.argv[1]
    if command == "base":
        base(sys.argv[2])
    elif command == "splice":
        splice(sys.argv[2], sys.argv[3])
    elif command == "convert":
        convert(sys.argv[2], sys.argv[3])
    elif command == "scrub":
        scrub(sys.argv[2])
    else:
        raise SystemExit(f"unknown command {command}")

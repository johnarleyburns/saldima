// SPDX-License-Identifier: AGPL-3.0-only

export type AccountType =
  | "ASSET"
  | "BANK"
  | "CASH"
  | "CREDIT"
  | "LIABILITY"
  | "INCOME"
  | "EXPENSE"
  | "EQUITY"
  | "RECEIVABLE"
  | "PAYABLE";

export interface TemplateAccount {
  readonly name: string;
  readonly type: AccountType;
  readonly code?: string;
  readonly placeholder?: boolean;
  readonly hidden?: boolean;
  readonly children?: readonly TemplateAccount[];
}

export interface BookTemplate {
  readonly id: TemplateId;
  readonly name: string;
  readonly description: string;
  readonly roots: readonly TemplateAccount[];
}

export const ACCOUNT_TYPES: readonly AccountType[] = [
  "ASSET",
  "BANK",
  "CASH",
  "CREDIT",
  "LIABILITY",
  "INCOME",
  "EXPENSE",
  "EQUITY",
  "RECEIVABLE",
  "PAYABLE",
];

/**
 * Desktop GnuCash's own display strings for account type codes
 * (`xaccAccountGetTypeStr`'s `account_type_name` table in
 * `libgnucash/engine/Account.cpp`). This is the source of truth for the
 * wording — never re-derive or invent labels here. Display only: the
 * stored/serialized type code (`CREDIT`, `RECEIVABLE`, ...) never changes.
 */
const ACCOUNT_TYPE_LABELS: Readonly<Record<string, string>> = {
  BANK: "Bank",
  CASH: "Cash",
  ASSET: "Asset",
  CREDIT: "Credit Card",
  LIABILITY: "Liability",
  STOCK: "Stock",
  MUTUAL: "Mutual Fund",
  CURRENCY: "Currency",
  INCOME: "Income",
  EXPENSE: "Expense",
  EQUITY: "Equity",
  RECEIVABLE: "A/Receivable",
  PAYABLE: "A/Payable",
  TRADING: "Trading",
  ROOT: "Root",
};

/**
 * Friendly label for an account type code, for display only. Falls back to
 * the raw code for anything not in the table so an unrecognised or future
 * type never crashes a view.
 */
export function accountTypeLabel(type: string): string {
  return ACCOUNT_TYPE_LABELS[type] ?? type;
}

export const TEMPLATE_IDS = [
  "personal",
  "small-business",
  "insurance-agency",
  "property-rental",
  "airbnb-host",
  "dropshipper",
  "tax-preparer",
  "freelancer",
  "restaurant",
  "contractor",
  "retail-storefront",
  "professional-services",
] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];

export interface FlatTemplateAccount {
  readonly path: string;
  readonly parentPath: string | null;
  readonly name: string;
  readonly type: AccountType;
  readonly code: string | null;
  readonly placeholder: boolean;
  readonly hidden: boolean;
}

const PERSONAL: BookTemplate = {
  id: "personal",
  name: "Personal",
  description: "Everyday household accounts.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [
            { name: "Checking", type: "BANK" },
            { name: "Savings", type: "BANK" },
          ],
        },
        { name: "Investments", type: "ASSET", placeholder: true },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [{ name: "Credit Card", type: "CREDIT" }],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Opening Balances", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Salary", type: "INCOME" },
        { name: "Interest", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Rent", type: "EXPENSE" },
        { name: "Groceries", type: "EXPENSE" },
        { name: "Utilities", type: "EXPENSE" },
      ],
    },
  ],
};

const SMALL_BUSINESS: BookTemplate = {
  id: "small-business",
  name: "Small business",
  description: "Sole trader and small-team accounts.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        { name: "Business Checking", type: "BANK" },
        { name: "Accounts Receivable", type: "RECEIVABLE" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Accounts Payable", type: "PAYABLE" },
        { name: "Sales Tax Payable", type: "LIABILITY" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Sales", type: "INCOME" },
        { name: "Services", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Payroll", type: "EXPENSE" },
        { name: "Rent", type: "EXPENSE" },
        { name: "Supplies", type: "EXPENSE" },
        { name: "Software", type: "EXPENSE" },
      ],
    },
  ],
};

const INSURANCE_AGENCY: BookTemplate = {
  id: "insurance-agency",
  name: "Insurance agency",
  description: "Premium trust, commissions and agency overhead.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Trust",
          type: "BANK",
          children: [
            { name: "Premium Trust", type: "BANK" },
            { name: "Operating", type: "BANK" },
          ],
        },
        { name: "Commissions Receivable", type: "RECEIVABLE" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Commissions Payable", type: "PAYABLE" },
        { name: "Premiums Payable", type: "PAYABLE" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Commissions", type: "INCOME" },
        { name: "Policy Fees", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "E&O Insurance", type: "EXPENSE" },
        { name: "Licensing", type: "EXPENSE" },
        { name: "Office", type: "EXPENSE" },
        { name: "Marketing", type: "EXPENSE" },
      ],
    },
  ],
};

const PROPERTY_RENTAL: BookTemplate = {
  id: "property-rental",
  name: "Property rental",
  description: "Landlord accounts: rent, deposits, mortgage and property costs.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [{ name: "Operating Account", type: "BANK" }],
        },
        { name: "Rent Receivable", type: "RECEIVABLE" },
        { name: "Rental Property", type: "ASSET" },
        { name: "Accumulated Depreciation", type: "ASSET" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Mortgage Payable", type: "LIABILITY" },
        { name: "Security Deposits Held", type: "LIABILITY" },
        { name: "Accounts Payable", type: "PAYABLE" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Rental Income", type: "INCOME" },
        { name: "Late Fees", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Mortgage Interest", type: "EXPENSE" },
        { name: "Property Tax", type: "EXPENSE" },
        { name: "Repairs & Maintenance", type: "EXPENSE" },
        { name: "Property Management Fees", type: "EXPENSE" },
        { name: "Insurance", type: "EXPENSE" },
        { name: "HOA Fees", type: "EXPENSE" },
        { name: "Utilities", type: "EXPENSE" },
        { name: "Depreciation", type: "EXPENSE" },
      ],
    },
  ],
};

const AIRBNB_HOST: BookTemplate = {
  id: "airbnb-host",
  name: "Short-term rental (Airbnb/VRBO)",
  description:
    "Host accounts: guest income, cleaning, platform fees and occupancy tax.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [{ name: "Operating Account", type: "BANK" }],
        },
        { name: "Rental Property", type: "ASSET" },
        { name: "Furnishings & Equipment", type: "ASSET" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Mortgage Payable", type: "LIABILITY" },
        { name: "Occupancy Tax Payable", type: "LIABILITY" },
        { name: "Accounts Payable", type: "PAYABLE" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Guest Rental Income", type: "INCOME" },
        { name: "Cleaning Fees Income", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Platform Fees (Airbnb/VRBO)", type: "EXPENSE" },
        { name: "Cleaning Expense", type: "EXPENSE" },
        { name: "Guest Supplies", type: "EXPENSE" },
        { name: "Mortgage Interest", type: "EXPENSE" },
        { name: "Property Tax", type: "EXPENSE" },
        { name: "Repairs & Maintenance", type: "EXPENSE" },
        { name: "Insurance", type: "EXPENSE" },
        { name: "Utilities", type: "EXPENSE" },
        { name: "Furnishings Depreciation", type: "EXPENSE" },
      ],
    },
  ],
};

const DROPSHIPPER: BookTemplate = {
  id: "dropshipper",
  name: "Drop shipper / online reseller",
  description:
    "E-commerce reseller accounts: channel sales, supplier and platform fees. No warehoused inventory -- drop shippers typically never hold stock.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [{ name: "Operating Account", type: "BANK" }],
        },
        { name: "Payment Processor Clearing", type: "ASSET" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Accounts Payable", type: "PAYABLE" },
        { name: "Sales Tax Payable", type: "LIABILITY" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        {
          name: "Sales",
          type: "INCOME",
          children: [
            { name: "Shopify Sales", type: "INCOME" },
            { name: "Amazon Sales", type: "INCOME" },
            { name: "eBay Sales", type: "INCOME" },
          ],
        },
        { name: "Returns & Refunds", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Cost of Goods Sold", type: "EXPENSE" },
        { name: "Payment Processor Fees", type: "EXPENSE" },
        { name: "Marketplace Fees", type: "EXPENSE" },
        { name: "Advertising", type: "EXPENSE" },
        { name: "Software & Subscriptions", type: "EXPENSE" },
      ],
    },
  ],
};

const TAX_PREPARER: BookTemplate = {
  id: "tax-preparer",
  name: "Tax preparer",
  description:
    "Accounting/tax practice accounts: client fees, E&O insurance and trust funds.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [{ name: "Operating Account", type: "BANK" }],
        },
        { name: "Client Trust Account", type: "BANK" },
        { name: "Accounts Receivable", type: "RECEIVABLE" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Accounts Payable", type: "PAYABLE" },
        { name: "Client Trust Liability", type: "LIABILITY" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Tax Preparation Fees", type: "INCOME" },
        { name: "Bookkeeping & Accounting Fees", type: "INCOME" },
        { name: "Consulting Fees", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Professional Liability (E&O) Insurance", type: "EXPENSE" },
        { name: "Continuing Education", type: "EXPENSE" },
        { name: "Tax Software & Subscriptions", type: "EXPENSE" },
        { name: "Licensing & Certification", type: "EXPENSE" },
        { name: "Office", type: "EXPENSE" },
        { name: "Marketing", type: "EXPENSE" },
      ],
    },
  ],
};

const FREELANCER: BookTemplate = {
  id: "freelancer",
  name: "Freelancer / consultant",
  description:
    "Independent contractor accounts: project income, home office and estimated taxes.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [{ name: "Checking", type: "BANK" }],
        },
        { name: "Accounts Receivable", type: "RECEIVABLE" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Accounts Payable", type: "PAYABLE" },
        { name: "Estimated Taxes Payable", type: "LIABILITY" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Consulting Income", type: "INCOME" },
        { name: "Project Income", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Home Office", type: "EXPENSE" },
        { name: "Software & Subscriptions", type: "EXPENSE" },
        { name: "Professional Development", type: "EXPENSE" },
        { name: "Health Insurance", type: "EXPENSE" },
        { name: "Self-Employment Tax", type: "EXPENSE" },
        { name: "Travel", type: "EXPENSE" },
        { name: "Marketing", type: "EXPENSE" },
        { name: "Office Supplies", type: "EXPENSE" },
      ],
    },
  ],
};

const RESTAURANT: BookTemplate = {
  id: "restaurant",
  name: "Restaurant",
  description:
    "Food-service accounts: food/beverage sales and cost, tips and kitchen payroll.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [{ name: "Operating Account", type: "BANK" }],
        },
        { name: "Cash Drawer", type: "CASH" },
        { name: "Inventory - Food & Beverage", type: "ASSET" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Accounts Payable", type: "PAYABLE" },
        { name: "Sales Tax Payable", type: "LIABILITY" },
        { name: "Tips Payable", type: "LIABILITY" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Food Sales", type: "INCOME" },
        { name: "Beverage Sales", type: "INCOME" },
        { name: "Catering Income", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Cost of Goods Sold - Food", type: "EXPENSE" },
        { name: "Cost of Goods Sold - Beverage", type: "EXPENSE" },
        { name: "Payroll - Kitchen", type: "EXPENSE" },
        { name: "Payroll - Front of House", type: "EXPENSE" },
        { name: "Rent", type: "EXPENSE" },
        { name: "Utilities", type: "EXPENSE" },
        { name: "Credit Card Processing Fees", type: "EXPENSE" },
        { name: "Licenses & Permits", type: "EXPENSE" },
        { name: "Smallwares & Supplies", type: "EXPENSE" },
      ],
    },
  ],
};

const CONTRACTOR: BookTemplate = {
  id: "contractor",
  name: "Construction contractor",
  description:
    "Contractor accounts: contract income, retainage, subcontractors and materials.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [{ name: "Operating Account", type: "BANK" }],
        },
        { name: "Accounts Receivable", type: "RECEIVABLE" },
        { name: "Retainage Receivable", type: "RECEIVABLE" },
        { name: "Tools & Equipment", type: "ASSET" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Accounts Payable", type: "PAYABLE" },
        { name: "Retainage Payable", type: "PAYABLE" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Contract Income", type: "INCOME" },
        { name: "Change Order Income", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Subcontractor Expense", type: "EXPENSE" },
        { name: "Materials & Supplies", type: "EXPENSE" },
        { name: "Equipment Rental", type: "EXPENSE" },
        { name: "Insurance & Bonding", type: "EXPENSE" },
        { name: "Permits & Fees", type: "EXPENSE" },
        { name: "Vehicle & Fuel", type: "EXPENSE" },
        { name: "Payroll", type: "EXPENSE" },
      ],
    },
  ],
};

const RETAIL_STORE: BookTemplate = {
  id: "retail-storefront",
  name: "Retail storefront",
  description: "Storefront accounts: merchandise sales, inventory and gift cards.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [{ name: "Operating Account", type: "BANK" }],
        },
        { name: "Cash Drawer", type: "CASH" },
        { name: "Inventory", type: "ASSET" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Accounts Payable", type: "PAYABLE" },
        { name: "Sales Tax Payable", type: "LIABILITY" },
        { name: "Gift Cards Outstanding", type: "LIABILITY" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Merchandise Sales", type: "INCOME" },
        { name: "Online Sales", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Cost of Goods Sold", type: "EXPENSE" },
        { name: "Rent", type: "EXPENSE" },
        { name: "Payroll", type: "EXPENSE" },
        { name: "Credit Card Processing Fees", type: "EXPENSE" },
        { name: "Store Supplies", type: "EXPENSE" },
        { name: "Advertising", type: "EXPENSE" },
        { name: "Inventory Shrinkage", type: "EXPENSE" },
      ],
    },
  ],
};

const PROFESSIONAL_SERVICES: BookTemplate = {
  id: "professional-services",
  name: "Professional services (law/medical)",
  description:
    "Billable-practice accounts: client trust, retainers and professional fees.",
  roots: [
    {
      name: "Assets",
      type: "ASSET",
      children: [
        {
          name: "Bank",
          type: "BANK",
          children: [{ name: "Operating Account", type: "BANK" }],
        },
        { name: "Client Trust Account", type: "BANK" },
        { name: "Accounts Receivable", type: "RECEIVABLE" },
      ],
    },
    {
      name: "Liabilities",
      type: "LIABILITY",
      children: [
        { name: "Accounts Payable", type: "PAYABLE" },
        { name: "Client Trust Liability", type: "LIABILITY" },
        { name: "Unearned Retainer Fees", type: "LIABILITY" },
      ],
    },
    {
      name: "Equity",
      type: "EQUITY",
      children: [{ name: "Owner's Equity", type: "EQUITY" }],
    },
    {
      name: "Income",
      type: "INCOME",
      children: [
        { name: "Professional Fees", type: "INCOME" },
        { name: "Retainer Income", type: "INCOME" },
      ],
    },
    {
      name: "Expenses",
      type: "EXPENSE",
      children: [
        { name: "Professional Liability Insurance", type: "EXPENSE" },
        { name: "Continuing Education", type: "EXPENSE" },
        { name: "Licensing & Dues", type: "EXPENSE" },
        { name: "Office", type: "EXPENSE" },
        { name: "Payroll", type: "EXPENSE" },
        { name: "Practice Management Software", type: "EXPENSE" },
      ],
    },
  ],
};

const TEMPLATES: Record<TemplateId, BookTemplate> = {
  personal: PERSONAL,
  "small-business": SMALL_BUSINESS,
  "insurance-agency": INSURANCE_AGENCY,
  "property-rental": PROPERTY_RENTAL,
  "airbnb-host": AIRBNB_HOST,
  dropshipper: DROPSHIPPER,
  "tax-preparer": TAX_PREPARER,
  freelancer: FREELANCER,
  restaurant: RESTAURANT,
  contractor: CONTRACTOR,
  "retail-storefront": RETAIL_STORE,
  "professional-services": PROFESSIONAL_SERVICES,
};

export function isTemplateId(value: string): value is TemplateId {
  return (TEMPLATE_IDS as readonly string[]).includes(value);
}

export function templateById(id: string | undefined): BookTemplate {
  return id && isTemplateId(id) ? TEMPLATES[id] : PERSONAL;
}

/** Templates seeded from a file are shown as imported, not as `personal`. */
export function templateLabel(id: string): string {
  return isTemplateId(id) ? TEMPLATES[id].name : "Imported";
}

export function flattenTemplate(template: BookTemplate): FlatTemplateAccount[] {
  const rows: FlatTemplateAccount[] = [];
  const visit = (account: TemplateAccount, parentPath: string | null): void => {
    const path = parentPath ? `${parentPath}/${account.name}` : account.name;
    rows.push({
      path,
      parentPath,
      name: account.name,
      type: account.type,
      code: account.code ?? null,
      placeholder: account.placeholder ?? false,
      hidden: account.hidden ?? false,
    });
    for (const child of account.children ?? []) visit(child, path);
  };
  for (const root of template.roots) visit(root, null);
  return rows;
}

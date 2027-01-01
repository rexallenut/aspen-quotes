// Database setup. Uses SQLite built into Node (no separate database server needed
// for the prototype). The file lives in ./data/app.db.
const { DatabaseSync } = require('node:sqlite');
const path = require('path');
const fs = require('fs');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'app.db'));

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'staff',          -- 'owner' or 'staff'
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  company TEXT,
  email TEXT,
  phone TEXT,
  address TEXT,
  tax_exempt INTEGER NOT NULL DEFAULT 0,
  price_type TEXT NOT NULL DEFAULT 'retail',  -- retail, wholesale, byu
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS quotes (
  id INTEGER PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  title TEXT,
  status TEXT NOT NULL DEFAULT 'draft',       -- draft, sent, changes_requested, approved
  price_type TEXT NOT NULL DEFAULT 'retail',  -- which price list this quote uses
  pricing TEXT,                               -- copy of the price list used, so later price changes don't alter this quote
  total REAL NOT NULL DEFAULT 0,              -- cached total for lists and reports
  public_token TEXT NOT NULL UNIQUE,
  tax_rate REAL NOT NULL DEFAULT 0,           -- percent, e.g. 8.81
  discount REAL NOT NULL DEFAULT 0,           -- dollars
  notes TEXT,                                 -- shown to the customer
  due_date TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT,
  approved_at TEXT,
  approved_name TEXT
);

CREATE TABLE IF NOT EXISTS quote_items (
  id INTEGER PRIMARY KEY,
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  description TEXT NOT NULL,
  style TEXT,
  color TEXT,
  supplier TEXT,
  blank_cost REAL NOT NULL DEFAULT 0,
  sizes TEXT NOT NULL DEFAULT '{}',           -- JSON {"S":10,"M":12,...}
  design_ids TEXT NOT NULL DEFAULT '[]'       -- JSON list of designs printed on this garment
);

-- A design = one piece of artwork at one location with one decoration method.
-- Setup fees and price breaks count all pieces of the design across the quote.
CREATE TABLE IF NOT EXISTS designs (
  id INTEGER PRIMARY KEY,
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,
  location TEXT,
  method_id TEXT NOT NULL,
  level_index INTEGER NOT NULL DEFAULT 0,
  screens INTEGER NOT NULL DEFAULT 0,
  adder_ids TEXT NOT NULL DEFAULT '[]',
  waive_setup INTEGER NOT NULL DEFAULT 0,     -- repeat design or customer-provided file
  extra_each REAL NOT NULL DEFAULT 0,
  notes TEXT
);

-- Other charges: art time, rush, packaging, sorting, names & numbers, etc.
CREATE TABLE IF NOT EXISTS charges (
  id INTEGER PRIMARY KEY,
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  description TEXT NOT NULL,
  qty REAL NOT NULL DEFAULT 1,
  unit_price REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS mockups (
  id INTEGER PRIMARY KEY,
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  original_name TEXT,
  mime TEXT,
  label TEXT,
  status TEXT NOT NULL DEFAULT 'pending',     -- pending, approved, changes
  response_name TEXT,
  response_comment TEXT,
  responded_at TEXT,
  response_ip TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  quote_id INTEGER REFERENCES quotes(id) ON DELETE CASCADE,
  actor TEXT,
  action TEXT NOT NULL,
  detail TEXT,
  ip TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// ---------- upgrades for version 2 (jobs, invoices, time clock, expenses) ----------
// Each step only adds what's missing, so existing data is never changed or lost.
function getSettingRaw(key) { const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key); return r ? r.value : null; }
function hasColumn(table, col) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col);
}
function addColumn(table, col, def) {
  if (!hasColumn(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
}

db.exec(`
CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  amount REAL NOT NULL,
  method TEXT,
  paid_on TEXT NOT NULL,                      -- YYYY-MM-DD
  note TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message TEXT NOT NULL,
  link TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  read_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, read_at);
CREATE TABLE IF NOT EXISTS time_entries (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  department_id INTEGER REFERENCES departments(id),
  clock_in TEXT NOT NULL,                     -- ISO time
  clock_out TEXT,
  note TEXT,
  edited_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_time_user ON time_entries(user_id, clock_in);
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY,
  spent_on TEXT NOT NULL,                     -- YYYY-MM-DD
  vendor TEXT,
  category TEXT,
  description TEXT,
  amount REAL NOT NULL,
  department_id INTEGER REFERENCES departments(id),
  quote_id INTEGER REFERENCES quotes(id) ON DELETE SET NULL,   -- optional job link
  receipt_file TEXT,
  receipt_mime TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses(spent_on);
`);

// Quote -> Job -> Invoice. The same record moves through stages and keeps its number.
addColumn('quotes', 'stage', "TEXT NOT NULL DEFAULT 'quote'");        // quote, job, invoice
addColumn('quotes', 'last_followup_at', 'TEXT');
addColumn('quotes', 'job_at', 'TEXT');                                 // when it became a job
addColumn('quotes', 'job_status', "TEXT NOT NULL DEFAULT 'new'");      // new, ordered, received, in_production, complete
addColumn('quotes', 'order_date', 'TEXT');                             // when to order blanks (YYYY-MM-DD)
addColumn('quotes', 'production_date', 'TEXT');                        // when it's scheduled to run
addColumn('quotes', 'department_id', 'INTEGER REFERENCES departments(id)');
addColumn('quotes', 'assigned_to', 'INTEGER REFERENCES users(id)');
addColumn('quotes', 'completed_at', 'TEXT');
addColumn('quotes', 'invoiced_at', 'TEXT');
addColumn('quotes', 'invoice_due', 'TEXT');                            // YYYY-MM-DD
addColumn('quotes', 'inv_subtotal', 'REAL');                           // frozen at invoicing, for reports
addColumn('quotes', 'inv_discount', 'REAL');
addColumn('quotes', 'discount_percent', 'REAL');                       // when set, discount = this % of the subtotal
addColumn('quotes', 'status_code', 'TEXT');                            // private code a customer (or their AI) uses to check a request's status
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS quotes_status_code ON quotes(status_code) WHERE status_code IS NOT NULL');
// When the customer opens their quote or invoice link (counted by the page itself, so email link-scanners don't count).
addColumn('quotes', 'view_count', 'INTEGER NOT NULL DEFAULT 0');
addColumn('quotes', 'first_viewed_at', 'TEXT');
addColumn('quotes', 'last_viewed_at', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS quote_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  viewed_at TEXT NOT NULL DEFAULT (datetime('now')),
  stage TEXT,                                  -- quote, job or invoice at the time
  ip TEXT, device TEXT
)`);
db.exec('CREATE INDEX IF NOT EXISTS quote_views_q ON quote_views(quote_id, viewed_at)');

// ---------- Team webstores ----------
// A store is made from a quote: each garment becomes a product parents can buy until the close date.
db.exec(`CREATE TABLE IF NOT EXISTS stores (
  id INTEGER PRIMARY KEY,
  quote_id INTEGER REFERENCES quotes(id) ON DELETE SET NULL,   -- the quote it was made from
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  slug TEXT NOT NULL UNIQUE,                                   -- shop.aspenbrandworks.com/<slug>
  title TEXT NOT NULL,
  welcome TEXT,
  status TEXT NOT NULL DEFAULT 'draft',                        -- draft, open, closed
  closes_on TEXT,                                              -- last day to order (YYYY-MM-DD, shop time)
  deliver_by TEXT,
  allow_pickup INTEGER NOT NULL DEFAULT 1, pickup_note TEXT,
  allow_ship INTEGER NOT NULL DEFAULT 0, ship_fee REAL NOT NULL DEFAULT 0,
  tax_exempt INTEGER NOT NULL DEFAULT 0, tax_rate REAL NOT NULL DEFAULT 0,
  markup_kind TEXT NOT NULL DEFAULT 'amount', markup REAL NOT NULL DEFAULT 0,   -- fundraising added to each item
  name_fee REAL NOT NULL DEFAULT 0,                            -- for names/numbers on items that allow them
  contact_email TEXT,                                          -- coach: gets the order summary
  job_id INTEGER REFERENCES quotes(id) ON DELETE SET NULL,     -- the job made when the store closed
  created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE TABLE IF NOT EXISTS store_items (
  id INTEGER PRIMARY KEY,
  store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  quote_item_id INTEGER,                       -- the garment on the quote it came from (copied, so later quote edits don't change the store)
  position INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL, description TEXT, style TEXT, color TEXT,
  kind TEXT NOT NULL DEFAULT 'apparel',        -- apparel (sizes) or product (one size)
  price REAL NOT NULL,                         -- base price before fundraising and size upcharges
  sizes TEXT NOT NULL DEFAULT '[]',            -- sizes offered, in order
  upcharges TEXT NOT NULL DEFAULT '{}',        -- {"2XL": 2, ...}
  personalize INTEGER NOT NULL DEFAULT 0,      -- buyers may add a name / number
  image TEXT,                                  -- file in the uploads folder
  active INTEGER NOT NULL DEFAULT 1,
  snapshot TEXT                                -- the garment and designs as they were on the quote (JSON)
)`);
db.exec(`CREATE TABLE IF NOT EXISTS store_orders (
  id INTEGER PRIMARY KEY,
  store_id INTEGER NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
  number TEXT NOT NULL UNIQUE,                 -- e.g. MAP-1004
  status TEXT NOT NULL DEFAULT 'pending',      -- pending (at payment page), paid, cancelled, refunded, expired
  buyer_name TEXT NOT NULL, email TEXT NOT NULL, phone TEXT, player TEXT,
  delivery TEXT NOT NULL DEFAULT 'pickup',     -- pickup or ship
  ship_name TEXT, ship_street TEXT, ship_city TEXT, ship_state TEXT, ship_zip TEXT,
  subtotal REAL NOT NULL, fundraising REAL NOT NULL DEFAULT 0, shipping REAL NOT NULL DEFAULT 0, tax REAL NOT NULL DEFAULT 0, total REAL NOT NULL,
  payment_session TEXT, payment_ref TEXT, test_mode INTEGER NOT NULL DEFAULT 0,
  paid_at TEXT, emailed_at TEXT, note TEXT, ip TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec(`CREATE TABLE IF NOT EXISTS store_order_lines (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES store_orders(id) ON DELETE CASCADE,
  store_item_id INTEGER NOT NULL REFERENCES store_items(id),
  item_name TEXT NOT NULL, size TEXT, qty INTEGER NOT NULL,
  name_text TEXT, number_text TEXT,
  unit_price REAL NOT NULL,                    -- what the buyer paid each, all in (before tax)
  fundraising_each REAL NOT NULL DEFAULT 0
)`);
db.exec('CREATE INDEX IF NOT EXISTS store_orders_store ON store_orders(store_id, status)');
db.exec('CREATE INDEX IF NOT EXISTS store_lines_order ON store_order_lines(order_id)');
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS store_orders_session ON store_orders(payment_session) WHERE payment_session IS NOT NULL');
// Card payments customers make on their quote or invoice page (deposits and balances).
addColumn('quotes', 'deposit_percent', 'REAL');                        // blank = the shop's default deposit
addColumn('quotes', 'deposit_amount', 'REAL');                         // a set $ deposit (used instead of the percent)
addColumn('quotes', 'deposit_skipped_by', 'TEXT');                     // who started the job without the deposit
// Charge accounts (customers who pay on invoice, like BYU): a credit limit the app won't let them go over.
addColumn('customers', 'charge_account', 'INTEGER NOT NULL DEFAULT 0');
addColumn('customers', 'credit_limit', 'REAL');
db.exec(`CREATE TABLE IF NOT EXISTS online_payments (
  id INTEGER PRIMARY KEY,
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                          -- deposit or balance
  amount REAL NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending (at Stripe), paid, failed, expired
  session TEXT, payment_ref TEXT, payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL,
  test_mode INTEGER NOT NULL DEFAULT 0, ip TEXT, note TEXT, created_by INTEGER,   -- created_by: staff member, for in-shop card payments
  created_at TEXT NOT NULL DEFAULT (datetime('now')), paid_at TEXT
)`);
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS online_payments_session ON online_payments(session) WHERE session IS NOT NULL');
addColumn('quotes', 'discount_label', 'TEXT');                         // reason shown to the customer
addColumn('quotes', 'inv_tax', 'REAL');
addColumn('quotes', 'inv_tax_rate', 'REAL');
addColumn('quotes', 'inv_total', 'REAL');
addColumn('quotes', 'paid_at', 'TEXT');
addColumn('users', 'department_id', 'INTEGER REFERENCES departments(id)');
addColumn('users', 'hourly_rate', 'REAL');
// Version 3: positions (Production, Graphic Design, Sales, Dept Manager, Manager, Owner).
addColumn('users', 'position', 'TEXT');
db.exec("UPDATE users SET position = CASE role WHEN 'owner' THEN 'owner' ELSE 'sales' END WHERE position IS NULL");

// Version 5: promo products (flat-price items with no sizes or decoration pricing).
addColumn('quote_items', 'kind', "TEXT NOT NULL DEFAULT 'apparel'");   // apparel or product
addColumn('quote_items', 'item_number', 'TEXT');
addColumn('quote_items', 'qty', 'REAL');
addColumn('quote_items', 'unit_price', 'REAL');
addColumn('quote_items', 'unit_cost', 'REAL');
addColumn('quote_items', 'setup_fee', 'REAL');
addColumn('quote_items', 'imprint', 'TEXT');

// Version 4: online quote requests.
addColumn('quotes', 'request_info', 'TEXT');          // JSON of what the customer typed on the request form
// Production time estimate: calculated from designs and quantities, or typed in to override.
addColumn('quotes', 'est_minutes', 'REAL');           // calculated total
addColumn('quotes', 'est_detail', 'TEXT');            // JSON: minutes by decoration method + the working
addColumn('quotes', 'est_hours', 'REAL');             // typed-in override (hours); NULL = use the calculation
// Statements and late interest
addColumn('quotes', 'fin_total', 'REAL NOT NULL DEFAULT 0');   // late interest on this invoice (not waived)
addColumn('customers', 'interest_rate', 'REAL');               // % per year; NULL = shop default
addColumn('quote_items', 'est_delivery', 'TEXT');
// Where people clocked in/out (only at those moments, only if the phone shares it).
for (const side of ['in', 'out']) {
  addColumn('time_entries', `${side}_lat`, 'REAL');
  addColumn('time_entries', `${side}_lng`, 'REAL');
  addColumn('time_entries', `${side}_acc`, 'REAL');        // accuracy in meters
  addColumn('time_entries', `${side}_loc`, 'TEXT');        // ok | denied | unavailable | not_asked
  addColumn('time_entries', `${side}_ip`, 'TEXT');
}
// Supplier catalog link on a garment (SanMar / S&S style, color and per-size item codes) and blank orders.
addColumn('quote_items', 'catalog', 'TEXT');
// Optional items: items with the same option_group are choices (the customer picks one); a group of one is an add-on.
// Only selected items count in the total. option_recommended marks the shop's pick.
addColumn('mockups', 'changes_seen_id', 'INTEGER');   // newest mockup id on the quote when changes were asked for
addColumn('quote_items', 'option_group', 'TEXT');
addColumn('quote_items', 'option_selected', 'INTEGER NOT NULL DEFAULT 1');
addColumn('quote_items', 'option_recommended', 'INTEGER NOT NULL DEFAULT 0');
db.exec(`CREATE TABLE IF NOT EXISTS supplier_orders (
  id INTEGER PRIMARY KEY, quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE, supplier TEXT NOT NULL,
  method TEXT NOT NULL, test INTEGER NOT NULL DEFAULT 0, po_number TEXT, order_numbers TEXT, total REAL, lines TEXT, response TEXT,
  created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
// pending = being sent now · placed · unknown = S&S didn't answer clearly (must be checked before ordering again) · failed = S&S refused
addColumn('supplier_orders', 'status', "TEXT NOT NULL DEFAULT 'placed'");
db.exec("CREATE UNIQUE INDEX IF NOT EXISTS one_pending_order ON supplier_orders(quote_id, supplier) WHERE status IN ('pending', 'unknown')");
// Archive: hidden from working lists, never deleted (still counted in reports, A/R and statements).
for (const t of ['customers', 'quotes']) { addColumn(t, 'archived_at', 'TEXT'); addColumn(t, 'archived_by', 'INTEGER'); }
// API keys: software that connects to the app. Only a scrambled (hashed) copy of each key is kept.
db.exec(`CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL, key_prefix TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE,
  position TEXT NOT NULL DEFAULT 'sales', allowed_ips TEXT, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT, last_used_ip TEXT, use_count INTEGER NOT NULL DEFAULT 0, revoked_at TEXT, revoked_by INTEGER)`);              // promo products: estimated delivery date (customer sees it)
db.exec(`CREATE TABLE IF NOT EXISTS finance_charges (
  id INTEGER PRIMARY KEY, quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE, customer_id INTEGER NOT NULL,
  period TEXT NOT NULL, amount REAL NOT NULL, rate REAL NOT NULL, base REAL NOT NULL, days_late INTEGER NOT NULL,
  charged_on TEXT NOT NULL, created_by INTEGER, waived_at TEXT, waived_by INTEGER, statement_id INTEGER,
  UNIQUE (quote_id, period))`);
db.exec(`CREATE TABLE IF NOT EXISTS statements (
  id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE, period TEXT,
  statement_date TEXT NOT NULL, token TEXT NOT NULL UNIQUE, data TEXT NOT NULL, total REAL NOT NULL,
  sent_to TEXT, method TEXT, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
db.exec(`CREATE TABLE IF NOT EXISTS request_files (
  id INTEGER PRIMARY KEY,
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  original_name TEXT,
  mime TEXT,
  size INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);

// Version 3: production calendars. Departments marked "production" each get a calendar,
// and every job is allocated to one or more of them.
addColumn('departments', 'production', 'INTEGER NOT NULL DEFAULT 0');
// 2-step sign-in
addColumn('users', 'totp_secret', 'TEXT');               // authenticator app key (null = not set up)
addColumn('users', 'totp_last_step', 'INTEGER');          // stops the same app code being used twice
addColumn('users', 'sms_phone', 'TEXT');
addColumn('users', 'first_signin_at', 'TEXT');           // first successful sign-in (new-employee setup)                  // verified mobile number for text-message sign-in codes
db.exec(`CREATE TABLE IF NOT EXISTS trusted_devices (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, token_hash TEXT NOT NULL UNIQUE, label TEXT, ip TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')), last_used TEXT, expires_at TEXT NOT NULL)`);
// One-time sign-in codes an owner or manager gives a new employee in person (first sign-in before they've set up
// an app or text codes). Single use, 24 hours. And a short log of sign-ins that were asked for a code, so the owner
// can spot a shop computer the app didn't recognize.
db.exec(`CREATE TABLE IF NOT EXISTS signin_passes (
  id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL,
  created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), expires_at TEXT NOT NULL, used_at TEXT, used_ip TEXT)`);
db.exec(`CREATE TABLE IF NOT EXISTS signin_challenges (
  id INTEGER PRIMARY KEY, user_id INTEGER, ip TEXT, net TEXT, device TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
// The public website's products: styles the shop sells online. data = colors, sizes and photos from the supplier.
db.exec(`CREATE TABLE IF NOT EXISTS site_products (
  id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, style TEXT NOT NULL, brand TEXT NOT NULL, name TEXT NOT NULL,
  category TEXT NOT NULL, template TEXT NOT NULL DEFAULT 'tee', methods TEXT NOT NULL DEFAULT '["screen"]',
  supplier TEXT NOT NULL DEFAULT 'ss', description TEXT, featured INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0, data TEXT, load_state TEXT, load_error TEXT, loaded_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
// Website ordering (16.1): print areas per product, logo/mockup uploads, carts and orders.
addColumn('site_products', 'areas', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS site_art (
  id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, kind TEXT NOT NULL DEFAULT 'art', file_name TEXT NOT NULL, original_name TEXT,
  mime TEXT, size INTEGER, ip TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
db.exec(`CREATE TABLE IF NOT EXISTS site_carts (token TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')))`);
db.exec(`CREATE TABLE IF NOT EXISTS site_orders (
  id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE, cart TEXT NOT NULL, customer TEXT NOT NULL, amount REAL NOT NULL, totals TEXT,
  status TEXT NOT NULL DEFAULT 'pending', session TEXT, quote_id INTEGER REFERENCES quotes(id) ON DELETE SET NULL, payment_ref TEXT,
  paid_at TEXT, note TEXT, ip TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
// Minimum pieces per website product (16.3.2): empty = the shop default (12).
addColumn('site_products', 'min_qty', 'INTEGER');
addColumn('site_products', 'box_qty', 'INTEGER');
// Promo products sold on the website (16.8): added by hand on Website → Promo products. source / source_id are
// for a supplier catalog later (e.g. SAGE); 'manual' for now.
db.exec(`CREATE TABLE IF NOT EXISTS site_promo (
  id INTEGER PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, description TEXT, price REAL NOT NULL DEFAULT 0,
  min_qty INTEGER NOT NULL DEFAULT 1, box_qty INTEGER, needs_art INTEGER NOT NULL DEFAULT 1, art_note TEXT, image TEXT,
  active INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT 'manual', source_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
// 16.10: where the logo goes on the photo (fractions of the photo), volume prices, and how the preview looks.
addColumn('site_promo', 'area', 'TEXT');              // {"x":0.3,"y":0.35,"w":0.4,"h":0.3}
addColumn('site_promo', 'price_breaks', 'TEXT');      // [[25, 35], [100, 32]]: from that many pieces, that price each
addColumn('site_promo', 'preview', "TEXT NOT NULL DEFAULT 'color'");   // 'color' or 'engrave' (one color, like laser engraving)
if (!db.prepare('SELECT COUNT(*) AS n FROM site_promo').get().n && !db.prepare("SELECT 1 FROM settings WHERE key = 'promoSeeded'").get()) {
  const add = db.prepare('INSERT INTO site_promo (slug, name, description, price, min_qty, box_qty, art_note, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  add.run('engraved-magnetic-phone-charger', 'Engraved magnetic phone charger', 'A Lion Energy magnetic phone charger, laser engraved with your logo or name.', 39, 1, 20, 'Upload your logo. A one-color vector file (AI, EPS, SVG or PDF) engraves sharpest.', 0);
  add.run('pull-up-banner-33x87', 'Pull-up banner, 33″ × 87″', 'A retractable pull-up banner stand with your full-color print, 33″ wide × 87″ tall.', 149, 1, 1, 'Upload your print-ready artwork at 33″ × 87″. We\'ll check it\'s sharp enough to print.', 1);
  db.prepare("INSERT INTO settings (key, value) VALUES ('promoSeeded', '1')").run();
}
db.prepare("UPDATE site_promo SET preview = 'engrave' WHERE slug = 'engraved-magnetic-phone-charger' AND area IS NULL AND preview = 'color' AND NOT EXISTS (SELECT 1 FROM settings WHERE key = 'promoPreviewSeeded')").run();
db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('promoPreviewSeeded', '1')").run();
// Promo kinds (16.16): 'standard' (photo + logo area), 'panel' (a blank print panel of a set size, the whole panel
// printable, e.g. car magnets) and 'banner' (the customer types the size; priced per square foot, with options).
addColumn('site_promo', 'kind', "TEXT NOT NULL DEFAULT 'standard'");
addColumn('site_promo', 'config', 'TEXT');          // panel: {"w":24,"h":12} inches; banner: {"upgrade":{"name":..,"perSqFt":8},"maxFt":50}
addColumn('site_promo', 'unit', 'TEXT');
addColumn('site_promo', 'mockup_image', 'TEXT');  // 16.17: a blank photo for the logo preview; the display photo (image) is for cards and the cart            // how it's sold, e.g. "set of 2" (empty = each)
if (!db.prepare("SELECT 1 FROM settings WHERE key = 'promoSeeded2'").get()) {
  const add = db.prepare('INSERT OR IGNORE INTO site_promo (slug, name, description, price, min_qty, box_qty, needs_art, art_note, position, kind, config, unit) VALUES (?, ?, ?, ?, 1, ?, 1, ?, ?, ?, ?, ?)');
  add.run('car-magnets-12x24', 'Car magnets, 12″ × 24″', 'A pair of full-color vehicle magnets, 12″ tall × 24″ wide. Upload a finished 12″ × 24″ design, or your logo and place it yourself.', 69, 10,
    'Upload a 12″ × 24″ design (24″ wide), or your logo to place on the magnet.', 2, 'panel', JSON.stringify({ w: 24, h: 12 }), 'set of 2');
  add.run('vinyl-banner', 'Custom vinyl banner', 'A full-color vinyl banner in any size you need. 13 oz vinyl, or upgrade to heavy-duty 18 oz. Choose grommets and pole pockets.', 5, 5,
    'Upload a full-size design at the banner\'s shape, or your logo to place on it.', 3, 'banner', JSON.stringify({ upgrade: { name: '18 oz heavy-duty vinyl', perSqFt: 8 }, maxFt: 50 }), 'banner');
  db.prepare("INSERT INTO settings (key, value) VALUES ('promoSeeded2', '1')").run();
}   // pieces per shipping box for this product (16.7); empty = its category's number
addColumn('site_carts', 'form', 'TEXT');           // checkout details, kept if they go back from the payment page
// Card fees (16.2): a % added when chosen customer types pay by credit card; refunded for debit/prepaid cards.
addColumn('online_payments', 'fee', 'REAL NOT NULL DEFAULT 0');
addColumn('payments', 'fee', 'REAL NOT NULL DEFAULT 0');
// Logo previews (16.2): a PNG made in the customer's browser for PDF/AI/SVG files, and what we learned about the logo.
addColumn('site_art', 'preview_file', 'TEXT');
addColumn('site_art', 'info', 'TEXT');
addColumn('request_files', 'preview_file', 'TEXT');
addColumn('request_files', 'info', 'TEXT');
// Companies with several people (16.2): each customer is an account; its people are contacts. Quotes remember who ordered.
db.exec(`CREATE TABLE IF NOT EXISTS customer_contacts (
  id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  name TEXT NOT NULL, title TEXT, email TEXT, phone TEXT, notes TEXT, is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
db.exec('CREATE INDEX IF NOT EXISTS idx_contacts_customer ON customer_contacts (customer_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_contacts_email ON customer_contacts (email COLLATE NOCASE)');
addColumn('quotes', 'contact_id', 'INTEGER REFERENCES customer_contacts(id) ON DELETE SET NULL');
// Every customer gets its main person as a contact (once).
db.exec(`INSERT INTO customer_contacts (customer_id, name, email, phone, is_primary)
  SELECT c.id, c.name, NULLIF(c.email, ''), NULLIF(c.phone, ''), 1 FROM customers c
  WHERE TRIM(COALESCE(c.name, '')) != '' AND NOT EXISTS (SELECT 1 FROM customer_contacts k WHERE k.customer_id = c.id)`);
// New customers get their main person as a contact; editing the customer's name, email or phone updates that person.
db.exec(`CREATE TRIGGER IF NOT EXISTS trg_customer_contact AFTER INSERT ON customers WHEN TRIM(COALESCE(NEW.name, '')) != ''
  BEGIN INSERT INTO customer_contacts (customer_id, name, email, phone, is_primary) VALUES (NEW.id, NEW.name, NULLIF(NEW.email, ''), NULLIF(NEW.phone, ''), 1); END`);
db.exec(`CREATE TRIGGER IF NOT EXISTS trg_customer_primary AFTER UPDATE OF name, email, phone ON customers
  BEGIN UPDATE customer_contacts SET name = NEW.name, email = NULLIF(NEW.email, ''), phone = NULLIF(NEW.phone, '')
    WHERE customer_id = NEW.id AND is_primary = 1 AND TRIM(COALESCE(NEW.name, '')) != ''; END`);
db.exec(`CREATE TABLE IF NOT EXISTS quote_departments (
  quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  PRIMARY KEY (quote_id, department_id)
)`);
// Production tracking (16.3): each department on a job has its own status, press date and person.
addColumn('quote_departments', 'status', "TEXT NOT NULL DEFAULT 'waiting'");
addColumn('quote_departments', 'production_date', 'TEXT');
addColumn('quote_departments', 'assigned_to', 'INTEGER REFERENCES users(id)');
addColumn('quote_departments', 'issue', 'TEXT');
addColumn('quote_departments', 'done_at', 'TEXT');
addColumn('quote_departments', 'updated_at', 'TEXT');
addColumn('quotes', 'blank_status', 'TEXT');            // new, ordered, partial_received, received (NULL = not set up yet)
addColumn('quotes', 'special', 'TEXT');                 // special instructions for production (shown at the top and on the calendar)
addColumn('quotes', 'hold_override', 'TEXT');           // who scheduled it anyway, and why it was on hold
addColumn('quote_items', 'received', 'TEXT');           // JSON { size: count } counted in
addColumn('quote_items', 'customer_supplied', 'INTEGER NOT NULL DEFAULT 0');
addColumn('quote_items', 'supplied_brand', 'TEXT');
addColumn('quote_items', 'supplied_fabric', 'TEXT');
addColumn('designs', 'inks', 'TEXT');                   // JSON [{ color, pms, underlay }]
addColumn('designs', 'print_w', 'REAL');
addColumn('designs', 'print_h', 'REAL');
db.exec(`CREATE TABLE IF NOT EXISTS job_notes (
  id INTEGER PRIMARY KEY, quote_id INTEGER NOT NULL REFERENCES quotes(id) ON DELETE CASCADE, user_id INTEGER REFERENCES users(id),
  department_id INTEGER, text TEXT, photo_file TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
db.exec('CREATE INDEX IF NOT EXISTS idx_job_notes_quote ON job_notes (quote_id)');
// Existing jobs: blanks status from the old single status; each department starts from the job's date, person and progress.
db.exec(`UPDATE quotes SET blank_status = CASE WHEN job_status IN ('new', 'ordered', 'received') THEN job_status ELSE 'received' END
  WHERE blank_status IS NULL AND stage IN ('job', 'invoice')`);
db.exec(`UPDATE quote_departments SET
    production_date = COALESCE(production_date, (SELECT production_date FROM quotes q WHERE q.id = quote_departments.quote_id)),
    assigned_to = COALESCE(assigned_to, (SELECT assigned_to FROM quotes q WHERE q.id = quote_departments.quote_id)),
    status = CASE (SELECT job_status FROM quotes q WHERE q.id = quote_departments.quote_id) WHEN 'in_production' THEN 'in_production' WHEN 'complete' THEN 'done' ELSE status END
  WHERE updated_at IS NULL`);
db.exec("UPDATE quote_departments SET updated_at = datetime('now') WHERE updated_at IS NULL");
if (!getSettingRaw('calendarsSetUp')) {
  for (const n of ['Embroidery', 'Screen Print', 'Heat Press']) {
    if (!db.prepare('SELECT id FROM departments WHERE name = ?').get(n)) db.prepare('INSERT INTO departments (name) VALUES (?)').run(n);
    db.prepare('UPDATE departments SET production = 1 WHERE name = ?').run(n);
  }
  if (!db.prepare("SELECT id FROM departments WHERE name = 'Office'").get()) db.prepare("INSERT INTO departments (name) VALUES ('Office')").run();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('calendarsSetUp', 'true')").run();
}
// Promo calendar (added after the first three).
if (!getSettingRaw('promoSetUp')) {
  // Reuse a Promo department you may have added yourself (any name starting with "Promo").
  if (!db.prepare("SELECT id FROM departments WHERE name LIKE 'promo%'").get()) db.prepare("INSERT INTO departments (name, production) VALUES ('Promo', 1)").run();
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('promoSetUp', 'true')").run();
}


if (db.prepare('SELECT COUNT(*) AS n FROM departments').get().n === 0) {
  for (const n of ['Embroidery', 'Screen Print', 'Office']) db.prepare('INSERT INTO departments (name) VALUES (?)').run(n);
}

// Uploaded file names arrive as raw bytes that were read the wrong way, so characters like the
// special space in Mac screenshot names ("11.38.14 AM") turned into "â€¯". This puts them back.
function fixFileName(name) {
  let s = String(name ?? '');
  if (/[\u0080-\u00ff]/.test(s)) {
    const t = Buffer.from(s, 'latin1').toString('utf8');
    if (!t.includes('\ufffd')) s = t;
  }
  return s.replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000]/g, ' ').replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

// One-time repair of names already saved before this fix.
if (!getSettingRaw('fileNamesFixed')) {
  for (const m of db.prepare('SELECT id, original_name, label FROM mockups').all()) {
    const on = fixFileName(m.original_name), lb = fixFileName(m.label);
    if (on !== m.original_name || lb !== m.label) db.prepare('UPDATE mockups SET original_name = ?, label = ? WHERE id = ?').run(on, lb, m.id);
  }
  for (const f of db.prepare('SELECT id, original_name FROM request_files').all()) {
    const on = fixFileName(f.original_name);
    if (on !== f.original_name) db.prepare('UPDATE request_files SET original_name = ? WHERE id = ?').run(on, f.id);
  }
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fileNamesFixed', 'true')").run();
}

function getSetting(key, fallback) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.value); } catch { return fallback; }
}

function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, JSON.stringify(value));
}

// North Embedded Checkout payments (16.5): one row per payment page; the token is North's short-lived session.
db.exec(`CREATE TABLE IF NOT EXISTS north_sessions (
  id TEXT PRIMARY KEY, token TEXT, token_at TEXT, ref TEXT, order_number TEXT, amount_cents INTEGER NOT NULL,
  lines TEXT, email TEXT, description TEXT, success_url TEXT NOT NULL, cancel_url TEXT, status TEXT NOT NULL DEFAULT 'open',
  paid_at TEXT, paid_cents INTEGER, auth_guid TEXT, auth_code TEXT, card_type TEXT, card_l TEXT, last4 TEXT, note TEXT,
  test_mode INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`);
db.exec('CREATE INDEX IF NOT EXISTS north_sessions_guid ON north_sessions(auth_guid)');

function logEvent(quoteId, actor, action, detail, ip) {
  db.prepare('INSERT INTO events (quote_id, actor, action, detail, ip) VALUES (?, ?, ?, ?, ?)')
    .run(quoteId ?? null, actor ?? null, action, detail ?? null, ip ?? null);
}

module.exports = { db, getSetting, setSetting, logEvent, DATA_DIR, fixFileName };

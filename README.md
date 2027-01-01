# Shop Quote App (prototype)

Quoting, mockup approval, and customer approval for Anderson Embroidery.
Runs on your own computer for now. Nothing is on the internet yet.

## Run it on your computer

1. Install **Node.js 22 or newer** from https://nodejs.org (choose the "LTS" version).
2. Unzip this folder somewhere, e.g. `Documents/quote-app`.
3. Open a terminal in that folder:
   - **Mac:** right-click the folder in Finder → *New Terminal at Folder*
   - **Windows:** open the folder, click the address bar, type `cmd`, press Enter
4. First time only: `npm install`
5. Start it: `npm start`
6. Open **http://localhost:3000** in your browser. The first visit asks you to create the owner account.
7. Add your logo under **Settings**. It shows on quotes, the customer page, and the sign-in screen.
8. Optional sample customers and quotes: open a second terminal in the folder and run `npm run demo-data`.

Stop the app with **Ctrl+C** in the terminal window.

## What's in this version

- **Employee logins.** Owner and Staff roles. Owners can also edit pricing, settings, and the team.
- **Customers.** Each customer is Retail, Wholesale, or BYU, which decides their price list. You can mark them tax exempt.
- **Price lists.** Each type has its own list, loaded from the 2026 price sheets: screen print, silicone, specialty ink, embroidery, DTF, vinyl and screen-print heat transfers, laser, and patches. Edit them under **Pricing**.
- **Quotes:**
  1. **Designs:** each piece of artwork at one location with one method. Screens and digitizing are charged once per design.
  2. **Garments:** style, color, blank cost, sizes, and which designs go on each garment.
  3. **Other charges:** art time, rush, packaging, names and numbers, and so on.
- **Setup rules.**
  - Screen fees are free when one design runs on more than 200 pieces (Retail) or more than 100 pieces (Wholesale and BYU), counted across all garments.
  - Digitizing can be skipped for a repeat design or a customer-provided file.
- **Customer link.** The customer can view the quote, approve each mockup or ask for changes, and approve the quote. It records who approved and when.
- **Locked prices.** A quote keeps the prices it was built with. If you change a price list, use *Reprice* to update a quote to the new prices.

## Version 2: jobs, invoices, time clock, expenses, reports

- **Stages.** Every record moves Quote → Job → Invoice and keeps its number (#1001 is Quote #1001, then Job #1001, then Invoice #1001).
- **Dashboard.** Your home page. It shows quotes needing a follow-up, approved quotes waiting to become jobs, unscheduled jobs, blanks to order, today's production, jobs due soon, jobs ready to invoice, unpaid invoices, and your assigned jobs.
- **Follow-ups.** Quotes → *Needs follow-up* lists sent quotes with no answer after 5 days (change the number under Admin → Settings). *Log follow-up* takes a quote off the list for another 5 days.
- **Jobs.** Open an approved quote and click *Convert to job*. If the customer approved by phone, use *Convert it anyway* and type who approved it. Set the order-blanks date, production date, due date, department and assignee; the assignee gets a notification. Change status as the job moves: New → Blanks ordered → Blanks received → In production → Complete.
- **Calendar.** Shows blank orders, production and due dates by month. Filter by department or person, and schedule unscheduled jobs from the side panel.
- **Invoices.** On a completed job, click *Create invoice*. The amounts are locked for reporting. Record deposits and payments (card, check, cash…), and an invoice is marked *Paid* when the balance reaches $0. The customer link shows the invoice and balance.
- **Notifications (bell icon).** Sent when a quote is approved, changes are requested, a mockup gets a response, a job is assigned to you, or (owners) a job is complete.
- **Time clock.** *Clock in* / *Clock out* is in the top bar. Owners can fix missed punches under Time. Set each employee's department and optional hourly rate under Admin → Team.
- **Expenses.** Anyone can enter expenses, with an optional receipt photo, job and department. Owners see all expenses; staff see their own.
- **Reports (owners).** Sales, sales tax, time & labor, expenses, and job profit, for any date range. Use *Print* or *Download CSV* to open them in Excel.

Updating from version 1: stop the app, replace the files (keep your `data` and `uploads` folders), and start it again. Your existing quotes carry over.

## Version 3: positions, permissions, and department calendars

- **Positions.** Every employee has a position: Production, Graphic Design, Sales, Dept Manager, Manager, or Owner. Set it under Admin → Team.
- **Permissions.** Owners decide what each position can see and do under Admin → Positions & permissions. The starting setup:
  - Production sees jobs as **work orders** (sizes, designs, mockups, dates, no prices) and can't change anything.
  - Graphic Design, Sales, Dept Manager, Manager and Owner can make changes.
  - Sales and up handle invoices and payments.
  - Dept Managers see reports for their own department only.
  - Managers and Owners see all reports, pricing, team, and settings.
  - Only Owners and Managers can add employees, and only an Owner can create another Owner or change permissions.
- **Calendars.** Calendar has tabs: All jobs, Embroidery, Screen Print, Heat Press.
  - When a quote becomes a job, it's put on a calendar automatically from its designs (embroidery → Embroidery; screen print/silicone → Screen Print; DTF/vinyl/transfers → Heat Press). A job with two kinds of decoration goes on both.
  - Change a job's calendars with the checkboxes on the job. The dashboard warns about any job that isn't on a calendar.
  - People in a production department open to their own calendar and job list first.
  - Add or rename calendars under Admin → Team & departments (the "Calendar" box), and change which decoration goes where in the table below it.

## Version 4: online quote request form

- **Quotes → "Request form: link & embed"** gives you:
  - A **link** to share anywhere: Facebook, Messenger, forums, texts, email signatures. Facebook shows your logo in the preview.
  - An **embed code** to paste into a "Custom HTML" / "Embed" block on your website.
- **When a customer submits a request:**
  - It becomes a quote marked **New request**, with their contact details filled in and their artwork attached.
  - It's matched to an existing customer by email or phone, or a new Retail customer is created.
  - Staff who can edit quotes get a notification, and the request shows at the top of the dashboard.
- **Spam protection:** a hidden trap field, a minimum time on the page, and a limit of 5 requests per hour per connection.
- **These links only work for customers once the app is online.**

## Version 5: promo products

- On any quote, **"+ Add a promo product"** adds a flat-price item with no sizes and no decoration pricing (pens, koozies, mugs, drinkware, and so on). Enter:
  - Supplier, item #, description, color, and imprint notes
  - Quantity, price each, and an optional one-time setup fee
  - Optionally your cost. It's staff-only and shows your margin, and the Markup % box fills in the price from it.
- Promo products can be mixed with apparel on the same quote. They don't affect design piece counts or screen-fee waivers.
- Jobs with promo products go on the **Promo** calendar automatically. If you'd already added a department whose name starts with "Promo", that one is used.
- **Fix:** the screen-print "Non-standard location" upcharge on Retail (+$0.75) and BYU (+$0.50) was being added as $0. It's now charged correctly.

## Version 6: email and texting

- **Send to customer** panel on every quote and invoice:
  - **Email** sends a branded email from your Google Workspace address, with your logo, the total, and a "View & approve" button. It shows up in that account's Sent folder, and replies go to your inbox. Emailing a draft or request also marks it as sent.
  - **Text it (Podium)** gives you a ready-to-paste message with the link. Paste it into Podium, then click "Mark as texted." (Sending directly through Podium can be added once Podium approves API access.)
  - **Copy link only.**
- **Set up:** go to Admin → Settings → **Email settings**. Enter your Workspace address and a Google **app password**; the steps are on that page. Then click "Send test email."
- **The app's web address** (also on that page) is what links in emails and texts use. Leave it blank until the app is online.
- This version adds a new component, so run `npm install` when updating.

## Box labels (4x6 Dymo)

- On any job, click **🏷 Print box label**. It's also on the work order and next to each job on the Jobs list.
- Each label shows the job number in large print, the customer, the job title, due and production dates, the department, total pieces, what's coming in (style, color, supplier), and a large **BOX ___ OF ___** area to write in.
- Choose how many labels to print. You can also check "Fill in box numbers for me" to print 1 of 6, 2 of 6, and so on.
- **The first time you print**, pick your Dymo printer, set paper size to **4 × 6 in**, margins **None**, scale **100%**, and turn off headers and footers. The browser remembers these settings.

## Your data

Everything is stored in the `data` folder (`app.db`), and uploaded mockups are in `uploads`.
To back up, copy both folders. To start over, stop the app and delete both.

## Putting it online (Render)

The app runs on Render (render.com) and updates itself from GitHub. Expect to pay about $7–9 a month: the Starter web service plus a 5 GB disk.

**One-time setup**
1. Create a free GitHub account, make a **private** repository called `aspen-quotes`, and upload this folder to it. Leave out `node_modules`, `data` and `uploads`; the `.gitignore` file already skips them.
2. Create a Render account and sign in with GitHub. Choose **New + → Blueprint**, then pick the `aspen-quotes` repository. Render reads `render.yaml` and sets up the web service, disk and settings. Approve the plan.
3. When the deploy finishes, open the `…onrender.com` address Render shows you and create the Owner account. The first-run page asks for a **setup code**. Find it in Render under your service → **Environment** → `SETUP_TOKEN` (click the eye icon). Strangers can't claim the shop without that code.
4. **Your own address:** in Render, go to the service, then **Settings → Custom Domains → Add**, and enter `app.aspenbrandworks.com`. Then in GoDaddy, go to **My Products → Domains → DNS** and add a **CNAME** record: Name `app`, Value the `…onrender.com` address Render gives you. Render adds the HTTPS certificate on its own, usually within an hour.
5. In the app, open **Admin → Email** and set the public web address to `https://app.aspenbrandworks.com`, so links in emails and the request form point to the right place.

**Updating:** replace the changed files in the GitHub repository. Render redeploys within a few minutes. The site goes down for about 30 seconds while it restarts, and your data on the disk is kept.

**Backups:** the app makes a backup every night and keeps the last 7 on the Render disk. Render also takes its own daily disk snapshot. Once a week, go to **Admin → Backups → Download a fresh backup** and save it somewhere off Render, such as Google Drive.

## Importing customers from Printavo

In Printavo, go to **My Account → Import/Export Data → Export → Customers**. In this app, go to **Customers → Import from Printavo / spreadsheet**, upload the file, check the preview, choose the customer type, and import. Customers whose email or phone already exists are skipped, so running the same file twice is safe.

## Security notes (version 7)

- Email settings (and the Google app password) are owner-only. If the email address or mail server changes, the app password must be typed again.
- A wrong password 5 times locks that account for 15 minutes, but only from that internet connection.
- The online request form allows 3 files of 10 MB each, 5 requests per hour per connection and 40 a day overall. It stops taking files if the disk gets low.
- Once a customer approves a mockup, they can't change that answer from their link. Ask them to call, or upload a new version.
- Run `npm test` before every update to check pricing rules and permissions.

## 2-step sign-in (version 8)

Admin → **Sign-in security** (owner only).
1. While at the shop, click **Add this connection**. Sign-ins from the shop's internet connection need only a password.
2. Check **Require a code when signing in away from the shop**. Then choose whether a device that passed the check is remembered for 30 days, or asked every time.
3. Everyone else gets a 6-digit code after their password. The code comes from an **authenticator app** they set up under My account (recommended), or by **email** to their sign-in address.
4. Someone who signs in at the shop and then takes the device home is asked for a code at that point.
5. Lost or new phone: Team → **Reset 2-step** next to their name.

Text-message codes will be added once Podium or Twilio texting is connected.

## Version 9

- **Changing invoiced jobs:** Owners and Managers can change approved jobs and invoices without voiding or reopening them. The invoice total and paid/unpaid status update, and every change to the total is recorded in the activity history. Only Owners and Managers can void invoices. The permission is "Change approved jobs and invoices without reopening them" on Admin → Positions & permissions.
- **Calendar:** Day, Week and Month buttons. Each production entry shows estimated hours, and each day shows its total. Click a day number to open that day.
- **Time estimates:** every job gets an estimated production time from its designs and quantities. Embroidery uses a changeover per design plus runs on the 8-head; screen print uses setup per screen plus seconds per piece. Change the rates on Admin → Production times, or type your own hours on any job.
- The promo product form now sits below the garment form on quotes.

## Version 10: statements, late interest, A/R aging

- **Monthly statements:** on the 1st, Owners and Managers get a notification and a dashboard card. Go to **Invoices → Statements**, review the list, preview anyone, uncheck anyone, then **Send statements**. Customers with an email get it by email with a link to view and print it. Everyone else goes into one printout for mailing. Nothing is sent until you click. You can also skip a month.
- **Aging:** Current, 1–30, 31–60, 61–90 and Over 90 days past the invoice due date.
- **Late interest:** when monthly statements are sent, 12% a year (1% a month) is added on what's still unpaid on invoices more than 30 days past due. It's never charged on earlier interest, and never twice in the same month. You can change the shop rate and the number of days on the Statements page. Each customer can have their own rate on their Edit page (blank = shop rate, 0 = none). Waive a charge from the invoice's Payments section.
- **Any-time statement:** Customer → **Statement**. Print it or email it. This doesn't add interest.
- **A/R aging report:** Reports → **A/R aging**. What each customer owes by age, with optional invoice detail. Print it or download it for Excel.
- New permission: "Send statements, set interest rates and waive interest" (Owner and Manager).

## Version 11: API keys and the phone app

**API keys** (Admin → API keys, owner only). Each key acts at a position's level, Sales by default, using the permissions on Positions & permissions. Software can find and create customers and create, price and edit quotes. Quotes start as drafts, and Owners and Managers are notified. A key is shown once and only a scrambled copy is kept. You can turn a key off instantly or limit it to certain internet addresses. Each key can make 120 requests a minute. **How to use the API** is a printable guide for whoever connects software.

**Phone app.** Open the site on a phone and add it to the home screen:
- **iPhone (Safari):** Share button → **Add to Home Screen**.
- **Android (Chrome):** ⋮ menu → **Add to Home screen** (or **Install app**).

It opens full-screen with the Aspen icon and a tab bar along the bottom. Pages are never stored on the phone. If there's no signal, it shows an "offline" notice.

## Version 12: location on clock in/out

When someone clocks in or out from a phone, the phone's location at that moment is saved with the punch. It isn't tracked at any other time, and each phone asks permission first. On the Time page, Owners and Managers see "At shop", "2.3 mi away" (with a map link), "Shop Wi-Fi" or "Location blocked". Employees see only their own. Settings are at Admin → **Time clock location** (owner only):
- Save the shop's location with "Use my current location" while at the shop.
- Ask phones only (the default), all devices, or never.
- Optionally require location on phones. Clocking in on the shop's Wi-Fi is always allowed.

## Version 13: SanMar and S&S

**Connect:** in Render → Environment, add `SANMAR_CUSTOMER_NUMBER`, `SANMAR_USERNAME`, `SANMAR_PASSWORD` and `SS_ACCOUNT_NUMBER`, `SS_API_KEY`. Then go to Admin → **Suppliers** → **Test connections**.

**Find a style:** on a quote's garment form, type a style and color, like `NL6210 blue`, `PC54 navy` or `gildan 5000 black`. SanMar is checked first, then S&S. Pick a shirt from the pop-up to fill in the supplier, style, color, description and your cost. Each size shows how many are in stock, and sizes that style isn't made in are greyed out. Changing the style or color by hand unlinks the garment from the supplier.

**Order blanks** (on a job; Owner and Manager by default, permission "Order blanks from SanMar and S&S"):
- Quantities start at the job's sizes and can be changed, for example to add overs. Short stock is flagged.
- **S&S:** the order goes straight to S&S, with the job number as the PO. It starts in **test mode**: S&S checks the order and cancels it. Switch to live under Admin → Suppliers, where you also set the ship-to address, shipping method and confirmation email.
- **SanMar:** download or copy the list, enter it on SanMar.com, then click **Mark SanMar blanks ordered**. Ordering straight to SanMar will be added once SanMar approves purchase-order access and sends their order guide.
- Placing an order marks the job "Blanks ordered" and sets the order date.

## Version 14: Archive

Owners and Managers (permission "Archive and restore customers, quotes, jobs and invoices") can archive from any customer, quote, job or invoice page, or several at once with the checkboxes on each list.
- Archived items are hidden from the lists, the dashboard, the calendar, follow-ups and the new-quote customer picker. Nothing is deleted.
- Each list has an **🗄 Archived** tab to find them and restore them.
- Invoices with money still owed can't be archived. Archived invoices still count in sales reports, A/R and statements.
- An archived customer who sends a quote request is restored automatically.

## Version 14.2.1: Fuller quote requests, readable by AI
- The request form now asks, for up to 3 items: what it is, color and style number (optional), plus one Qty for the whole request. It also asks where the design goes (Front, Back, Left chest, sleeves…) and the design colors.
- The customer's notes are copied into the quote's notes field.
- Staff see all of it in the request panel on the quote.
- The API returns a `request` object on each quote with everything the customer entered (items with color and style, one `quantity`), plus a download link for each artwork file (`GET /api/v1/quotes/{id}/files/{fileId}`, or `?format=base64` for AI tools). List new requests with `GET /api/v1/quotes?status=request`.

## Version 14.3: Discounts with a note
- On a quote, the Discount can be a dollar amount or a percent of the subtotal, and needs a note saying why (for example "Returning customer").
- The customer's quote shows it as its own green line, like "Discount: Returning customer (10%)  −$40.00".
- The API reads and sets it with `discount` or `discount_percent`, plus `discount_label`.

## Version 14.4: AI assistants can price and request quotes
Owner → Admin → **AI assistants**. Everything is off until you turn it on.
- **AI connection (MCP server)** at `/mcp`. Works with ChatGPT, Claude, Gemini, Copilot and anything else that supports MCP. Four tools:
  - `get_price_estimate`: Retail prices for a quantity and decorations (and the garment, when a style number is given and SanMar/S&S is connected). Always labeled an estimate.
  - `submit_quote_request`: creates a **New request** quote, exactly like the website form. The AI must confirm details with the person first.
  - `check_quote_status`: with the request number and private status code. It never returns the quote link; that only goes to the customer's own email or phone.
  - `get_shop_info`: contact details, services, turnaround.
- AI tools can't edit, send, approve or delete anything, and never see other customers. No sign-in or cookie is used.
- Limits: 60 calls a minute and 3 new requests an hour per connection; the website form's daily cap covers both; status-code guessing is cut off after 10 misses an hour.
- **Public pages:** `/llms.txt` (summary for AI), `/prices` and `/prices.md` (Retail price list, if you publish it), `/robots.txt`. Business schema markup is on the request form and price list, and the settings page has a copy to paste into your main website.

## Version 14.5: Search
- Search box in the top bar (a 🔍 on smaller screens). Press **/** on any page to jump to it.
- Finds customers by name, company, email or phone (any phone format), and quotes, jobs and invoices by number, title or customer.
- Typing an exact number like **1042** or **#1042** opens that quote, job or invoice directly.
- Each person only finds what their position can see: Production finds jobs only; archived items show up (marked) only for Owners and Managers.

## Version 14.6: Sorting, "customer opened it", clearer design-to-garment links
- **Sort any list:** click a column heading (number, customer, dates, totals, status…) to sort; click again to reverse. Each page remembers your choice.
- **Customer opened it:** the quote page shows "Customer opened it 3 times · first … · last …" (with device), or "Not opened yet". Quote and invoice lists have an **Opened** column. You get a notification the first time. Staff previews and email link-scanners don't count; reloads within 30 minutes count once. The API includes `customer_opened`.
- **Designs on the right garments:** each design shows which garments it's on (or "no garments yet" in red). With more than one design, new garments start with no designs ticked, a second design isn't put on every garment by default, and saving a garment with no design asks first.

## Version 14.7: Underbase screens
- New screen-print designs start with **colors + 1 screen** for the underbase (2 colors = 3 screens, 4 colors = 5). The extra number is set on the Pricing page (0–5, all price lists).
- You can still type a different screen count on any design, e.g. no underbase on white shirts. Existing designs keep their counts.
- Used everywhere screens are filled in automatically: the quote page, the API, and AI price estimates. Screen fees and the production time estimate (10 min per screen) follow the screen count.

## Version 14.7.1: Mockup layout fix
- On the customer's quote, the mockup name and comment boxes always stay inside their box, on any screen size.
- Mockups whose file name is just a long code or a camera name (e.g. "656efcfa…", "IMG_4821") are shown as "Mockup 1", "Mockup 2"…, for staff, customers and notifications. Readable names are kept.

## Version 14.8: Partial style numbers (S&S)
- In the garment style lookup, type part of a style number and matching S&S styles pop up: "50" → Gildan 5000, 5000B, 5000L; "nl62" → Next Level 6210, 6240; "gildan 50 navy" keeps "navy" for the color.
- Pick a style (click or Enter) to see its colors and your prices; keep typing to narrow the color.
- A complete style number still goes straight to its colors. SanMar stays first when it's connected.
- The app downloads S&S's style list (numbers and names only) once a day, so suggestions are instant and don't use up S&S lookups.

## Version 14.8.1: Lookup fixes from the live S&S test
- Typing a number that's a complete style for one brand but the start of others ("500") now lists all of them, exact match first, instead of jumping to one. A complete style plus a color ("5000 black") still goes straight to the colors.
- Fixed: a complete S&S style number could be read by S&S as its internal ID and return a different product (e.g. "500" returned a Bulwark jean).
- SanMar "didn't accept the sign-in" messages now include SanMar's exact words (with sign-in details blanked out), to make setup problems easier to fix.

## Version 15: Team webstores
Turn a quote into an online store where parents or members choose sizes and pay by card; when it closes, every order becomes one job.
- **Create:** on a quote, **Create webstore**. Each garment becomes an item, priced from the quote (garment + decoration + a share of setup, rounded up to the next 50¢). Edit names, prices, sizes, size upcharges and pictures.
- **Settings per store:** address (`shop.aspenbrandworks.com/<name>`), close date, welcome message, pickup and/or shipping (with a shipping charge), fundraising added to each item ($ or %), names/numbers with a fee, sales tax rate or tax-exempt, coach's email.
- **Parents:** a phone-friendly store with a cart; they pay on Stripe's secure page (the app never sees card numbers) and get an email receipt.
- **Staff:** live sales, pieces, fundraising, sizes ordered per item, the order list, a CSV handout list, QR code.
- **Closing:** stores close themselves after the last day (staff and the coach are told), then **Make the job** creates one job with every paid size, the quote's designs and mockups, and the names/numbers list.
- **Safety:** prices are always recalculated by the app (a tampered browser can't change them); payments are confirmed with Stripe directly and by Stripe's signed notifications; drafts are hidden from the public; on the shop address only store pages exist.
- **Render settings:** `STRIPE_SECRET_KEY` (test key `sk_test_…` first), `STRIPE_WEBHOOK_SECRET` (recommended), `SHOP_HOST=shop.aspenbrandworks.com` once that domain is added.
- New permission **"Create and run team webstores"**: on for Sales, Department managers, Managers and Owners.

## Version 15.1: Webstores drop-down
- The **Webstores** menu item is now a drop-down listing every store (open ones first, with a green dot and the close date), plus **All webstores →** for the full list with sales.
- Each customer's page also has a **🛍 Webstores** button listing that customer's stores.

## Version 15.1.1: Upload check
- **Uploading to GitHub (important):** the app is now over 100 files, and GitHub's web upload takes at most 100 at a time. Upload in two rounds: (1) the `views` folder, (2) everything else. Commit each round.
- The app now checks on startup that every file matches the packaged version (`files-manifest.json`). If an upload went through only partly, Owners and Managers see a warning listing the files, and error pages say so.
- If even the error page can't be shown, a plain page with the error code appears instead of a bare "Internal Server Error".
- 15.1.2: the check ignores `package-lock.json` (Render rewrites it) and hidden files starting with a dot (Macs hide them, so they're often not uploaded).


## Version 15.2: Deposits, card payments and charge accounts

- **Required deposits.** Every quote has one: the default in Admin → Payments & deposits (50% to start), or a % or $ amount staff set in the quote's Totals box. A quote can't become a job until the deposit is paid, unless someone with "Start a job before its required deposit is paid" (Owners and Managers by default) checks "Start without the deposit". That is logged.
- **Card payments.** Customers can pay the deposit after approving, and invoice balances, from their link. Staff can also take a card in the shop: Payments → "Take a card payment in the shop" opens Stripe's card page on the shop's screen. Each payment records itself in Payments. Stripe test mode works for all of this.
- **Charge accounts** (BYU and other customers who pay on invoice). On the customer's page, Owners and Managers turn on Charge account and set a credit limit. Approvals that would put the account over its limit are refused, both on the customer's link and when staff start the job. Charge accounts need no deposit unless one is set on the quote.
- New permissions: "Take card payments in the shop…" (Sales and Department managers have it by default), "Start a job before its required deposit is paid" and "Set up charge accounts and credit limits" (Owners and Managers).
## Coming next

Sending quotes by email and text, Stripe payment links with paid notifications, unpaid invoice follow-up, sales and sales tax reports, SanMar and S&S live pricing, and hosting it online.

## Version 15.2.1: Webstore picture fix

- Replacing an item's picture in a webstore now shows the new picture right away. Before, the browser kept showing the old one for up to an hour.
- New stores give each item its own mockup: one whose name or label mentions the item (for example "hoodie"), otherwise the quote's mockups in order.
- Each store item has "Or use a quote mockup…" to pick any picture from the quote, or remove it.

## Version 15.3: Optional items

- Each item on a quote has two checkboxes: **Optional** and **Recommended**. Recommended can only be checked on an optional item, and unchecking Optional clears it.
- Two or more optional items become one "choose one" set. The customer picks with radio buttons on their link, and the total updates. The recommended item (or else the first one) is chosen to start with and counts in the bottom line. The others show their price in (parentheses) with "choosing it makes the total $X".
- A single optional item is an add-on with a checkbox, left out of the total until the customer ticks it.
- Choices lock when the quote is approved. When it becomes a job, the options not chosen are removed (and logged), so work orders, blank orders and invoices only include what the customer picked. Webstores made from the quote skip options not chosen.

## Version 15.4: One-step approval with payment; invoice payment status

- Customers approve the quote and its mockups together: the approval box lists the steps (review mockups, approve, pay the deposit) and has one "I've checked the mockups" checkbox. Each mockup keeps a "Request changes" link. If they asked for changes, they can approve once a new mockup is posted.
- When a deposit is due and card payments are on, the button reads "Approve and pay $X deposit →" and goes straight to Stripe's payment page. If they close it without paying, the quote stays approved and their link shows "Almost done: pay your deposit" at the top. The job still can't start until the deposit is paid.
- Invoices show **Not paid**, **Partially paid** or **Paid** on the customer's invoice (printed too), the staff invoice page and the Invoices list.

## Version 15.4.1: Print buttons

- Customer quote and invoice pages have a "Print or save as PDF" button (it doesn't show on the printout).
- The staff quote, job and invoice pages have a "Print" button that opens the customer's version and the print dialog.

## Version 15.5: Text-message sign-in codes

- Two-step sign-in now offers three ways to get a code: authenticator app, **text message**, and **email**. The code page shows a tab for each one the person has.
- Text codes: each person adds their mobile number under My account → 2-step sign-in. The app texts a code to confirm the number before turning it on. US and Canada numbers only. Texts are limited (30 seconds apart, at most 6 an hour per person) so a stolen password can't run up the bill.
- Email codes need nothing from employees; they work once email sending is set up (Admin → Email).
- Texting uses Twilio. In Render, add TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN and TWILIO_FROM (your Twilio number, like +18015551234). Admin → Sign-in security shows whether it's connected and how many people use each method.
- Team → Reset 2-step now also clears the person's text-code number.

## Version 15.5.1: Owners and Managers can enter an employee's texting number

- Team → Add an employee has an optional "Mobile number for sign-in codes". Each person in the Team list has a 📱 button to add, change or remove their number. So you can set someone up who's never in the shop: they sign in from home and choose "Text me a code".
- The employee gets a text saying who added the number, and the change is logged. Managers can't change an Owner's number.

## Version 15.6: Customer page shows quotes, jobs and invoices

- The customer page list is now "Quotes, jobs & invoices", with tabs: All, Quotes, Jobs, Invoices (each with a count). Click any row to open it in its current stage.
- Columns: Order # (the same number follows an order from quote to job to invoice), Type (on the All tab), Title, Status (quote status, job progress, or Not paid / Partially paid / Paid with Past due), Date, Total, and Balance for invoices. Every column sorts.
- People who can't see invoices don't get the Invoices tab or invoice rows.

## Version 15.7: Create similar quote

- "⧉ Similar" on each row of a customer's Quotes, jobs & invoices list, and "⧉ Create similar quote" at the top of any quote, job or invoice.
- It makes a new draft quote with the same items and sizes, designs (with their screen counts and placements), other charges, notes, discount and deposit, priced with today's price list. A year in the title is bumped to this year.
- Options: keep last time's quantities or clear them; copy the mockups and customer artwork (the customer approves the mockups again); waive setup fees for repeat artwork; or make it for a different customer.
- Payments, approvals, production dates and invoice details are never copied. The original is left unchanged, and both show the link in their history.

## Version 15.8: New employees can sign in the first time

- **First sign-in skips the code once.** A new employee (account made in the last 14 days, never signed in, with no way to get a code yet) gets in with just their password the first time. They go straight to My account and must set up an authenticator app or text codes before anything else opens. After that, codes are required as usual. Owners can turn this off under Admin → Sign-in security.
- **One-time sign-in code.** Team → 🔑 One-time code makes an 8-digit code (shown once; works once, within 24 hours). Tell it to the employee in person or by phone; they choose "Code from the owner". It's the backup for anyone who's stuck.
- **"This is the shop" button.** Admin → Sign-in security lists recent sign-ins that were asked for a code, with their internet address. If one was at the shop, click "This is the shop: add it". The code page also shows the person their address.
- The old dead end ("There's no way to send you a code yet") is gone.

## Version 15.8.1: Ready for Twilio toll-free verification

- New public page /sms: what the sign-in texts are, how employees opt in (with a picture of the form), a sample message, STOP/HELP, and the texting privacy statement. Use it for both links in Twilio's toll-free verification form.
- Consent wording under the phone number box on My account and on the Team page; the first text includes "Msg&data rates may apply. Reply STOP to opt out, HELP for help."
- Deactivating an employee removes their texting number.
- Setup steps under Admin → Sign-in security now describe the toll-free route.

## Version 16.0: The public website (first part)

- A storefront for aspenbrandworks.com, built into the app: home page, category pages (T-shirts, Sweatshirts, Polos, Hats, Jackets & bags, Youth), product pages, "Search all apparel", and pages for signs, promo products and team stores. Clean, mobile-friendly design.
- **Products:** Admin → Website. "Load the 46 starter styles" adds the list from the product sheet. Colors, sizes and front/back photos load from S&S and SanMar (the brand picks the right style when two brands share a number) and refresh daily. Add, edit, hide, reorder and mark favorites there; edit the home page text and an announcement bar.
- **Prices:** each product shows "From $X each for 48 with a 1-color print" (or embroidered logo), worked out from your Retail price list.
- **Search all apparel:** any style either supplier carries, with photos; each links to the quote request form with the style and color filled in.
- **Get a quote for this** on each product fills in the request form. The online designer, cart and checkout come next.
- **Its own address:** the site answers at aspenbrandworks.com and www (change with the SITE_HOSTS setting in Render). There, staff pages don't exist. Until the domain points here, preview at app.aspenbrandworks.com/site.
- Supplier photos are served through the site (cached), so customers' browsers only talk to your site.
- New permission: "Manage the public website" (Owners and Managers).

## Version 16.0.1: S&S photos on the website

- S&S product photos now show. S&S forwards its photo addresses from www.ssactivewear.com to cdn.ssactivewear.com, and the website refused to follow forwards. It now uses the cdn address and follows a forward only to another supplier photo address. Photos already loaded work without reloading.

## Version 16.1: Online designer, cart and checkout
- **Product pages are now a designer.** Customers pick a color, upload their logo, choose up to 3 spots (full front, left chest, back, hat front and so on, set by the garment's template), pick screen print or embroidery and ink colors, size the logo with a slider, and enter sizes. The price updates as they go, from your Retail price list, setup included.
- **Embroidery is priced by stitches from the logo's real size and shape:** a 3.5″ × 1.5″ logo is about 7,000 stitches (about 1,333 per square inch). Embroidery bigger than the price list's top stitch level asks for a quote instead.
- **Cart and checkout.** Pickup is free; set a shipping fee under Website → Online ordering to offer shipping. Payment goes through Stripe (test mode until you switch keys). Without Stripe set up, orders come in as quote requests.
- **Each paid order becomes an approved quote:** customer (matched by email or created), items, designs with the customer's size and stitch estimate, the customer's mockup (marked approved), the logo files, the card payment, and a notice to staff. The customer gets a confirmation email if email is set up. The quote is then turned into a job as usual, after your proof.
- **Print areas:** Website → product → Edit → Print areas. Drag boxes to move them and drag the corner to resize them, for that product only.
- Website → Online ordering: minimum pieces (default 12), shipping fee, and the latest website orders.
- Uploaded logos that never become part of an order are removed after 30 days; carts after 60 days.

## Version 16.1.1: Move the logo anywhere in the print area
- Customers drag their logo (or use the arrow keys) anywhere inside the dashed print area. It can't go past the edges, even when they make it bigger. "Center it" puts it back in the middle.
- The saved mockup shows the logo where they put it, and each design's notes tell the art team where it sits, for example "Placed centered side to side, 1.5 in below the top of the area (print area 12 × 12 in)."

## Version 16.1.2: SanMar color dots
- SanMar color dots now use each color's own square (colorSquareImage) instead of the style's whole color chart (colorSwatchImage). After uploading, press "Reload all colors & photos" on Admin → Website, or wait for the daily refresh.
- A color with no square and no color code shows a close-up of its shirt photo instead of a gray dot.

## Version 16.2: Companies with several people, logo previews, card fee, artwork downloads
**Companies with several people**
- Each customer can have several people (Customers → a customer → People): add, edit, make main contact, remove. The main contact is kept in step with the customer's name, email and phone.
- Every quote, job and invoice stays under the company and remembers who ordered it ("Ordered by" on the quote; change it there). Emails and texts for a quote go to that person.
- New quote: pick the company and the person. "+ Quote" next to a person starts one for them.
- Customer list: sorted by company name, with each company's people; search finds a company by any of its people.
- Customer page: filter the history by who ordered.
- Merge a duplicate (Owners/Managers, or anyone who can archive): its people, quotes, jobs, invoices, webstores and statements move to the company you pick; the duplicate is archived.
- Website orders and quote requests find the person at their company by email or phone. A new person who types the name of a company you already have is added as their own customer with a note on the quote, so nobody can put orders on BYU's account just by typing "BYU Bookstore".

**Logos on the website**
- PDF, Illustrator (.ai, saved with PDF compatibility, Illustrator's default) and SVG logos now show on the shirt. The customer's browser draws them with PDF.js (public/vendor/pdfjs, Apache 2.0). EPS files can't be shown in a browser; the customer is asked for a PDF or PNG if they want to see it.
- The designer counts the logo's colors, and screen printing starts at that many ink colors (the customer can change it). Photos and shaded logos get a note that we'll confirm.
- Logos on a solid background (like a JPG on white) get a "Remove the background" option, checked by default. The design notes tell the art team.
- Fixed: logos looked see-through on the website because the shirt photo's blending also applied to the logo. They now show exactly as they'll print.

**Artwork on quotes, jobs and invoices**
- Every quote with customer files (website orders too, which didn't show before) has a "Customer's artwork" card: previews on a checkered background (to show see-through areas), the colors found, solid background warnings, Download for each file, and **Download all** (one zip of the originals).
- Production staff (who see jobs) can now open and download artwork too.

**Credit card fee**
- Admin → Payments & deposits → Credit card fee: a % (at most 3%, Visa's limit) for the customer types you tick (Wholesale by default). It's off until you set it.
- The fee shows on the pay button, on Stripe's page as its own line, and on "Take a card payment" in the shop. Payments show the fee beside the amount; the invoice balance is unaffected.
- Fees aren't allowed on debit or prepaid cards: after each payment the app asks Stripe what kind of card it was and refunds the fee automatically if it wasn't a credit card.

## Version 16.2.1: Designer fits on a desktop screen
- On wide screens (900px and up) the shirt preview, price and Add to cart stay on screen while the options scroll beside them, so the logo can be seen while sizing it. Add to cart no longer floats over the options.
- The size slider shows the logo's size in inches (for example 3.5″ × 1.5″) and updates as it moves.
- Colors fold down to the chosen one; "Change color" opens them all again, and picking one folds them back.
- Phones keep the normal scrolling layout, with the price and Add to cart after the options.

## Version 16.2.2: Full front or left chest
- On the designer, Full front and Left chest are either-or: ticking one unticks the other, with a short note. The back can still be added. The server enforces it too.

## Version 16.2.3: Suggestions while typing
- Type 2 or more letters in a search box and matching people (with their company), companies and orders pop up; click one (or use the arrow keys and Enter) to open it. Matches a name, email or phone number anywhere in it ("mi" finds Mike, Mikayla and Smith).
- Works in the top search box, on the Search page, on Customers, and on New quote, where picking a person fills in the customer and who's ordering.
- Each person only sees what their position allows (production staff get order numbers, not customer details). Archived customers aren't suggested.
- The full search results page now also finds companies by any of their people.

## Version 16.3: Production tracking (the "must have before we switch" list)
**Combo jobs: each department on its own.** Every calendar a job is on (Screen Print, Embroidery, Heat Press…) has its own status, production date, person and issue reason, under Production on the job page and on the work order. Each department shows on its own day on the calendar. The job is complete when every department is Done ("Part done, waiting on another department" until then).
- Department statuses: Waiting, Screens burned, Ready to print, In production, Partially complete, Production issue (needs a reason; managers are notified), Done.
- New job statuses: Partially received, Screens burned, Ready to print, Partially complete, Production issue, Part done (waiting on another department).

**Shop floor updates from the work order.** A new permission, "Update jobs from the work order", is on for Production by default. It lets them change their department's status, count blanks in, and add notes and photos (phones open the camera). Dates and assignments still need "Schedule, assign and change jobs".

**Count goods in by size and color.** Enter what arrived per size ("Everything came in" fills it all). Short sizes are flagged ("2XL 4 of 5"), and the blanks status becomes Partially received or Blanks received. Everyone on the job is notified when it's all in.

**Holds.** A job with a mockup that isn't approved (or no mockup) or blanks that aren't all in is On hold: it can't get a production date unless someone with the new "Schedule a job that is on hold" permission (Managers and Owners) checks "Schedule anyway". The override is recorded. Holds show on the jobs list, calendar, job page and work order.

**Dates.** The order-by date fills itself in 5 days before the first production date when it's empty. A due date is now required to turn a quote into a job; jobs without one show "No due date".

**Ink and size details.** Under each design: one line per ink color with PMS and underlay, plus the print width and height. These can be added after approval (they don't change the price), show on the work order, and warn if the number of ink lines doesn't match the screens priced.

**Customer-provided garments.** "The customer is bringing these garments" on a garment removes the garment charge and asks for the brand/style and fabric. The customer has to accept the customer-goods terms when approving.

**Fixes**
- Search also finds garments (style, color, brand), design names and locations, ink colors and PMS, notes, special instructions and shop notes.
- Jobs tabs: counts follow the department and person filters, the tabs keep the department, and empty status tabs are hidden.
- A design name that mentions a color the garments aren't ("Black shirts" on Heather Tan) shows a warning.
- Special instructions ("Wants press checks") show at the top of the job page and work order, on the jobs list, and on the calendar (⚑).
- PDF mockups show as a picture on the job page and the printed work order.
- Expenses: the job list only shows invoices to people who can see invoices.
- Box labels show the size breakdown ("S 6 · M 10 · L 10 · 2XL 5").

**Website designer**
- The product photo is never cropped any more (on narrower screens the pinned photo was being cut off, which looked zoomed in). It starts small enough to show the whole garment, with − and + zoom buttons.
- All colors show when the page opens; they fold up only after the customer picks one ("Change color" opens them again).

## Version 16.3.1: Find and merge duplicate customers
- Customers → **⇄ Find duplicates** (Owners/Managers, or anyone who can archive) lists customers that look like the same company: same company name (ignoring capitals, punctuation, "The" and Inc/LLC/Co), same email, or same phone, on the customer or any of its people.
- In each group, pick the one to keep (the one with the most orders is picked first) and tick the ones to merge in; merge all the groups at once. Groups where only the phone matches aren't ticked, so check those yourself.
- On the customer list, tick two or more customers and click **⇄ Merge selected** to merge them by hand.
- Merging keeps every contact person (a person who's on both is kept once), moves quotes, jobs, invoices, webstores and statements, fills in blank details (company name, email, phone, address) on the one you keep, notes any difference in price type or tax exemption, and archives the duplicates.

## Version 16.21.1: "Import from file"

- The Customers page button is now **Import from file** (it was "Import from Printavo / spreadsheet"). The import page still has the steps for getting a file out of Printavo.

## Version 16.21.0: North's full checkout form, webhook signature format

- North's Embedded Checkout Form (its own payment summary, card fields and Pay button, two columns on a computer) now gets the whole payment card and a tall frame, so nothing is squeezed or scrolls inside. The app's own Pay button is hidden for a Form checkout; when North reports the payment done, the app checks it with North and moves on. (A Fields checkout, if North ever offers one, keeps the two-column page with the app's button.)
- North webhooks: the signature header "v1=<hex>" (HMAC of "<timestamp>.<body>" with the private key) is now accepted. In the Checkout Designer, enter the webhook as https://app.aspenbrandworks.com/pay/north (North adds /transaction), and ask North to whitelist it.

## Version 16.20.1: North card fields sized to fit

- The payment page now listens for North's resize messages (checkout.onResize) and sizes North's frame to match, so the card fields aren't clipped or scrolling inside a short box. Use a **Fields** checkout in North's Checkout Designer (just the card boxes) — a Form checkout brings North's own header, summary and Pay button.

## Version 16.20.0: North payment page for computers

- The North card payment page now uses the whole screen on a computer: the shop's logo on top, what's being paid for (line by line, with a big total) on the left, and North's card fields with the Pay button on the right. On a phone it stays one column.

## Version 16.19.3: North webhook signing secret

- New optional Render setting **NORTH_WEBHOOK_SECRET**: the webhook signing secret North shows in its API Keys window (when a webhook domain is set in the Checkout Designer). Webhooks signed with it are accepted; the private key still works too.

## Version 16.19.2: North webhook addresses

- North's transaction webhook is accepted at https://<app address>/pay/north/transaction (the full address to give North) and also at /pay/north, in case North adds /transaction itself. Each is checked against North's signature, and a repeat never records a payment twice.

## Version 16.19.1: Green upload progress

- The upload progress bar uses the logo's leaf green (#61983F), and the "Uploading…" line a darker shade of it so it reads clearly.

## Version 16.19.0: Banner price display, upload progress bar

- Banner page: the big price is the live price for the size, material and quantity chosen (e.g. $384.00), with the rate small underneath ("$8.00 per sq ft · 2 banners"). The largest-size note is in its own blue box, set apart from the bold line with the customer's size and price.
- Artwork uploads on the website (apparel designer, stickers, promo items) show a bold orange-red "Uploading file… 45%" line and a progress bar that fills as the file goes up.

## Version 16.18.0: Laser engraved or full-color DTF on the charger

- The engraved magnetic phone charger now has a Decoration choice: **Laser engraved** (the default, one color, permanent) or **Full-color DTF** at the same price, noted as not as durable long term as laser engraving. The preview switches between one color and full color, and the choice is on the cart and quote line ("…, laser engraved" / "…, full-color DTF").
- Website → Promo products: engraved items have an "Also offer full-color DTF" checkbox, so any engraved item can offer the same choice.

## Version 16.17.1: Design photo only when needed

- The design photo is tucked behind "Use a different photo for the logo preview" and only offered for promo items added by hand. Blank designs (car magnets, banners) draw their own preview, and items that will come from a supplier's system use the supplier's photo for both, so neither gets it.

## Version 16.17.0: Separate display and design photos for promo items

- Each promo item can have two photos (Website → Promo products): a **Display photo** for the promo page, the item's card and the cart, and a **Design photo**, a blank photo customers put their logo on. With no design photo, the display photo is used for both, as before. The dashed logo-area box on the staff form is drawn on the design photo.
- Either photo can be changed or removed on its own. (Car magnets and banners draw their own design preview, so they only have a display photo.)

## Version 16.16.4: Magnet and banner photos, sturdier photo uploads

- Rex's photos are built in: the car magnets show a magnet on a white car door, and the vinyl banner shows a rolled corner with grommets. Each is added once, only where the item has no photo of its own (the drawn car from 16.16.3 is replaced).
- Promo photo uploads: the browser now reads the picture and sends a fresh JPG (or PNG), up to 2,400 px across. Big photos and HEIC photos are converted. If Safari can't read the file (e.g. a photo still in iCloud), it says so instead of "Safari can't open the page". An oversized upload is read to the end before the app answers, so the message shows.

## Version 16.16.3: Car magnet photo

- The car magnet gets a starting photo: a drawing of a car (no brand) with a white magnet on the front door carrying a sample logo. It's added once, only if the item has no photo; upload your own on Website → Promo products to replace it.

## Version 16.16.2: Banner grommets with pole pockets

- Grommets are only drawn on the sides chosen (Top only no longer shows grommets in the bottom corners). Four corners only still puts one in each corner.
- With a pole pocket, that edge's grommets sit on the banner side of the pocket line (just below a top pocket, just above a bottom one), so the pole isn't blocked. The quote line says "grommets on the banner side of the pole pocket line".

## Version 16.16.1: Banner size limit 50 ft × 150 ft

- Banners can be up to 50 ft on the short side and 150 ft on the long side, either way round. The page says so under the size boxes. Both limits can be changed on Website → Promo products.

## Version 16.16.0: Car magnets, custom vinyl banners, cart icon

- **Car magnets, 12″ × 24″:** $69 per set of 2. The preview is a blank white 12″ × 24″ magnet and the whole magnet is the print area. Customers upload a finished 12″ × 24″ design (it fills the magnet automatically) or a logo they move and size, with a Full size button.
- **Custom vinyl banner:** customers type the width and height (feet or inches, 1 ft to 50 ft a side). $5 per sq ft for 13 oz vinyl, or $8 per sq ft for 18 oz heavy-duty. Grommets: every 2 ft all sides (default), top only, top and bottom, left and right, four corners only, or none. Pole pockets: none (default), 3″ top and bottom, or top only. The preview is drawn to the banner's shape with the grommets and pole pockets on it, and the customer can place a logo or use a full-size design.
- The size, material, grommets and pole pockets are written on the quote line (e.g. "Custom vinyl banner, 8 ft wide × 3 ft tall, 18 oz heavy-duty vinyl, grommets every 2 ft, top and bottom, 3″ pole pocket, top only").
- Website → Promo products: a "Sold as" field (e.g. set of 2) for any item; for the banner, the 13 oz and upgrade prices per sq ft and the biggest side; for the magnet, its size.
- The website's cart button is a shopping cart (it looked like a trash can).

## Version 16.15.1: Classic colors in the home page picture

- The home page picture now prefers a navy, black or charcoal hoodie, a white, natural or grey tee and a black or navy hat, so the sample logos read clearly.

## Version 16.15.0: Real apparel photos in the home page picture

- The big home page picture uses real product photos from the website's own styles (S&S and SanMar pictures): a hoodie, a T-shirt and a hat. Each has a made-up sample logo placed in its print area (the same spot the designer uses): a mountain badge on the hoodie, "SUMMIT / TRAIL CLUB" on the tee, a gold patch on the hat.
- It picks featured styles first, a dark hoodie, a light tee and a dark hat when those colors exist, and white or dark ink so the logo shows on the color. To change which styles appear, change which products are featured on Website → Products.
- If fewer than two of those photos are available, the drawn mockup from 16.14 shows instead.

## Version 16.14.0: Home page mockup and 8 categories

- The home page's big picture is now a drawn mockup: a navy hoodie, a cream T-shirt and a black hat, each with a made-up sample logo ("Summit Trail Club", a mountain badge, a patch), so visitors see decorated gear, not blank shirts.
- **Promo products** has its own tile under Shop by category (a tumbler and a bottle). With Stickers that makes 8 tiles, laid out in two rows of 4 (two per row on phones).
- The Stickers tile is light like the others (it was the only dark one).

## Version 16.13.1: PIN required at the shop

- The Time page's big Clock in / Clock out buttons are replaced by **🕒 Clock in/out** (the PIN pad) on shop computers, like the top bar.
- At the shop, clocking in or out without a PIN is turned off: those buttons send people to the PIN pad. Away from the shop nothing changes.

## Version 16.13.0: Simpler PIN clock, 6-digit PINs people pick

- At the shop, the top bar has one **🕒 Clock in/out** button. It opens the number pad; the person types their PIN and the app clocks *them* in, or out if they're already in, no matter who is signed in on that computer.
- PINs are now **6 digits** and each person picks their own under My account (typed twice, plus their password, so nobody can set a PIN on a computer someone left signed in). Easy PINs are refused: fewer than 3 different digits, straight runs (123456, 135791), repeating patterns (123123, 112233), common PINs and dates like birthdays. A PIN someone else already has can't be used.
- A manager can type in a PIN for someone who doesn't sign in (Team page → 🕒 Clock PIN), or turn a PIN off. Picking a PIN is limited to 5 tries an hour.
- 4-digit PINs from 16.12.0 no longer work; pick a new 6-digit one.

## Version 16.12.0: PIN time clock at the shop

- On a computer at the shop that's already signed in, the top bar shows **🕒 Time clock**. Click it, click **Clock in** or **Clock out**, and type a 4-digit PIN. No username or password. The screen says "Melody, you're clocked in at 8:02 AM" and resets for the next person.
- "At the shop" means the shop's internet connection (Admin → Sign-in security → shop networks). Anywhere else the PIN does nothing, and people sign in with their username and password to clock in, as before.
- PINs: a manager makes one on the Team page (🕒 Clock PIN), or each person gets their own under My account. The app picks the PIN (no 1111, 1234 or years) and shows it once; only a keyed hash is stored. Making a new PIN stops the old one. Managers can also turn a PIN off.
- Five wrong PINs lock the PIN clock on that computer for 5 minutes, and the lock is written to the activity log.
- PIN punches show as **Shop PIN** on the Time page. They use the person's usual department.
- The owner can turn the PIN clock off under Admin → Time clock location (on by default).

## Version 16.11.1: Simpler "add more" tip

- The designer's price tip no longer names a size: "Add 4 more and pay $12.00 less in total" (the Add button still adds them to a size already picked, which the customer can change).

## Version 16.11.0: Price sheet fixes

Sixteen prices that broke the pattern of the 2026 price sheets, checked with Rex (lib/pricefixes.js):

- **Retail:** screen print 6 colors at 50+ $6.70 → $5.70; DTF 10×10 at 25+ $5.75 → $7.75; DTF 14×14 at 25+ / 50+ $9.55 / $8.80 → $9.75 / $9.00 (wholesale + $0.20); vinyl 12×6 at 25+ $9.25 → $8.00; vinyl 12×12 at 25+ $11.25 → $10.00 and at 250+ / 500+ / 1000+ $7.00 / $6.75 / $6.25 → $8.00 / $7.75 / $7.25; patch up to 1″ at 500+ $2.55 → $1.55; patch 3.51–4″ at 50+ $12.35 → $10.35.
- **Contract wholesale:** screen print 6 colors at 6+ $14.00 → $13.90; vinyl 12×12 at 1+ $13.20 → $11.50.
- **BYU:** vinyl 12×12 at 1+ $13.20 → $11.50; screen print 1 color at 76+ / 100+ $1.30 / $1.15 → $1.28 / $1.11.
- The saved sheets on the Pricing page get the same fixes once, on the first start, only for cells that still have the old price (anything edited by hand is kept). The changes are listed in the activity log. Quotes already made keep their prices.
- Every sheet now passes the checks: more pieces never cost more each, bigger options never cost less, wholesale and BYU never above retail.

## Version 16.10.0: Promo products: logo preview and volume pricing

- **See it before ordering:** each promo product's page shows its photo with a dashed imprint area. Customers upload their logo (PNG, JPG, SVG, PDF or AI), see it on the product, drag it inside the area and size it. A solid background can be removed. Engraved items (the charger) preview in one color, the way they engrave.
- **The preview goes with the order:** it shows in the cart and lands on the quote as an approved mockup ("Customer's online preview"), next to their artwork file.
- **Volume pricing:** per product, "25 = 35.00, 100 = 32.50" (from that many pieces, that price each). The page shows the price table, highlights the customer's row, and suggests the next break when it costs less in total ("Order 25 and pay $61.00 less"). The list shows "From $32.50 each".
- **Website → Promo products:** the volume pricing box, the imprint area (left, top, width, height in % of the photo, with a live dashed box over the photo) and the preview style (full color or one color/engraved). The minimum quantity is the first price row.

## Version 16.9.0: DTF on the website, lower minimums, cheaper-method tips

- **DTF (full color)** is offered on the website wherever screen print is, priced from the DTF price list. The DTF size (4×4, 8×8, 10×10, 14×14) is the smallest one the customer's logo fits. Turn it off on Website → Online ordering.
- **Minimums:** 4 pieces when every logo is DTF or embroidery, 12 for screen print (a product's own minimum still sets its screen print minimum). Both are on Website → Online ordering. The product page says "From 4 pieces with DTF or embroidery; screen print from 12."
- **Notes on the buttons:** each decoration shows its minimum ("Screen print · 12+", "DTF (full color) · 4+").
- **Tips:** under 12 with screen print, "With 6 pieces, DTF works: $100.32" with a Switch button. When the other of screen print or DTF costs less, "This might be cheaper with screen print: $663.00, $615.00 less" with a Switch button.
- DTF website orders come in with DTF designs, so they land on the Heat Press calendar at 1.5 min per piece per location.

## Version 16.8.2: Promo photo uploads explain themselves

- Promo product photos can be up to 20 MB (was 8 MB).
- A photo that can't be used now says why instead of quietly saving the item without it: an iPhone HEIC photo (save it as a JPG first), a file that isn't a PNG, JPG or WebP, or one that's too big. The rest of the item's changes still save.

## Version 16.8.1: A line under the website logo

- The website header shows a small line under the logo: "By: Anderson Monograms" (Website → Website text → "Line under the logo"; change it or clear it).
- New checkbox there: "Show only the logo", to hide the shop name next to the logo when the logo already spells it out.
- The website logo is the shop logo from Admin → Shop settings, so changing it there changes the website too.

## Version 16.8.0: Heat press times, promo jobs to Melody, promo products on the website

- **Heat press estimates:** DTF, vinyl and screen-print transfers take 1.5 minutes per piece, per print location (a front and a back = 3 minutes a shirt). Changeable on Admin → Production times. These hours count on the Heat Press calendar and toward fully booked days.
- **Promo jobs:** no production time. They get an order date (7 days before the customer's due date, changeable) and show on the Promo calendar on that day. Promo never fills a day.
- **Melody gets promo and sticker jobs:** the Promo department is assigned automatically to the first active team member named Melody (or whoever is picked on Admin → Production times).
- **Website sticker orders** now come in as promo product lines, so they go to Promo and Melody too.
- **Promo products on the website:** an engraved magnetic phone charger (Lion Energy, $39) and a 33″ × 87″ pull-up banner ($149), with "More items are coming soon" and a free-quote link. Customers pick a quantity, upload their art and check out with the same cart. Orders come in as promo product lines with the artwork attached.
- **Website → Promo products:** add, edit, hide or remove items (name, price each, minimum, pieces per shipping box, photo, description, whether artwork is required, artwork note). Ready for a supplier catalog such as SAGE later.

## Version 16.7.0: Shipping by the box

- **Shipping = boxes × a price per box** (Website → Online ordering → "Shipping per box"; empty = pickup only).
- **Boxes are estimated from the cart:** each category has a number of pieces that fit in a box (tees 50, long sleeves 40, youth 60, polos 35, hoodies/crewnecks/quarter-zips 7, jackets 6, hats 30, bags 25, all changeable), and a product can have its own number. Each item fills its share of a box; the shares are added up and rounded up (25 tees + 7 hoodies = 2 boxes). Each sticker order takes 1/10 of a box (changeable).
- The cart shows the estimate, checkout offers "Ship it: 2 boxes × $12.00 = $24.00", and the order's quote gets a "Shipping (2 boxes × $12.00)" line.

## Version 16.6.2: Sticker prices always show

- The pricing sheet's rates are used unless sticker prices were saved under the new model, so a sticker settings page saved on 16.6.0 (with no prices) no longer leaves the stickers saying "coming soon".

## Version 16.6.1: Sticker prices from the pricing sheet

- **New price model, from Rex's sticker pricing sheet (Dec 30, 2026):** for each kind and quantity break, a fixed charge per order plus quantity ÷ 144 × (rate 1 × the first 4 sq in of each sticker + rate 2 × the part from 4 to 25 sq in + rate 3 × the part above 25 sq in). Amounts between breaks use the break below, but never cost more than a bigger break. Checked against all 618 "Our matched total" prices in the sheet: every one matches to the cent.
- **The sheet's rates are built in**, so sticker prices are live as soon as this is uploaded. Rectangle/square and circle share rates, as in the sheet.
- **Size limits from the sheet:** 0.75″ up to 36″ × 24″ (circles up to 24″ × 24″; transfers 1″ to 15″). Bumper stickers come in 7.5″ × 3.75″, 11.5″ × 3″ and 15″ × 3.75″, plus custom.
- **Website → Stickers:** one table per kind (fixed charge and three rates per break), size limits, its own set sizes, an "adjust every price" % and a minimum order. Paste rows straight from the sheet's Rates tab; download the current prices in the same layout.
- Prices typed in under 16.6.0 (one number per break) are replaced by the sheet's rates.

## Version 16.6.0: Stickers on the website

- **Signs became Stickers** in the website menu, home page and footer (old /signs links go to /stickers).
- **Six kinds:** custom cut, rectangle/square, circle, clear, bumper and transfer stickers, each with its own page.
- **Sizes:** 2″×2″, 3″×3″, 4″×4″, 5″×5″ or a custom size (quarter inches, 1″ to 24″). The same sizes for every kind.
- **Price list on each page:** pick a size and the page shows the price for 25, 50, 100, 250, 500 and 1,000 (and any other amount), with the price each.
- **Pricing:** dollars per square foot, per kind and per quantity break: width × height ÷ 144 × quantity × rate. An amount between breaks uses the break below. Optional minimum order. The server works out every price; the browser can't change it.
- **Artwork upload is required** before adding to the cart. The file goes on the order for the art team, with any notes.
- **Same cart and checkout** as apparel (Stripe or North). The order becomes a quote with the stickers as a charge line.
- **Owner/manager:** Website → Stickers. Type prices in the table, or paste them straight from a spreadsheet (there's a download to fill in). Turn kinds on or off, rename them, change sizes, quantity breaks, the custom size range and the minimum. A kind without prices shows "Ask for a free quote".

## Version 16.5.0: North card payments (next to Stripe)

- **Pick the card processor** under Admin → Payments & deposits: **Stripe** or **North** (Embedded Checkout, "Fields"). Website orders, quote deposits, invoices, in-shop card payments and webstores all use the one picked. Payments already started finish where they started, so switching is safe; Stripe stays the default until you switch.
- **North pay page:** the customer sees the order and total (with the card fee line for wholesale) on our own page, and types the card into North's secure fields. The app never sees card numbers. Our server then asks North for the result and only records a payment that North approved in full for exactly the amount asked. Declines get a fresh try. A wrong amount is flagged for the owner and never recorded.
- **Card fee:** same rules as Stripe (up to 3%, only for the customer types you pick, never on debit or prepaid cards). The app reads the card type from North's response. Until North confirms its card-type codes, a card that isn't clearly credit gets the fee refunded.
- **Fee refunds:** automatic once North confirms its refund call (set `NORTH_REFUND_PATH` in Render). Until then, the owner gets a notice with the transaction ID to refund the fee in North's dashboard.
- **Receipts:** emailed by the app (North's receipts don't work with the Fields checkout).
- **Webhook:** `https://app.aspenbrandworks.com/pay/north` (North adds `/transaction`). Signed with the checkout's private key. North has to allow-list it.
- **Render settings:** `NORTH_PRIVATE_KEY`, `NORTH_CHECKOUT_ID`, `NORTH_PROFILE_ID` from North's Embedded Checkout dashboard. "Test mode" stays on until you tick "North checkout is approved and live".

## Version 16.4.0: Need-by dates, booked days and rush orders

- **Soonest date:** customers (website checkout and the quote request form) and staff (in-hands dates on quotes and jobs) can't pick a date sooner than 7 days out.
- **Fully booked days:** a day can't be picked when a department the order needs already has its limit of estimated production hours on the calendar. Screen Print: 12 hours. Embroidery is worked out from the machines: 6.5 sewing hours × 22 heads ÷ 8 (the estimates assume one 8-head machine per job) = 17.9 hours of estimated work. Other departments: 7 hours. The quote request form checks every department, since we don't know yet how the order will be made.
- **Website:** under each need-by date: "Need it sooner, or want something you don't see here? Ask for a free quote and we'll help."
- **Rush (staff only):** to use a date that's too soon or booked, tick Rush and pick who signed off. Only people with the new "Sign off on rush dates" permission can be picked (Owners and Managers by default). The sign-off goes in the history, and the approver gets a notification if someone else entered it. Dates that don't change aren't checked again.
- **Rush fee:** a "Rush charge" line goes on the quote once, when a rush date is signed off. Set it as a flat amount or a percent of the order. Until it's set, no fee is added.
- Settings: Website → Online ordering → Need-by dates.

## Version 16.3.2: Website review fixes
**Prices**
- The designer now charges the underbase screen like staff quotes and the price list (1 ink color = 2 screens). Before, online screen print orders were about $25 too low.
- "From $X each" on product pages is priced exactly the way the designer prices it (48 pieces, cheapest color; screen print: a 1-color front; embroidery: a typical 3.5″ × 1.5″ left chest, about 7,000 stitches) and says "setup included".
- Price-break tip: when a few more pieces would cost less in total, the designer says so ("Add 1 more and pay $73 less") with a button that adds them.
- Minimums: Website → Online ordering sets the default minimum (12 to start); each product can have its own minimum (Website → product → Edit → Minimum pieces). Empty = the default.

**Designer and checkout**
- Website products now load only if the supplier's brand matches ours (the Port Authority C112 was showing the Richardson 112).
- Logo uploads must really be the file type their name says (empty files and renamed files are refused).
- Quantities must be whole numbers; "1 piece" not "1 pieces".
- "Need it by" can't be in the past. Checkout remembers what the customer typed if they come back from the payment page. Phone is marked optional.
- Hats and bags: "One spot" / "Up to 2 spots", and no "2XL costs more" or "mix sizes" note where it doesn't apply.
- Checkout's turnaround text uses the Typical turnaround from Admin → AI settings, when set.

**Search**
- Matches brand and product words in any order, ignoring spaces, dashes and plus signs ("nike polo", "t-shirt", "tshirt", "bella canvas", "pc 54"), with T-shirts first for "tshirt".
- No more messages naming suppliers or setup; a friendly "we can get almost any brand" with a quote link instead.

**Quote form**
- Signs / banners added to "What is it?". "+ Add another item" hides after 3 items.
- The quantity has to be a number of pieces ("-5 lots" is refused), and choosing Text or Call needs a phone number.

**Website**
- Team stores are no longer on the website (menu, footer, home page, quote form). They're private: you send the link to the coach. Their checkout is unchanged.
- Phones: the header scrolls away instead of covering the screen, and every menu link shows as a thumb-sized button. Wide screens: the menu stays on one line.
- Wording: "an embroidered logo", "Search all apparel" instead of a wrong count, and the signs panel says online ordering is coming soon.

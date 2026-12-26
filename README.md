# Equiption

A shared equipment manager for a video production team: inventory, check-outs, who had what on any day, and packing lists for each shoot, with PDF, print and Excel export. It installs as an app on Windows, Mac, Android and iPhone.

- **App:** plain HTML and JavaScript, hosted free on GitHub Pages.
- **Data and sign-in:** [Supabase](https://supabase.com) (free plan). People type a username and a shared team code once per device. No email or password. Without the code, nobody can see or change anything.

## One-time setup

### 1. Create the database (Supabase)

1. Create a free account at supabase.com and a **New project**. Note the database password somewhere safe; the app doesn't need it.
2. Open **SQL Editor → New query**, paste all of [`supabase/setup.sql`](supabase/setup.sql), and press **Run**. Then do the same with [`supabase/username-login.sql`](supabase/username-login.sql), changing `CHANGE-THIS-CODE` on the last line to your own team code first. Never put the real code in this repository: it is public.
3. To bring over the gear from the Claude version, open another new query, paste `data/import.sql` (it's on the computer this was built on, not in the repo), and press **Run**.
4. **Authentication → Sign In / Providers**: turn on **Allow anonymous sign-ins** and keep **Allow new users to sign up** on. Each device gets its own silent login; the team code is what gives it access.
5. **Project Settings → API** (or **Data API**): copy the **Project URL** and the **anon / publishable** key into [`config.js`](config.js). Never use the `service_role` or secret key.

6. Finish with **Photos, backups and reminders** below.

### 2. Publish the app (GitHub Pages)

1. Create a repository on GitHub and push these files to it.
2. In the repository, open **Settings → Pages**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`, and save.
3. After a minute the app is live at `https://<your-username>.github.io/<repo-name>/`.

### 3. Install it

- **Windows or Mac (Chrome or Edge):** open the link and click **Install app** in the header, or the install icon in the address bar.
- **Android (Chrome):** open the link and tap **Install app**, or ⋮ → **Install app**.
- **iPhone or iPad:** open the link in **Safari**, tap **Share → Add to Home Screen**.

## Photos, backups and reminders

One-time setup. The rest of the app works without it.

1. **SQL Editor → New query**: paste all of [`supabase/photos-backups-reminders.sql`](supabase/photos-backups-reminders.sql) and press **Run**. This turns on item photos and nightly backups, and saves the first backup. (On a different Supabase project, change the address near the end of the file first.)
2. **Edge Functions → Deploy a new function → Via Editor**: name it, replace the sample code with all of [`supabase/functions/remind/index.ts`](supabase/functions/remind/index.ts), and press **Deploy function**. The last part of its URL must match `reminderFunction` in [`config.js`](config.js) and the address near the end of the SQL file (here it is `clever-endpoint`).
3. In that function's settings, turn **Verify JWT** off and save. The function takes no input and only sends reminders that are already due, so this is safe.
4. Each person who wants reminders opens **account button → Overdue reminders → Turn on**, on each device. On iPhone and iPad, install the app to the Home Screen first and open it from there.

How they work:

- **Photos** are shrunk on the device before saving. Small previews are kept on each device, so they download only once.
- **Backups** copy every gear record each night and keep 30 days. **Account → Backups** can bring back deleted records or restore everything to an earlier day; a copy is saved before each restore, so it can be undone. The nightly copies don't include photo files. They also live in the same Supabase project, so use **Download a copy** now and then to keep a file (photos included) somewhere else.
- **Reminders** go to whoever has the item, or to whoever sent it out if it went to a client: once within about 15 minutes of becoming overdue, then once a day until it's back.

## Managing the team

In Supabase:

- **Add someone:** send them the app's link and the team code. They pick a username and they're in, able to edit.
- **View-only access:** set their `role` to `viewer` in **Table Editor → people**. Anyone with the code can still join again under a new username, so this prevents accidents rather than misuse.
- **Remove someone:** delete their row in **people**; they lose access straight away. Then change the team code, or they can join again.
- **Change the team code:** in **SQL Editor**, run `select public.set_team_code('your-new-code');`. Devices already in stay in.
- **"Too many wrong codes":** wrong guesses are limited to 8 per device and 40 in total per hour. Setting the code again clears the limit.

There are no passwords, so anyone who knows the team code can open any teammate's account by typing their username. Keep the code within the team.

Every record in **docs** shows who changed it last (`updated_by`) and when.

Each person sets their own **photo** and **username** from the account button in the top-right corner. They're stored in the **people** table. The username is filled in automatically as "Taken by" when someone checks gear out. Photos can be dragged and zoomed to frame them before saving. **My check-outs** in the same menu lists everything checked out in that person's name, with dates and what's still out.

## Production and non-production

The switch in the header changes between two separate sides:

- **Production:** camera gear, check-outs, shoot lists and the log.
- **Non-production:** hard drives, SSDs and anything else that isn't shoot gear. **Check out** is for someone on the team; **Send out** is for clients or other studios and records the courier and tracking number. **Editing panels** lists each editing computer with its specs, who is using it and for what. It has its own log and Excel download.

Both sides use the same database tables. Non-production records are marked `"seg": "np"` in `data`, so no extra setup is needed.

## Value, drive space and the calendar

- **Purchase and warranty** on every item holds the price, seller, purchase date and warranty end. **☰ → Total value** adds it up; the Excel downloads carry the full list for insurance.
- **Space used** on a drive shows how full it is. **Projects on it** lets the app count copies: a project on fewer than two drives is flagged. Drives that are sent out, in repair or retired don't count as safe copies.
- **Calendar** shows shoots, due dates and editing panel use week by week, on both sides of the app, and flags gear that's needed in two places.

## Google Sheet link

A Google Sheet with the tabs **Production**, **Post_Production** and **Panels** can be kept in step with the app, both ways, within a minute or two.

1. Share the sheet only with your team (**Share → Restricted**). Anyone who can edit it can change the inventory.
2. In Supabase, run `supabase/sheet-link.sql` in the SQL Editor and copy the link key it shows.
3. In the sheet, open **Extensions → Apps Script**, replace what's there with `sheet/equiption-sync.gs`, save, and reload the sheet.
4. Choose **Equiption → 1. Connect** and paste the key. Google asks for permission the first time; choose **Connect** again after allowing it.
5. Check the **Equiption match** tab, then choose **Equiption → 2. Start syncing**.

- Check-outs are view-only in the sheet. Deleting a row doesn't delete the item; delete it in the app.
- If the same detail changes on both sides at once, the latest change wins.
- Sort with **Data → Sort sheet**, not just some of the columns.
- The key is never stored in this repository. To cut the link, run `delete from public.sheet_key;` in Supabase.

## Making changes

Edit the files and push to GitHub. Pages republishes in about a minute, and installed copies pick up the new version the next time they're opened.

| File | What it is |
| --- | --- |
| `index.html` | The whole app: screens, styles and logic |
| `platform.js` | Connects the app to Supabase, sign-in, downloads, printing and installing |
| `config.js` | Your Supabase address and public key |
| `sw.js`, `manifest.webmanifest`, `icons/` | What makes it installable and work offline |
| `supabase/photos-backups-reminders.sql` | Item photos, nightly backups and the reminder schedule |
| `supabase/sheet-link.sql`, `sheet/equiption-sync.gs` | The two halves of the Google Sheet link |
| `supabase/functions/remind/index.ts` | Sends the overdue notifications |
| `supabase/setup.sql`, `supabase/username-login.sql` | Database tables, access rules, usernames and team code |

## Good to know

- **Free-plan pause:** Supabase pauses a free project after a week with no activity. Opening the app regularly keeps it awake; if it does pause, press **Restore** in the Supabase dashboard.
- **Staying signed in:** each device stays in until the person taps **Sign out**. After that, or on a new device, typing the same username and the team code opens the same account. On an iPhone, Safari and the Home Screen app count as two devices.
- **Public code, private data:** GitHub Pages on a free account needs a public repository. That's fine: the code holds no data and no secrets, and the `data/` folder is never committed.
- **PDF text:** PDFs use a standard font, so names in non-Latin scripts (for example Bangla) won't show correctly in PDFs. The app itself and Excel files are fine.

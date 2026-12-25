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

### 2. Publish the app (GitHub Pages)

1. Create a repository on GitHub and push these files to it.
2. In the repository, open **Settings → Pages**, choose **Deploy from a branch**, branch `main`, folder `/ (root)`, and save.
3. After a minute the app is live at `https://<your-username>.github.io/<repo-name>/`.

### 3. Install it

- **Windows or Mac (Chrome or Edge):** open the link and click **Install app** in the header, or the install icon in the address bar.
- **Android (Chrome):** open the link and tap **Install app**, or ⋮ → **Install app**.
- **iPhone or iPad:** open the link in **Safari**, tap **Share → Add to Home Screen**.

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

## Making changes

Edit the files and push to GitHub. Pages republishes in about a minute, and installed copies pick up the new version the next time they're opened.

| File | What it is |
| --- | --- |
| `index.html` | The whole app: screens, styles and logic |
| `platform.js` | Connects the app to Supabase, sign-in, downloads, printing and installing |
| `config.js` | Your Supabase address and public key |
| `sw.js`, `manifest.webmanifest`, `icons/` | What makes it installable and work offline |
| `supabase/setup.sql`, `supabase/username-login.sql` | Database tables, access rules, usernames and team code |

## Good to know

- **Free-plan pause:** Supabase pauses a free project after a week with no activity. Opening the app regularly keeps it awake; if it does pause, press **Restore** in the Supabase dashboard.
- **Staying signed in:** each device stays in until the person taps **Sign out**. After that, or on a new device, typing the same username and the team code opens the same account. On an iPhone, Safari and the Home Screen app count as two devices.
- **Public code, private data:** GitHub Pages on a free account needs a public repository. That's fine: the code holds no data and no secrets, and the `data/` folder is never committed.
- **PDF text:** PDFs use a standard font, so names in non-Latin scripts (for example Bangla) won't show correctly in PDFs. The app itself and Excel files are fine.

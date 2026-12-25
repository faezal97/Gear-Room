# Equiption

A shared equipment manager for a video production team: inventory, check-outs, who had what on any day, and packing lists for each shoot, with PDF, print and Excel export. It installs as an app on Windows, Mac, Android and iPhone.

- **App:** plain HTML and JavaScript, hosted free on GitHub Pages.
- **Data and sign-in:** [Supabase](https://supabase.com) (free plan). Teammates create their own account (email and password, confirmed once by email) and sign in once per device. Only people you put on the team list can see or change anything.

## One-time setup

### 1. Create the database (Supabase)

1. Create a free account at supabase.com and a **New project**. Note the database password somewhere safe; the app doesn't need it.
2. Open **SQL Editor → New query**, paste all of [`supabase/setup.sql`](supabase/setup.sql), change `you@example.com` at the bottom to your own email (lower case), add a line for each teammate, and press **Run**.
3. To bring over the gear from the Claude version, open another new query, paste `data/import.sql` (it's on the computer this was built on, not in the repo), and press **Run**.
4. **Authentication → Sign In / Providers → Email**: keep **Allow new users to sign up** on, and make sure **Confirm email** is on. Confirming stops anyone from claiming a teammate's email.
5. **Authentication → URL Configuration**: set **Site URL** to the app's address (`https://<your-username>.github.io/<repo-name>/`) and add the same address under **Redirect URLs**, so the confirmation link opens the app.
6. **Project Settings → API** (or **Data API**): copy the **Project URL** and the **anon / publishable** key into [`config.js`](config.js). Never use the `service_role` or secret key.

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

- **Add someone:** put their email (lower case) in **Table Editor → members**. `role` is `editor` (can change things) or `viewer` (can only look). Then they open the app, tap **Create account**, click the link in the confirmation email, and sign in. Creating an account on its own gives no access: until their email is on the team list they only see "Not on the team list".
- **Make a login for someone yourself** (optional): **Authentication → Users → Add user → Create new user**, tick **Auto Confirm User**, and give them the password.
- **Forgotten password:** they tap **Forgot password?** on the sign-in screen and get an emailed link to choose a new one. The app's address must be in **Authentication → URL Configuration**.
- **Reset a password yourself:** **Authentication → Users**, open the person, and set a new password, or delete and re-add their login.
- **Remove someone:** delete their row in **members**; they lose access straight away. Delete their login under **Authentication → Users** too.

Every record in **docs** shows who changed it last (`updated_by`) and when.

Each person sets their own **photo** and **username** from the account button in the top-right corner. They're stored in the **profiles** table (run [`supabase/profiles.sql`](supabase/profiles.sql) once if your project was set up before this existed). The username is filled in automatically as "Taken by" when someone checks gear out. Photos can be dragged and zoomed to frame them before saving. **My check-outs** in the same menu lists everything checked out in that person's name, with dates and what's still out.

## Making changes

Edit the files and push to GitHub. Pages republishes in about a minute, and installed copies pick up the new version the next time they're opened.

| File | What it is |
| --- | --- |
| `index.html` | The whole app: screens, styles and logic |
| `platform.js` | Connects the app to Supabase, sign-in, downloads, printing and installing |
| `config.js` | Your Supabase address and public key |
| `sw.js`, `manifest.webmanifest`, `icons/` | What makes it installable and work offline |
| `supabase/setup.sql` | Database tables and access rules |

## Good to know

- **Free-plan pause:** Supabase pauses a free project after a week with no activity. Opening the app regularly keeps it awake; if it does pause, press **Restore** in the Supabase dashboard.
- **Email limits:** Supabase's built-in email sender only sends a few emails an hour, and only to people who are members of your Supabase organization. Teammates may not receive confirmation or password-reset emails until you connect your own. For more, connect your own email service under **Authentication → Emails → SMTP settings**.
- **Staying signed in:** each device stays signed in until the person taps **Sign out**, so they enter the password once per phone or computer.
- **Public code, private data:** GitHub Pages on a free account needs a public repository. That's fine: the code holds no data and no secrets, and the `data/` folder is never committed.
- **PDF text:** PDFs use a standard font, so names in non-Latin scripts (for example Bangla) won't show correctly in PDFs. The app itself and Excel files are fine.

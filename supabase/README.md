# Setting up sign-in (about 20 minutes, all free tier)

Sign-in is off until `supabaseUrl` and `supabaseKey` are filled in `docs/config.js`.
Until then the site has no sign-in button and makes no requests to Supabase.

## 1. Create the project

1. Go to supabase.com, sign in, **New project**. Name it `gigamp`. Pick a region near
   you (West US for Vancouver, or London if most friends will be in Belfast and Glasgow).
   Set a database password and keep it somewhere; the site never uses it.
2. Wait for it to finish provisioning.

## 2. Create the tables

**SQL Editor > New query**, paste all of `supabase/schema.sql`, **Run**. It creates
`profiles`, `saved_shows`, `saved_artists`, `events` and a one-row `keepalive` table,
turns on row level security on all of them, and adds the "delete my account" function.

Check: **Table Editor** shows the five tables, each with an "RLS enabled" badge.

## 3. Turn on email sign-in and point it at the site

1. **Authentication > Sign In / Providers > Email**: enabled. "Confirm email" can stay
   on. Turn off anything else you are not using.
2. **Authentication > URL Configuration**:
   - Site URL: `https://gigamp.app/`
   - Redirect URLs: add `https://gigamp.app/` (and `http://localhost:8000/` if you test locally).

## 4. Set up an email sender (needed before anyone but you can sign in)

Supabase's built-in sender is for testing only: it sends 2 emails an hour and only to
members of your Supabase team. For friends to sign in you need your own SMTP sender.

1. Sign up with an email service that has a free tier and SMTP (Resend and Brevo both
   do; check their current limits). Verify the `gigamp.app` domain with it by adding the
   DNS records it gives you, wherever the domain's DNS is managed.
2. **Authentication > Emails > SMTP Settings**: enable custom SMTP and enter the host,
   port, username and password the service gives you. Sender: `hello@gigamp.app`,
   name `GigAmp`.
3. **Authentication > Rate Limits**: the default with custom SMTP is 30 emails an hour,
   which is plenty.

The wording and branding of the sign-in email itself is set under **Authentication >
Emails > Templates**. On the free plan Supabase may only allow its default template.

## 5. Put the two public values in the site

**Project Settings > API** (or **API Keys**): copy the **Project URL** and the
**publishable** key (older projects call it the `anon` `public` key). Never the
`service_role` / secret key.

In `docs/config.js`:

    supabaseUrl: "https://xxxxxxxx.supabase.co",
    supabaseKey: "sb_publishable_...",

Both are safe to commit: the key only allows what the row level security policies allow,
which is each signed-in person reading and writing their own rows.

Commit and push. The **Sign in** button appears in the header.

## 6. Check it

1. Open gigamp.app, star a show, click **Sign in**, enter your own email, open the link.
2. **Table Editor**: one row in `profiles`, your star in `saved_shows`, rows in `events`.
3. Open gigamp.app in a different browser, sign in again: the star is there.
4. **Account > Delete my account**: all your rows are gone, and you are gone from
   **Authentication > Users**.
5. RLS check, in the SQL editor: `set role anon; select * from public.profiles;` returns
   no rows. (`reset role;` afterwards.)

## Things to know

- **Pausing.** Supabase pauses a free project after a week with too little database
  activity. The daily refresh runs `scraper/keepalive.py`, which reads one row using the
  two public values above, so this should not happen. If it ever does, **Resume project**
  in the dashboard brings it back with its data.
- **Who can email whom.** `profiles.updates_opt_in` is true only for people who ticked the
  box, and `opted_in_at` is when. Only email those people. To export them:
  `select email, city from public.profiles where updates_opt_in;`
- **Where the link opens.** The link signs in whichever browser opens it. On a phone that
  can be the mail app's built-in browser rather than Safari or Chrome; opening the link
  "in browser" fixes that.
- **What is stored.** Email, home city, the opt-in, starred show ids and their headliners,
  and the For You signal log. That is the whole list, and it is what the privacy line on
  the sign-in page says.

# Setup: Supabase and Vercel

You don't need any of this to work on the game. With no Supabase keys the app runs in **offline mode**: you play as a local guest and solo play works fully.

Supabase adds:

- **Accounts:** email and password, plus optional GitHub, Google or Discord sign-in.
- **The leaderboard** and saved stats.
- **Online co-op** over Supabase Realtime.

The free tier is enough.

---

## 1. Create the project

1. Create a new project at [supabase.com](https://supabase.com). Keep the database password in a password manager.
2. Go to **Project Settings → API** and copy two values into `.env.local` (start from `.env.example`):

   ```bash
   NEXT_PUBLIC_SUPABASE_URL=https://<ref>.supabase.co
   NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=sb_publishable_…   # the legacy anon key also works
   NEXT_PUBLIC_SITE_URL=http://localhost:3000
   ```

3. Under **Connect → connection strings**, copy:
   - the **transaction pooler** URI (port 6543) into `DATABASE_URL`;
   - the **session pooler** or direct URI into `DIRECT_URL`.

   Only the Supabase CLI uses these two; the app never connects to Postgres directly.

> **Never** put the `service_role` or secret key in this app or in any `NEXT_PUBLIC_` variable. Nothing here needs it.

## 2. Run the migrations

There are eight files in `supabase/migrations/`, and they run oldest first:

| Migration | Adds |
| --- | --- |
| `…_init` | `profiles`, `player_stats`, `matches`, `loadouts`, `record_match()` and the `leaderboard` view |
| `…_auth_profiles_rls` | Least-privilege grants, own-row RLS everywhere, a safer sign-up trigger, the public leaderboard |
| `…_realtime_coop_channels` | Realtime policies for private `coop:*` channels |
| `…_leaderboard_waves` | Furthest wave, headshots and score on matches; best wave and lifetime totals in stats |
| `…_mission_runs` | Fastest-clear mission boards (`mission_runs`, `record_mission_run()`), solo and co-op kept apart |
| `…_leaderboard_v2` | Furthest wave per difficulty (`survival_bests`), fuller career stats, `survival_board()` / `mission_board()` / `leaderboard_rows()` |
| `…_mission_runs_nightjar` | Adds the Nightjar stealth op to the mission boards |
| `…_friends` | Friends and party invites (`friendships`, `party_invites`, `send_friend_request()` and friends) and Realtime policies for private `user:<id>` presence channels. **Required for the Friends panel**: apply it to existing projects too. |

**With the CLI:**

```bash
npx supabase login
npx supabase link --project-ref <your-ref>
npx supabase db push
# or, without linking:
npx supabase db push --db-url "$DIRECT_URL"
```

**Without the CLI:** paste each file into the **SQL Editor** and run them in order.

**Check it worked:** **Database → Tables** should list all eight tables with RLS enabled, and **Advisors → Security** should report no errors.

## 3. Email sign-up

1. Under **Authentication → Sign In / Providers → Email**, turn on Email and **Confirm email**, and set the minimum password length to 8.
2. Under **Authentication → URL Configuration**:
   - **Site URL:** your production domain. Use `http://localhost:3000` until you deploy.
   - **Redirect URLs:** `http://localhost:3000/**` and `https://<your-app>.vercel.app/**`. For preview deploys, also add `https://*-<team>.vercel.app/**`.
3. Under **Authentication → Emails → Templates**, use the bodies in `supabase/templates/`. The app's `/auth/confirm` route verifies a `token_hash`, so every link must use `{{ .TokenHash }}`:

   | Template | Link |
   | --- | --- |
   | Confirm signup | `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email&next=/dashboard` |
   | Reset password | `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery&next=/reset-password` |
   | Change email | `{{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=email_change` |

4. **Before real players arrive, add SMTP.** The built-in sender only manages a few emails an hour, so sign-ups soon fail with "Too many attempts". Add a provider (Resend, Postmark, SES…) under **Authentication → Emails → SMTP Settings**, then raise **Authentication → Rate Limits**.

## 4. Realtime (online co-op)

The `realtime_coop_channels` migration lets signed-in users use **Broadcast** and **Presence** on private channels named `coop:<ROOM>`. The `friends` migration adds private `user:<id>` channels: the owner reads and writes, accepted friends read presence only. Everything else is denied. Under **Realtime → Settings**, turn **off** "Allow public access" so that only authorized channels work.

## 5. OAuth (optional)

1. Turn on a provider under **Authentication → Sign In / Providers**. The callback URL you need to give the provider is shown there.
2. List it in `NEXT_PUBLIC_AUTH_OAUTH_PROVIDERS`, for example `github,discord`. Only `github`, `google` and `discord` are accepted.

New OAuth users get an `Op-xxxxxxxx` callsign, which they can change on `/account`.

## 6. Deploy to Vercel

Add these under **Project → Settings → Environment Variables**:

| Variable | Value | Environments |
| --- | --- | --- |
| `NEXT_PUBLIC_SUPABASE_URL` | Project URL | All |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Publishable key | All |
| `NEXT_PUBLIC_SITE_URL` | `https://<your-app>.vercel.app` | Production only (previews use the request origin) |
| `NEXT_PUBLIC_AUTH_OAUTH_PROVIDERS` | e.g. `github` | As needed |

Don't add `DATABASE_URL` or `DIRECT_URL` to Vercel. Redeploy after changing any variable: `NEXT_PUBLIC_` values are baked in at build time.

## What the database guarantees

- **Profiles:** a `profiles` row is created by a `SECURITY DEFINER` trigger on sign-up. Callsigns are unique regardless of case and must match `^[A-Za-z0-9_-]{3,16}$`. Users can read only their own row and change only their callsign.
- **Match and mission writes:** these go only through `record_match()` and `record_mission_run()`. Both take the user id from the JWT and have a flood guard.
- **Leaderboards:** the public boards expose only callsigns and aggregate totals, never user ids or emails.
- **RLS:** every table has row-level security on. The app uses only the publishable key.

## Auth routes

| Route | What it does |
| --- | --- |
| `/signup` | Sends a confirmation email, which opens `/auth/confirm` and then the lobby |
| `/login` | Email and password sign-in |
| `/forgot-password` | Sends a reset email, which opens `/auth/confirm` and then `/reset-password` |
| `/check-email` | Resends the confirmation email |
| `/account` | Callsign, stats and password change |
| `POST /auth/signout` | Signs out |
| `/auth/callback` | OAuth return URL |

Session refresh and the redirects for protected pages live in `src/proxy.ts` (Next 16's replacement for middleware).

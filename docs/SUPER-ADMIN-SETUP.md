# Creating the first `super_admin`

For an installation that has no `super_admin`, such as a fresh hosted or
self-hosted multi-community install. The account belongs to no community, has
no password, and receives one single-use login code that expires after 72 hours.

**Order matters.** Creating any account permanently closes the fresh-install
`POST /v2/bootstrap`. Use this procedure when communities will be provisioned
through `/v2/admin/*` and claim tokens. A single-community field kit should use
`/v2/bootstrap` instead.

## SQLite and PostgreSQL

Run from a source checkout with the server's own environment (`DATABASE_URL`;
unless `NODE_ENV` is `development` or `test`, also `JWT_SECRET` and
`SESSION_SECRET`), after the
migrations (`npm run db:migrate`):

```bash
SUPER_ADMIN_USERNAME=operator npx tsx scripts/create-super-admin.ts
```

`SUPER_ADMIN_EMAIL` and `SUPER_ADMIN_DISPLAY_NAME` are optional. On a terminal,
a missing username is prompted for. The code is printed once; keep it out of
logs and shell history.

The command refuses when `DATABASE_URL` is unset, the SQLite file does not
exist, the schema is out of date, the username or email is taken, or a
`super_admin` already exists. One exception: if this command created the only
`super_admin` (it holds a setup code, issued by no user), and it has the same
username, no password, and has never redeemed a code, rerunning replaces the
lost or expired code. A rerun does not change the email or display name. A
`super_admin` created any other way is never given a code.

## Redeem the code

`POST /v2/auth/recovery/redeem` with `{ "code": "..." }`, plus `password`
(client-stretched Argon2id verifier material) to set a password in the same
request. Set a password: the code works once, and without one the account has
no way to sign in again after the session ends. Then generate recovery codes
with `POST /v2/auth/recovery-codes`.

## Cloudflare D1

The script cannot open D1. Generate the code and its digest on your machine:

```bash
CODE=$(openssl rand -base64 16 | tr '+/' '-_' | tr -d '=')
printf '%s' "$CODE" | openssl dgst -sha256 -r | cut -d' ' -f1
echo "$CODE"
```

Save the SQL below as `super-admin.sql`, replacing `{{USERNAME}}` (lowercase
ASCII letters and digits only) and `{{CODE_HASH}}` (the digest, never the code).
Then run `npx wrangler d1 execute <database> --remote --file super-admin.sql`
with the flags that select your environment. It inserts nothing when a
`super_admin` exists or the username is taken, so verify afterwards (below).

```sql
INSERT INTO users (
  username, username_normalized, password_hash, first_name, last_name, role,
  community_id, is_active, created_at, updated_at
) SELECT
  '{{USERNAME}}', '{{USERNAME}}', '{{CODE_HASH}}', '', '',
  'super_admin', NULL, 1, unixepoch() * 1000, unixepoch() * 1000
WHERE NOT EXISTS (
  SELECT 1 FROM users WHERE role = 'super_admin'
    OR username_normalized = '{{USERNAME}}'
    OR email_normalized = '{{USERNAME}}'
);

-- The two statements below act only on the row inserted above, once.
INSERT INTO audit_entries (
  action, resource_type, resource_ids, outcome, created_at
) SELECT
  'system.super_admin_create', 'super_admin', json_array(id), 'success',
  unixepoch() * 1000
FROM users
WHERE username_normalized = '{{USERNAME}}' AND password_hash = '{{CODE_HASH}}'
  AND NOT EXISTS (SELECT 1 FROM login_codes WHERE user_id = users.id);

INSERT INTO login_codes (
  community_id, user_id, purpose, code_hash, created_at, expires_at
) SELECT
  NULL, id, 'admin_issued', '{{CODE_HASH}}', unixepoch() * 1000,
  unixepoch() * 1000 + 259200000
FROM users
WHERE username_normalized = '{{USERNAME}}' AND password_hash = '{{CODE_HASH}}'
  AND NOT EXISTS (SELECT 1 FROM login_codes WHERE user_id = users.id);
```

Verify that the code was stored. Run this with
`npx wrangler d1 execute <database> --remote --command "..."`; `stored` must be
`1`, otherwise discard the code:

```sql
SELECT count(*) AS stored FROM login_codes
WHERE code_hash = '{{CODE_HASH}}' AND superseded_at IS NULL;
```

### Replace a lost or expired code

Generate a new code and digest, run the SQL below the same way, then verify as
above. It changes nothing unless this is the only `super_admin`, this procedure
created it, it has no password, and it has never redeemed a code.

```sql
UPDATE login_codes SET superseded_at = unixepoch() * 1000
WHERE superseded_at IS NULL
  -- Rerunning a file whose code was already stored changes nothing.
  AND NOT EXISTS (
    SELECT 1 FROM login_codes WHERE code_hash = '{{CODE_HASH}}'
  )
  AND user_id IN (
  SELECT id FROM users
  WHERE username_normalized = '{{USERNAME}}' AND role = 'super_admin'
    AND community_id IS NULL AND is_active = 1 AND password_verifier IS NULL
    AND (SELECT count(*) FROM users WHERE role = 'super_admin') = 1
    AND EXISTS (
      SELECT 1 FROM login_codes setup
      WHERE setup.user_id = users.id AND setup.purpose = 'admin_issued'
        AND setup.created_by IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM login_codes used
      WHERE used.user_id = users.id AND used.used_at IS NOT NULL
    )
);

INSERT INTO audit_entries (
  action, resource_type, resource_ids, outcome, created_at
) SELECT
  'system.super_admin_code_reissue', 'super_admin', json_array(id), 'success',
  unixepoch() * 1000
FROM users
WHERE username_normalized = '{{USERNAME}}' AND role = 'super_admin'
    AND community_id IS NULL AND is_active = 1 AND password_verifier IS NULL
    AND (SELECT count(*) FROM users WHERE role = 'super_admin') = 1
    AND EXISTS (
      SELECT 1 FROM login_codes setup
      WHERE setup.user_id = users.id AND setup.purpose = 'admin_issued'
        AND setup.created_by IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM login_codes used
      WHERE used.user_id = users.id AND used.used_at IS NOT NULL
    )
  AND NOT EXISTS (
    SELECT 1 FROM login_codes WHERE code_hash = '{{CODE_HASH}}'
  );

INSERT INTO login_codes (
  community_id, user_id, purpose, code_hash, created_at, expires_at
) SELECT
  NULL, id, 'admin_issued', '{{CODE_HASH}}', unixepoch() * 1000,
  unixepoch() * 1000 + 259200000
FROM users
WHERE username_normalized = '{{USERNAME}}' AND role = 'super_admin'
    AND community_id IS NULL AND is_active = 1 AND password_verifier IS NULL
    AND (SELECT count(*) FROM users WHERE role = 'super_admin') = 1
    AND EXISTS (
      SELECT 1 FROM login_codes setup
      WHERE setup.user_id = users.id AND setup.purpose = 'admin_issued'
        AND setup.created_by IS NULL
    )
    AND NOT EXISTS (
      SELECT 1 FROM login_codes used
      WHERE used.user_id = users.id AND used.used_at IS NOT NULL
    )
  AND NOT EXISTS (
    SELECT 1 FROM login_codes WHERE code_hash = '{{CODE_HASH}}'
  );
```

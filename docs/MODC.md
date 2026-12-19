# Deploying on My Own Data Center (Tailnet)

Ready 4 Forms can be installed directly onto a [My Own Data Center](https://github.com/MyOwnDataCenter/Server)
(MODC) server and reached privately over your Tailscale tailnet, without publishing to the
public MODC App Store first.

## How it is packaged

This repository is itself a valid MODC app store:

- `omarchy-app-store.yml` — store metadata at the repo root.
- `ready-for-forms/omarchy-app.yml` — MODC app listing (port `3410`, web service `web:3000`, extra open port `3412` for the bot API).
- `ready-for-forms/docker-compose.yml` — runs `web` (`ghcr.io/fearjet44/ready-for-forms:0.1.11`) alongside a bundled `postgres:16-alpine` container (`ready-for-forms-db`).
- `ready-for-forms/icon.svg` — plain-text SVG app icon matching the iPad tile.
- `Dockerfile` and `.github/workflows/container.yml` — builds and pushes multi-arch images (`linux/amd64`, `linux/arm64`) to GitHub Container Registry (`ghcr.io`).

Key MODC details:

- **Rootless & zero extra permissions:** both containers run under rootless Podman with no host network, device, or extra folder permissions required.
- **Behind MODC sign-in:** MODC removes the host port mapping for `web` and puts its own sign-in gateway (HTTP + HTTPS) on port `3410`. Inside the app, users authenticate with their Ready 4 Forms accounts (`/login.html`), sign with their personal PINs, and retrieve retained PDFs on `/records/`.
- **Persistent storage & backups:** PostgreSQL data (`data/db`) and dry-run PDFs (`data/out`) live under `${APP_DATA_DIR}` (`~/.local/share/omarchy-server/apps/installed/ready-for-forms/data/`), which survives app updates and is included in MODC's restic backups.
- **Safe defaults & first-install admin claim:** boots with `DRY_RUN=1` (no email sent). Set `MFA_KEY` (`openssl rand -base64 32`) in `.env`, then open `/login.html` on first launch to claim the initial administrator seat cleanly (optionally gated by `ADMIN_CLAIM_TOKEN=auto`), enroll TOTP MFA + save your 8 single-use recovery codes, and unlock `/admin/`. (Headless `ADMIN_EMAIL`/`ADMIN_PASSWORD` or `npm run create-admin` still work when needed.)

---

## 1. Publish the container image (one-time)

MODC's **Add by link** clones a public HTTPS Git repository and pulls the container image from GHCR.

1. Make sure this GitHub repository is **public**.
2. Push to `main` (or run the **container** workflow manually from the Actions tab) so GitHub Actions builds and pushes `ghcr.io/fearjet44/ready-for-forms:0.1.11`.
3. After the first build, make the GHCR package public if GitHub created it as private:
   **GitHub → Packages → `ready-for-forms` → Package settings → Change visibility → Public**.

---

## 2. Install in My Own Data Center

1. Open My Own Data Center → **App Store → Stores**.
2. Under **Add by link**, paste:
   ```
   https://github.com/fearjet44/ready-for-forms
   ```
   *(To test an unmerged branch first, paste `https://github.com/fearjet44/ready-for-forms/tree/<branch>`.)*
3. Search for **Ready 4 Forms** (category: **Files**) and tap **Install**.
4. Wait for the containers to pull and start. On first boot, `web` waits for `ready-for-forms-db` to pass `pg_isready`, runs pending PostgreSQL migrations automatically, and listens on port `3000` behind MODC's port `3410` gateway.

---

## 2b. Post-Install / Post-Update: Configure `MFA_KEY` and Admin TOTP (Required Once)

Ready 4 Forms encrypts TOTP secrets at rest with `MFA_KEY` (AES-256-GCM bound to user ID). Because the MODC App Store listing does not ship a `.env` file, this is a **one-time post-install step** (and a one-time post-update step when upgrading from `< 0.1.8`). Until `MFA_KEY` is configured, the app still starts and runs migrations cleanly, while TOTP enrollment and `/admin/` stay locked (`503`). Once added to `.env`, MODC preserves it across all future updates.

1. Open **Terminal** in MODC (or SSH into your MODC server) and generate + append a 32-byte canonical base64 `MFA_KEY`:
   ```bash
   ENV_FILE="$HOME/.local/share/omarchy-server/apps/installed/ready-for-forms/.env"
   touch "$ENV_FILE" && chmod 600 "$ENV_FILE"
   grep -q '^MFA_KEY=' "$ENV_FILE" || echo "MFA_KEY=$(openssl rand -base64 32)" >> "$ENV_FILE"
   grep '^MFA_KEY=' "$ENV_FILE"
   ```
   Save a backup copy of the printed `MFA_KEY=...` line in your password manager (losing it makes stored TOTP secrets undecryptable and requires `npm run operator -- reset-mfa`).

   *(Optional on fresh public/shared installs)*: to gate the zero-user `/login.html` admin claim with a one-time startup token printed to container logs, also add `ADMIN_CLAIM_TOKEN=auto` to the same `.env` file.

2. In MODC, open **Apps → Ready 4 Forms → Restart** so the container recreates with the new `.env` settings.

3. Open **Ready 4 Forms** and complete TOTP enrollment:
   - **Fresh install (0 users):** open `/login.html`, fill out **Claim administrator seat**, and click submit. You are redirected automatically to `/account.html#mfa`. Confirm your password to reveal the QR code, scan it with your authenticator app, verify a 6-digit code, and copy/download your 8 single-use recovery codes to unlock `/admin/`.
   - **Existing install (upgrading from `< 0.1.8`):** sign in with your existing administrator account on `/login.html`, open `/account.html#mfa`, enter your current password to display the QR code, confirm a 6-digit code, and copy/download your 8 single-use recovery codes to unlock `/admin/`.

---

## 3. Reach it over your Tailnet (including from an iPad)

1. Install **Tailscale** from MODC's built-in App Store (if you haven't already) and log in to your tailnet.
2. On your iPad (or laptop), connect to the same Tailscale tailnet and open MODC at your server's Tailscale address (`https://<server-tailscale-name>:7780` or `http://<tailscale-ip>:7780`).
3. Sign in to MODC and open **Ready 4 Forms** (either inside MODC or directly at `https://<server-tailscale-name>:3410`).
4. For the best iPad experience:
   - Trust your MODC server's certificate authority (**Settings → Security** in MODC) so Safari loads the app over `https://` without warnings (and marks the `r4f_session` cookie `Secure`).
   - Open `/`, `/batch/`, or `/records/` in Safari and tap **Share → Add to Home Screen**.

App accounts and roles (`admin`, `pilot`, `mechanic`, `viewer`) are managed on `/admin/` after signing in.

---

## 4. Configure email (internal SMTP or Postmark) and custom settings

Never commit secrets to git. Put site-specific overrides in `.env` inside the installed app folder on your MODC server:

```bash
~/.local/share/omarchy-server/apps/installed/ready-for-forms/.env
```

Because the store listing does not ship a `.env` file, MODC preserves this file across app updates.

### Option A: Internal SMTP server on MODC (no Postmark needed)

`ready-for-forms` joins MODC's shared container network (`shared: true`), so `SMTP_HOST` can be:

- another MODC mail app's container name (for example `<mail-app>_<service>_1`),
- your MODC server's IP or Tailscale hostname (for a mail server running on the host or another node on your tailnet), or
- an external SMTP relay.

Example `.env` (edit via MODC's **Terminal** or SSH):

```dotenv
# Keep DRY_RUN=1 until you have verified downloads on an iPad and tested sending.
DRY_RUN=0

# Internal SMTP server or relay
MAIL_PROVIDER=smtp
MAIL_FROM=forms@yourdomain.com
DEFAULT_TO_EMAIL=you@yourdomain.com
MAIL_BCC=
SMTP_HOST=192.168.1.10
SMTP_PORT=587
# Leave SMTP_SECURE blank to auto-detect (true on port 465, STARTTLS/plain otherwise)
SMTP_SECURE=
# Optional: leave both blank for an unauthenticated internal relay
SMTP_USER=
SMTP_PASS=
# Set to false only if your internal mail server uses a self-signed certificate
SMTP_TLS_REJECT_UNAUTHORIZED=true

# TOTP MFA encryption key (generate with: openssl rand -base64 32)
MFA_KEY=replace-with-32-byte-base64-key
# Optional: set to 'auto' (prints one-time token on first startup) or a shared secret for zero-user /login.html admin claim
ADMIN_CLAIM_TOKEN=auto
# Optional: allow authorized visitors (e.g. behind Tailnet, MODC sign-in, or Cloudflare Access) to self-register on /login.html
# Also toggleable at runtime on /admin/. Valid default roles: viewer, pilot, mechanic (admin is never allowed).
SELF_REGISTRATION_ENABLED=false
SELF_REGISTRATION_DEFAULT_ROLE=viewer
```

Open `/login.html` after restarting to claim the initial administrator seat (no `ADMIN_PASSWORD` needed in `.env`), enroll an authenticator app on `/account.html#mfa`, and download your 8 single-use recovery codes to unlock `/admin/`. From `/admin/`, you can also enable or disable self-service registration and pick its safe default role (`viewer`, `pilot`, or `mechanic`) at runtime without restarting the container (note: keep self-registration off on unauthenticated public URLs; enable it only behind a trusted network/identity gate such as your Tailnet, MODC sign-in, or Cloudflare Access).

### Option B: Postmark transactional email

```dotenv
DRY_RUN=0
MAIL_PROVIDER=postmark
MAIL_FROM=forms@yourdomain.com
POSTMARK_SERVER_TOKEN=your-postmark-server-token
POSTMARK_MESSAGE_STREAM=outbound
DEFAULT_TO_EMAIL=fltdocs@yourdomain.com
MAIL_BCC=
```

After saving `.env`:

1. In MODC, open **Apps → Ready 4 Forms → Restart** (this recreates the container so the new `.env` values are applied).
2. Check `https://<server-tailscale-name>:3410/api/config` and confirm `"dryRun": false` and `"mailReady": true`.
3. Send one test form to your own address (or `test@blackhole.postmarkapp.com` for Postmark) before live use.

---

## 5. Managing serial numbers, audit integrity, and operator recovery

MFA-verified administrators can choose the organization-wide serial scheme (**Per tail** or **Plain sequential (`global`)**) and configure per-tail or global **START**, **prefix**, and **padding** settings directly in the browser on `/configure/`. Lowering `START` never moves an existing counter backwards. From `/configure/` (the **Issued & Voided Serials** ledger) or `/records/`, MFA-verified administrators can also permanently void an issued serial with a required audit reason (preserving the consumed number and marking any linked form submission as `void`).

Admins can also trigger hash-chain verification from the **Audit Chain Integrity** card on `/admin/`, and crews/auditors can inspect retained PDFs and submission histories at `/records/`.

For CLI serial inspection/updates, SHA-256 hash-chain verification across `audit_log`, or audited MFA/admin emergency recovery, open **Apps → Ready 4 Forms → Shell** in MODC and run:

```bash
npm run serial-scope -- N602AB --start 123
npm run verify-audit
npm run operator -- reset-mfa chief@yourdomain.com "Lost phone on layover"
npm run operator -- promote chief@yourdomain.com "Re-enrolled TOTP MFA"
npm run operator -- demote backup@yourdomain.com "Rotate backup admin"
```

---

## 5b. Bot API on port 3412

MODC's sign-in gateway on `3410` only admits signed-in browsers (it answers a bot's request with a `302` to MODC
sign-in), so bots can't use the app's normal routes. For them the app has a second, separate listener: a
**bearer-token** API on port `3412` (container port `3001`). It is the same pattern bot-relay-mcp uses for its
direct port. **Signing stays human-only: no route here can sign, approve, release, skip, or complete a
batch or a document, whatever token is used.** On the main app, scoped agent Bearer tokens may prepare,
rename, place, and preview unlocked batches (`batch:prepare`, `batch:read`) and fetch PDFs/ZIPs
(`batch:download`, `batch:read`), while signing, skipping, signature selection, and completion refuse
Bearer tokens (`403` `human_session_required`). One-click agent invites and API tokens default to full
non-signing privileges (`DEFAULT_AGENT_SCOPES`).

- **Off by default.** The listener starts only when `BOT_API_ENABLED=1` or a valid `BOT_READ_TOKEN_SHA256` is set.
- **Two kinds of token.**
  - **Scoped tokens** issued by an admin (`POST /api/admin/tokens`, one-time agent invites, or the Admin page) to a user; stored hashed in
    the database, revocable, optionally expiring. The scopes that mean anything for batches:

    | Scope | Allows |
    | --- | --- |
    | `bot:read` or `batch:read` | `GET` status, queue, batch metadata, and main-app `original.pdf` / `preview.pdf` / `signed.pdf` / `download.zip` |
    | `batch:prepare` | create/rename an unlocked batch, upload a PDF, read `original.pdf` / `preview.pdf`, and `PUT` batch/document `placement` on the main app |
    | `batch:download` | download signed PDFs (`/api/bot/documents/:id/signed.pdf` and main-app `signed.pdf` / `download.zip`) |

    Scopes are checked independently per route (`batch:prepare` lets an agent stage, place, rename, and preview batches without granting `batch:download` for final signed sets). A token with none of `BOT_LISTENER_SCOPES` is refused on the bot listener with `401`.
  - **Legacy static read token** (`BOT_READ_TOKEN_SHA256`, a SHA-256 digest): the read routes only. It can never
    upload or download (`403`).
- **Who acts.** Uploads and downloads are attributed to the token's user in the audit log (`actor_user_id`), with
  `"via": "bot-api"` in the details (`batch.create`, `batch.document.upload`, `batch.document.reject`,
  `batch.document.download`). For `batch:prepare` the user must hold the admin, pilot or mechanic role, as for
  uploads from the signed-in app (otherwise `403`). Suggest a dedicated user such as "Pilot Records bot" and treat
  its password as unused. A revoked token, an expired token or a deactivated user is `401`.
- **Methods.** `GET`/`HEAD` plus exactly three `POST`/`GET` write-scope routes (below). Everything else is `405`.
  `HEAD` is refused on the download route so a probe can't trigger an audited download.
- **Metadata routes carry no PDFs**, no signature images or hashes, no error text, and no form
  submissions (`batch` and `documents` include non-sensitive `name`, `serialEnabled`, and `placement` metadata
  so agents can inspect and adjust placements). `filename` is always included so a queue entry can be matched to
  a document; treat every token like a sensitive credential.
- **Rate limits.** After 5 bad tokens from one address in 10 minutes the listener answers `429` for the rest of the
  window (a valid token without the needed scope is `403`, not a bad token). Creating batches is limited to 10 per
  address per 10 minutes. The address is the TCP peer address; `X-Forwarded-For` is never trusted.
- **Check order.** Method (`405`), token (`401`/`429`), route (`404`/`405`), then scope and role (`403`), so an
  unauthenticated caller can't learn which paths exist.
- **Same rules as the signed-in upload.** Uploads use the same batch service: `BATCH_MAX_FILES`,
  `BATCH_MAX_FILE_MB`, `BATCH_MAX_TOTAL_MB`, PDF validation (encrypted, unreadable, empty and over-long PDFs are
  refused), file-name cleaning and the same audit records (file names are never written to the audit log). The bot
  path additionally requires the body to start with the `%PDF-` magic bytes.
- **Network.** MODC opens `3412/tcp` in the firewall for all interfaces, and the API is plain HTTP. On a tailnet the
  WireGuard link encrypts it. If the server is also on a LAN you don't trust, restrict `3412` to the `tailscale0`
  interface in the firewall.

### Endpoints

| Route | Scope | Returns |
| --- | --- | --- |
| `GET /api/bot/status` | read | `{ ok, version, scopes, dryRun, db, batchEnabled, queue: { pendingDocuments, signingDocuments, skippedDocuments, openBatches }, lastSignedAt }` (`scopes` are the caller's own: `["bot:read"]` for the static token) |
| `GET /api/bot/queue` | read | `{ totals: { pending, signing, skipped }, batches: [{ batchId, createdAt, signerName, documents: [{ documentId, position, filename, pageCount, status, originalSha256, claimedAt, hasError }] }] }`, covering documents still unsigned in the latest 50 batches |
| `GET /api/bot/batches` | read | `{ batches: [{ batchId, kind, name, serialEnabled, serialScope, placement, createdAt, updatedAt, signerName, counts }] }` for the latest 50 batches |
| `GET /api/bot/batches/:id` | read | `{ batch, documents }`; each document has the queue fields plus `placement`, `signedAt`, `serial` and `signedSha256` |
| `POST /api/bot/batches` | `batch:prepare` | `201 { batch }`: a new, empty, pending batch. Accepts optional `name`, `kind` (`generic` \| `duty-assignment`), `serialEnabled`, `serialScope`, `serialPrefix`, `timezone` via JSON body or query params (when `timezone` is omitted, falls back to the workspace default set in Org Configure, then `DEFAULT_TIMEZONE`, then `UTC`) |
| `POST /api/bot/batches/:id/documents?name=<file name>.pdf` | `batch:prepare` | `201 { document }` (queue fields plus `batchId`). Body is the raw PDF with `Content-Type: application/pdf`, one file per request |
| `GET /api/bot/documents/:id/signed.pdf` | `batch:download` | `200` the signed PDF (`Content-Disposition: attachment`, `Cache-Control: no-store`), by document id |

Status codes for upload and download: `400` missing `?name=`; `401` no, wrong, revoked or expired token; `403`
missing scope or a role that may not upload; `404` unknown batch or document; `405` wrong method; `409` the batch
already has a signed or signing document (upload into a new batch) or `batch_full` (more than `BATCH_MAX_FILES`), or
the document is not signed yet (download); `413` over `BATCH_MAX_FILE_MB` (also when streamed without a
`Content-Length`) or `batch_too_large` (over `BATCH_MAX_TOTAL_MB`); `415` not `application/pdf`, or not a PDF; `422` an
unusable PDF (encrypted, empty, unreadable, no pages or too many pages); `429` throttled. Error bodies are
`{ "error": "...", "code": "..." }`. A **pending** batch is one where nothing has been signed or is being signed. A
failed upload leaves the batch untouched.

### Setting it up

1. Make sure an admin exists with TOTP MFA enrolled: set `MFA_KEY` (`openssl rand -base64 32`) in `.env`, claim the
   initial administrator seat on `/login.html`, and enroll TOTP MFA + save recovery codes on `/account.html#mfa` to
   unlock `/admin/`. (Headless `ADMIN_EMAIL` / `ADMIN_PASSWORD` or `npm run create-admin` also remain supported while zero
   users exist.)
2. As that admin, create the bot's user (Admin page, role `mechanic` is enough for uploads) and issue it tokens with
   `POST /api/admin/tokens` (`{ userId, name, scopes, expiresInDays? }`). The raw token (`r4f_...`) is shown once:
   write it to a `0600` file and never paste it into a chat, issue, PR or log:

   ```bash
   umask 077
   # paste the token into the file, e.g. ~/bot-relay-secrets/ready-for-forms-bot-prepare.token
   ```

3. Start the listener: keep `BOT_READ_TOKEN_SHA256` set, or add `BOT_API_ENABLED=1` to `.env`, and restart
   **Ready 4 Forms** in MODC. Updating to this version may ask you to approve the extra open port.
4. From a tailnet machine:

   ```bash
   T=$(cat ~/bot-relay-secrets/ready-for-forms-bot-prepare.token)
   B=$(curl -s -X POST -H "Authorization: Bearer $T" http://<server-tailscale-name>:3412/api/bot/batches | jq .batch.batchId)
   curl -X POST -H "Authorization: Bearer $T" -H 'Content-Type: application/pdf' --data-binary @letter.pdf \
     "http://<server-tailscale-name>:3412/api/bot/batches/$B/documents?name=letter.pdf"
   curl -OJ -H "Authorization: Bearer $(cat ~/bot-relay-secrets/ready-for-forms-bot-download.token)" \
     http://<server-tailscale-name>:3412/api/bot/documents/<id>/signed.pdf
   ```

   (On the shared box, use `ts-curl` instead of `curl`.)

To rotate or cut off a bot, revoke its token on the Admin page (or `POST /api/admin/tokens/:id/revoke`). For the
legacy static token, replace or remove its digest in `.env` and restart.

---

## 6. Updating to a new version

When you want to roll out a new release to your MODC server:

1. Bump `"version"` in `package.json`, `version:` in `ready-for-forms/omarchy-app.yml`, and the `ghcr.io/fearjet44/ready-for-forms:<version>` tag in `ready-for-forms/docker-compose.yml`.
2. Push to `main` and wait for the **container** workflow to finish publishing the new image tag.
3. In MODC, open **App Store → Check for new apps** and update **Ready 4 Forms**. Your PostgreSQL database (`data/db`), dry-run output (`data/out`), and `.env` file are preserved.
4. If upgrading from `< 0.1.8` for the first time, complete the one-time **Section 2b** step above to add `MFA_KEY` to `.env`, restart the app, and enroll TOTP MFA on `/account.html#mfa`.

---

## 7. Standalone Docker / Podman Compose (optional)

`ready-for-forms/docker-compose.yml` also works outside MODC. From `ready-for-forms/`:

```bash
APP_SEED_32=$(openssl rand -hex 16) \
docker compose up -d
```

Then open `http://localhost:3410`.

---

## 8. Submitting to the MODC App Store later (optional)

`ready-for-forms/omarchy-app.yml` and `ready-for-forms/docker-compose.yml` already follow the
[Modc App Store submission format](https://github.com/MyOwnDataCenter/Modc-app-store/blob/main/CONTRIBUTING.md).
If you later decide to submit Ready 4 Forms to the community store, copy the `ready-for-forms/`
folder into a fork of `MyOwnDataCenter/Modc-app-store`, run `npm ci && npm run validate` to
confirm port `3410` and id `ready-for-forms` are free, and open a pull request.

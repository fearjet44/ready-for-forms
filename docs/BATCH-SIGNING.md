# Batch signing

Authorized users (`admin`, `pilot`, or `mechanic`) sign a stack of PDFs in one sitting — either a **generic** batch (with or without sequential serial numbers) or a **duty-assignment** batch. PDFs can be uploaded manually in `/batch/` or staged, named, placed, and previewed ahead of time by an agent using a scoped Bearer token (`batch:prepare`, `batch:read`). A signed-in human steps through the queue, confirms signing PIN and intent, taps once to sign each document, and downloads the signed set as one ZIP.

The signature is an image stamp (drawn with finger/Apple Pencil or uploaded from a PNG/JPEG file), the same signer-bound electronic signature model as the Tech Log. When serials are enabled, each signed document receives a sequential serial (such as `DA-0001` or a custom prefix) from the transactional allocator (issued only on sign, never reused, voided on stamp failure). When serials are disabled (`serialEnabled: false`), no serial stamp is added and no serial counter is consumed.

Nothing in this feature is deployed from the repo. Render and Neon stay manual, and no secret belongs in git.

## Using it on the iPad

1. Open the app over HTTPS, sign in with your user account, and tap **Batch** (or go straight to `/batch/`).
   The first time, use Safari's Share menu and **Add to Home Screen** so it opens full screen
   the next time. The icon is the navy tile with the signature stroke.
2. Optionally enter a **Batch name** (for example `Letters to sign 16DEC2026`), choose **Batch kind** (`Generic PDF batch` default or `Duty assignment`), toggle **Number with serials** on or off (with an optional serial prefix), and tap **New batch**. You can also rename an unlocked batch on the batch setup page or via `PATCH /api/batch/batches/:id`.
3. Tap **Choose PDFs** (or drop files onto the box) and pick the PDFs. Several at once is
   fine. Only PDFs are accepted. A Word file, including one renamed to `.pdf`, is refused with
   *Export it to PDF first (in Word: File > Save As > PDF)*.
4. Draw the signature once with a finger or Apple Pencil, upload a signature image file from disk,
   or tap **Use saved** to reuse a signature saved on your signer profile. Enter the signer name
   and tap **Use this signature**.
5. Tap **Place and sign**. The first document fills the screen.
   - If the PDF has an AcroForm signature/date field, an `Authorized signature` / `Signature:` /
     `Date` anchor label, or a letter closing line (`Sincerely,`, `Respectfully,`, `Regards`),
     placement is pre-positioned automatically within the signer's column (avoiding adjacent column
     dividers). When a multi-page letter puts `Date:` on page 1 and the signature on page 2,
     `placement.date` can target its own `page`/`anchor` independently (`Date on this page` in the
     UI, or via the placement API).
   - **Every letter** (the default) uses that placement for the whole batch. **Only this letter**
     adjusts the one on screen and leaves the others alone.
   - The signed date is stamped at the date placement (or beside the signature). When serials are
     enabled, the serial lands in the bottom-right clear space on page 1 (automatically shifting to
     an alternate margin slot if text is present there).
6. Confirm the intent attestation and unlock your **Signing PIN** (4–8 digits, cached for
   `BATCH_PIN_MINUTES`), then tap **Sign**. That one tap signs the letter, flattens it, and moves
   to the next. The top of the screen shows the progress, such as **7 of 23**. **Skip** leaves a
   document unsigned. **Back** and **Next** move through the queue without signing. A document that
   is already signed shows **Signed** and cannot be signed again; a second tap does not take a
   second serial. Tap **Done** when finished to return to the batch overview or download the ZIP.
7. Tap **ZIP** (or **Download ZIP** on the batch page).
   - If the batch has a custom name, the archive is named `<Sanitized-Batch-Name>.zip` (otherwise
     `<scope>-batch-<id>-<YYYY-MM-DD>.zip` or `batch-<id>-<YYYY-MM-DD>.zip` when serials are off).
   - Signed PDFs are named `<serial>_<original name>.pdf` when serialized or `<original name>.pdf`
     when serials are off (duplicate upload names are deduplicated safely), alongside `manifest.csv`.
   - Skipped and unsigned documents appear in `manifest.csv` (`status` = `unsigned`) and are not
     included as PDFs in the ZIP.

## Agent preparation & PDF access

Agents with scoped Bearer tokens (`r4f_...`) can automate batch preparation while signing remains human-only:

- `POST /api/batch/batches` and `PATCH /api/batch/batches/:id` (`batch:prepare`): create and rename unlocked batches (`via: "api-token"` in `audit_log`).
- `POST /api/batch/batches/:id/documents` (`batch:prepare`): upload PDFs and receive auto-detected `placement`.
- `PUT /api/batch/batches/:id/placement` and `PUT /api/batch/batches/:id/documents/:id/placement` (`batch:prepare`): set or adjust batch and per-document signature/date placement (including `placement.date.page` / `placement.date.anchor` for cross-page dates). Refused once signed or completed.
  - `anchor` defaults to `"start"`, meaning `page` is a 0-based page index (`page: 0` is the first page). `anchor: "end"` counts backward from the last page and is only valid with `page: 0` (the last page itself); `anchor: "end"` with `page > 0` is rejected with HTTP 400. When updating `page` on a placement that was auto-detected on a last page (`{ page: 0, anchor: "end" }`), switch `anchor` to `"start"` — otherwise the signature would silently count backward from the end.
  - The per-document placement response includes the resolved target page: `resolvedPage` (0-based) and `resolvedPageNumber` (1-based), plus `resolvedDatePage` / `resolvedDatePageNumber` when the effective placement carries a `date` box, so callers can immediately see which page the signature (and date) will land on.
- `GET /api/batch/batches/:id/documents/:id/original.pdf` and `preview.pdf` (`batch:read`, `bot:read`, or `batch:prepare`): inspect originals or rendered previews (shows `DRAFT` when serials are enabled, never consumes a serial).
- `GET /api/batch/batches/:id/documents/:id/signed.pdf` and `GET /api/batch/batches/:id/download.zip` (`batch:download`, `batch:read`, or `bot:read`): retrieve signed outputs.
- Signing (`sign`), `skip`, `signature`, `complete`, and `deliver` remain strictly human-only (`403 human_session_required` for Bearer tokens).

The manifest columns are: position, serial, status, note, original filename, original SHA-256, signed filename, signed SHA-256, signer, and signed-at in UTC. A serial voided because stamping failed is listed in `voided_serials` and is never reused; tap Sign again and the letter gets the next number.

If a signing request is interrupted, the page can simply be signed again. A claim that never finished is voided after two minutes and a new serial is issued.

## What is stored

Originals and signed PDFs are rows in Postgres (`bytea`), not files on the Render disk. A restart, deploy, or spin-down does not lose a batch. The free Render filesystem is ephemeral; this feature does not use it.

Each upload, placement, sign, void, and download is a row in the append-only, hash-chained `audit_log` (recording actor user ID and signature intent). The upload audit records the SHA-256 and size, not the filename. Downloads record the serial and the signed PDF's SHA-256.

## Configuration

All of these are environment variables. Real values go in the Render Dashboard or a local `.env` that is never committed. `.env.example` lists the names only.

| Variable | Default | Notes |
| --- | --- | --- |
| `SESSION_HOURS` | `12` | Browser login session lifetime (`r4f_session` cookie, HttpOnly and SameSite=Lax). |
| `BATCH_PIN_MINUTES` | `60` | How long a verified signing PIN unlocks batch signing before re-prompting. |
| `PIN_MAX_ATTEMPTS` / `PIN_LOCKOUT_MINUTES` | `5` / `15` | Failed signing PIN attempts before lockout and lockout duration. |
| `BATCH_MAX_FILES` | `50` | Most PDFs in one batch. |
| `BATCH_MAX_FILE_MB` | `5` | Largest single PDF. |
| `BATCH_MAX_TOTAL_MB` | `50` | Most PDF bytes in one batch. |

`DATABASE_URL` is required in production, same as the rest of the app. Without it the app falls back to a SQLite file on local disk, which disappears on every Render restart.

`DRY_RUN` does not apply here. Batch signing never sends email.

## Steps only Justin can do

These need the Render and Neon accounts. The repo cannot do them, and it must not contain the secrets.

1. In Render, create the web service from the Blueprint (`render.yaml`) or connect the existing `ready-for-forms` service to it. Deploys stay manual (`autoDeployTrigger: off`). Do not turn on auto-deploy.
2. Create the Neon database if it does not already exist, and copy its pooled `postgres://` connection string.
3. In the Render Dashboard, set the secret and site values (they are `sync: false` in the Blueprint, so they are never read from git):
   - `DATABASE_URL` — the Neon string
   - `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`, `ADMIN_PIN` — initial admin bootstrap (remove `ADMIN_PASSWORD` / `ADMIN_PIN` once the first admin exists)
   - the existing mail values when you want the forms to send (`MAIL_FROM`, `POSTMARK_SERVER_TOKEN`, `SMTP_*`, and `DRY_RUN=0` only after a verified test send)
4. Trigger a manual deploy and wait until `/healthz` returns `{"ok":true}`. The first boot applies all pending migrations and bootstraps the initial admin. Then on the iPad, sign in at `https://<the-service>.onrender.com/`, open `/batch/`, and use **Add to Home Screen**.

The free instance sleeps after about 15 minutes of idle, so the first tap after that takes a few seconds. The batch itself is in Neon and is still there when it wakes.

## Trying it from the iPad against the Linux box

Same Wi-Fi, no Render and no accounts. This is plain HTTP (`COOKIE_SECURE=false` if needed), so use it to try the flow, not to keep records.

On the box, from a checkout of this repo:

```bash
npm install
npm run create-admin -- --email admin@example.com --name "Chief Pilot" --password "long-test-passphrase" --pin 1234
export HOST=0.0.0.0
npm run dev
```

`npm run dev` uses SQLite at `./data/dev.sqlite` when `DATABASE_URL` is unset, which is fine for a trial. Find the box's address with `hostname -I` and on the iPad open `http://<that-address>:3000/batch/`.

`npm run sample:letters` writes four fake letters (A. Testpilot and similar) into `out/letters/` to upload. They are generated, not real assignments.

To point the trial at Neon instead of SQLite, export `DATABASE_URL` in the same shell. Do not write it into a file that gets committed.

## Tests

`npm test` covers both storage backends. The Postgres run needs Postgres 16:

```bash
TEST_DATABASE_URL=postgres://r4f@localhost:5432/r4f_test npm test
```

Batch coverage includes a refused `.docx`, the `DA` scope staying separate from the Tech Log scopes, no serial on upload / preview / skip, one serial when Sign is tapped several times at once, a voided serial when stamping fails, signing PIN lockout and intent enforcement, AcroForm/anchor placement detection and clear-space serial stamping, the ZIP and `manifest.csv`, and one placement applied across letters of different page sizes.

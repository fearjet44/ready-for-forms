# Batch signing

The Chief Pilot signs a stack of duty-assignment letters in one sitting. Each letter is a PDF
already filled out somewhere else (exported from Word). He uploads them in bulk, steps through
the queue on an iPad, taps once to sign each one, and downloads the signed set as one ZIP.

The signature is an image stamp, the same kind of finger / Apple Pencil mark as the Tech Log.
There is no certificate and no cryptographic signature. Each signed letter gets its own serial
from the `DA` scope (`DA-0001`, `DA-0002`, …), which is a different counter from the Tech Log's
per-tail numbers and goes through the same transactional allocator: issued only when he taps
Sign, never reused, and voided with a reason if the stamp fails.

Nothing in this feature is deployed from the repo. Render and Neon stay manual, and no secret
belongs in git.

## Using it on the iPad

1. Open the app over HTTPS and tap **Duty assignment letters** (or go straight to `/batch/`).
   The first time, use Safari's Share menu and **Add to Home Screen** so it opens full screen
   the next time. The icon is the navy tile with the signature stroke.
2. Enter the batch passcode. This is one shared gate for the batch pages until personal logins
   arrive (M1). It is not a signing PIN, and it is not the forms `ACCESS_CODE`.
3. Tap **New batch**. That starts an empty batch; every upload belongs to it.
4. Tap **Choose PDFs** (or drop files onto the box) and pick the letters. Several at once is
   fine. Only PDFs are accepted. A Word file, including one renamed to `.pdf`, is refused with
   *Export it to PDF first (in Word: File > Save As > PDF)*.
5. Draw the signature once with a finger or Apple Pencil, enter the signer name, and tap
   **Use this signature**. Leave **Save this signature for next time** on to reuse it from the
   signer list on the next batch, or tap **Use saved** if it is already there.
6. Tap **Place and sign**. The first letter fills the screen.
   - Tap the page, or drag the blue box, to put the signature where it should go. Drag the
     dot at the box's corner to resize it. On a letter with more than one page, **Previous
     page** / **Next page** chooses the page. The last page is the default.
   - **Every letter** (the default) uses that place for the whole batch. **Only this letter**
     adjusts the one on screen and leaves the others alone.
   - The date is stamped beside the signature, and the serial lands at the top right of page 1.
7. Tap **Sign**. That one tap signs the letter and moves to the next. The top of the screen
   shows the progress, such as **7 of 23**. **Skip** leaves a letter unsigned. **Back** and
   **Next** move through the queue without signing. A letter that is already signed shows
   **Signed** and cannot be signed again; a second tap does not take a second serial.
8. Tap **ZIP** (or **Download ZIP** on the batch page). The archive holds one PDF per signed
   letter, named `DA-0001_<original name>.pdf`, plus `manifest.csv`. Skipped and unsigned
   letters are rows in the manifest (status `unsigned`) and are not files in the ZIP.

The manifest columns are: position, serial, status, note, original filename, original SHA-256,
signed filename, signed SHA-256, signer, and signed-at in UTC. A serial voided because stamping
failed is listed in `voided_serials` and is never reused; tap Sign again and the letter gets the
next number.

If a signing request is interrupted, the page can simply be signed again. A claim that never
finished is voided after two minutes and a new serial is issued.

## What is stored

Originals and signed PDFs are rows in Postgres (`bytea`), not files on the Render disk. A
restart, deploy, or spin-down does not lose a batch. The free Render filesystem is ephemeral;
this feature does not use it.

Each upload, placement, sign, void, and download is a row in the append-only `audit_log`. The
upload audit records the SHA-256 and size, not the filename. Downloads record the serial and
the signed PDF's SHA-256.

## Configuration

All of these are environment variables. Real values go in the Render Dashboard or a local
`.env` that is never committed. `.env.example` lists the names only.

| Variable | Default | Notes |
| --- | --- | --- |
| `BATCH_PASSCODE` | unset | The batch pages and `/api/batch/` answer 503 until this is set and at least 8 characters. Rotating it ends every open session. |
| `BATCH_SESSION_HOURS` | `12` | How long an unlock lasts. The session cookie is HttpOnly and SameSite=Strict, and Secure when the page is served over HTTPS. |
| `BATCH_MAX_FILES` | `50` | Most PDFs in one batch. |
| `BATCH_MAX_FILE_MB` | `5` | Largest single PDF. |
| `BATCH_MAX_TOTAL_MB` | `50` | Most PDF bytes in one batch. |

`DATABASE_URL` is required in production, same as the rest of the app. Without it the app falls
back to a SQLite file on local disk, which disappears on every Render restart.

`DRY_RUN` does not apply here. Batch signing never sends email.

## Steps only Justin can do

These need the Render and Neon accounts. The repo cannot do them, and it must not contain the
secrets.

1. In Render, create the web service from the Blueprint (`render.yaml`) or connect the existing
   `ready-for-forms` service to it. Deploys stay manual (`autoDeployTrigger: off`). Do not turn
   on auto-deploy.
2. Create the Neon database if it does not already exist, and copy its pooled `postgres://`
   connection string.
3. In the Render Dashboard, set the secret and site values (they are `sync: false` in the
   Blueprint, so they are never read from git):
   - `DATABASE_URL` — the Neon string
   - `BATCH_PASSCODE` — 8 or more characters, chosen by you and not committed anywhere
   - the existing mail values when you want the forms to send (`MAIL_FROM`, `POSTMARK_SERVER_TOKEN`, and `DRY_RUN=0` only after a dry-run check)
4. Trigger a manual deploy and wait until `/healthz` returns `{"ok":true}`. The first boot
   applies the batch-signing migration. Then on the iPad, open `https://<the-service>.onrender.com/batch/`,
   enter the passcode, and use **Add to Home Screen**.

The free instance sleeps after about 15 minutes of idle, so the first tap after that takes a
few seconds. The batch itself is in Neon and is still there when it wakes.

## Trying it from the iPad against the Linux box

Same Wi-Fi, no Render and no accounts. This is plain HTTP, so use it to try the flow, not to
keep records.

On the box, from a checkout of this repo:

```bash
npm install
export BATCH_PASSCODE='choose-a-local-passcode'
export HOST=0.0.0.0
npm run dev
```

`npm run dev` uses SQLite at `./data/dev.sqlite` when `DATABASE_URL` is unset, which is fine for
a trial. Find the box's address with `hostname -I` and on the iPad open
`http://<that-address>:3000/batch/`.

`npm run sample:letters` writes four fake letters (A. Testpilot and similar) into `out/letters/`
to upload. They are generated, not real assignments.

To point the trial at Neon instead of SQLite, export `DATABASE_URL` in the same shell. Do not
write it into a file that gets committed.

## Tests

`npm test` covers both storage backends. The Postgres run needs Postgres 16:

```bash
TEST_DATABASE_URL=postgres://r4f@localhost:5432/r4f_test npm test
```

Batch coverage includes a refused `.docx`, the `DA` scope staying separate from the Tech Log
scopes, no serial on upload / preview / skip, one serial when Sign is tapped several times at
once, a voided serial when stamping fails, the ZIP and `manifest.csv`, and one placement
applied across letters of different page sizes.

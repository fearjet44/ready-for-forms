# ready-for-forms

Ready 4 Forms: iPad form filling, e-signature, serialized PDFs for small flight departments
(Part 91 / 91K / 135).

Pilots open a form on an iPad, fill it in, sign with a finger or Apple Pencil, and the app
renders the official PDF and emails it (via Postmark) to the right people. Forms are defined
by files, records go to Postgres, and serial numbers are allocated transactionally so a
number is never issued twice.

**Status: milestone M0.** This milestone is the foundation: a multi-form registry, PDF fill,
mail, the storage layer and the Render Blueprint. See the [roadmap](#roadmap).

## Quick start

```bash
npm install
npm run dev          # http://localhost:3000, DRY_RUN on, SQLite at ./data/dev.sqlite
npm test             # unit + HTTP tests (SQLite); Postgres tests skip without TEST_DATABASE_URL
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/r4f_test npm test   # also run the Postgres contract
```

Requires Node 22.13 or newer (uses the built-in `node:sqlite` for local dev and tests).

Other scripts:

| Script | Purpose |
| --- | --- |
| `npm start` | Production start (`src/server.js`). Runs pending migrations on boot. |
| `npm run migrate` | Apply pending SQL migrations to `DATABASE_URL` (or `DB_PATH`). |
| `npm run extract-fields -- <pdf>` | List a PDF's AcroForm field names, types and rects. |
| `npm run build:form1-fields` | Regenerate `forms/tech-log-form1/form.json` from the measured grid. |
| `npm run build:cdc-placeholder` | Regenerate the placeholder CDC template (see below). |

## Configuration

All configuration comes from environment variables. Nothing secret is committed; see
`.env.example`.

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Render injects `PORT`. |
| `DRY_RUN` | `true` if no Postmark token, else `false` | When true, the PDF is rendered and recorded but no email is sent. |
| `POSTMARK_SERVER_TOKEN` | — | Secret. Postmark server API token. |
| `MAIL_FROM` | — | Verified Postmark sender signature. |
| `POSTMARK_MESSAGE_STREAM` | `outbound` | |
| `DEFAULT_RECIPIENT` | — | Optional flight-docs mailbox (e.g. `fltdocs@yourdomain`). It is added to every send by default, and the user can untick it per send. |
| `DATABASE_URL` | — | Secret. `postgres://` / `postgresql://` URL. This is the production store. |
| `DB_PATH` | `./data/dev.sqlite` | SQLite file, used **only when `DATABASE_URL` is unset**. `:memory:` works. |
| `PG_POOL_MAX` | `5` | Postgres pool size. Keep it small on free-tier databases. |

## Architecture

```
iPad Safari ──HTTP──▶ src/app.js (node:http router, static UI from public/)
                         │
                         ├─ forms/registry.js  ◀── forms/<id>/{form.json, template.pdf}
                         ├─ forms/values.js    validate + normalize submitted values
                         ├─ pdf/fill.js        pdf-lib: AcroForm fill or coordinate overlay, signatures
                         ├─ mail/postmark.js   fetch() to Postmark, DRY_RUN, default recipient
                         └─ storage/           repository interface
                              ├─ postgres.js   production (pg, DATABASE_URL)
                              └─ sqlite.js     local dev/tests (node:sqlite, DB_PATH)
migrations/{postgres,sqlite}/NNN_*.sql         schema, applied on boot / npm run migrate
```

### Request flow

1. `GET /api/forms` lists forms; `GET /api/forms/:id` returns the field definition that drives
   the generic UI (`public/fill.html`).
2. `POST /api/forms/:id/render` with `{ values }` returns the filled PDF (preview).
3. `POST /api/forms/:id/submit` with `{ values, recipients, includeDefaultRecipient }`:
   validates values, renders the PDF, writes a `submissions` row (with the template hash and
   PDF SHA-256; signature images are not stored), emails the PDF (or logs it in DRY_RUN),
   then marks the row `emailed` and appends an audit entry.
4. `GET /healthz` is the Render health check.

### Form registry

Each form is a directory `forms/<id>/` containing:

- `template.pdf`: the blank form, unmodified.
- `form.json`: metadata, email subject/body/filename templates (`{field_name}`, `{today}`),
  optional `rules` (`requireOneOf`, `mutuallyExclusive`), `sections`, and `fields`.

Each field has:

| Key | Meaning |
| --- | --- |
| `name` | Stable machine name, which is also the submitted value key. |
| `type` | `input` (entered by the user) or `calculated` (reserved for M3). |
| `widget` | `text`, `multiline`, `date`, `checkbox`, `signature`, or `choice` (circles a printed option). |
| `source` | `acroform` (write into the template's named field) or `overlay` (draw at `rect`). |
| `rect`, `page` | Overlay position in PDF points, origin bottom-left: `[x, y, width, height]`. |
| `grid` | `{ leg, row }` for multi-leg forms; the UI renders these as a table. |

The registry validates every definition at boot, so a broken `form.json` stops the server
instead of producing a bad PDF later.

### Forms in this repo

- **`cdc-attachment-a`**: the CDC Attachment A passenger attestation flow, ported in behavior
  from `AB-Jets/cdc-attestation`: fill, sign on glass, flatten, then email the PDF, with
  DRY_RUN and the optional default recipient. That repository was not accessible when M0
  was built, so `template.pdf` is a **generated placeholder AcroForm**
  (`scripts/build-cdc-placeholder.mjs`) with the same field names as `form.json`. To use the
  real template, drop it in as `template.pdf` and align `form.json` field names with
  `npm run extract-fields -- forms/cdc-attachment-a/template.pdf`.
- **`tech-log-form1`**: Tech Log Form 1 (Challenger). It is one landscape 792×612 page with an
  aircraft/VOR/APU header, 8 leg columns, remarks, and accept/return sign-offs. The supplied
  PDF is an Excel export. It has an `/AcroForm` dictionary, but its `/Fields` array is
  **empty** and the page has no widget annotations, so there are **0 AcroForm field names**
  to extract. Instead, `form.json` defines **281 overlay fields**: 25 header and sign-off
  fields, plus 8 legs × 32 rows. Their rects were measured from the template's ruled lines.
  All are `type: "input"` for now. Option rows (Regulation 91/135, PF P/S, Pax/Cargo P/C,
  Approach P/N/V) circle the printed option. Takeoffs and landings are split into day and
  night counts, and CG limits into FWD and AFT.

### Storage

`src/storage/repository.js` documents the interface (users, forms/submissions, serial
counters, audit log). Both backends implement it and run the same contract test suite
(`test/storage.contract.js`):

- **Postgres** (`pg`): the production implementation, selected whenever `DATABASE_URL` is
  set. Migrations run under a `pg_advisory_lock`, so two booting instances can't race.
- **SQLite** (`node:sqlite`): for local dev and tests only, used when `DATABASE_URL` is unset.

#### Serial numbers

- `serial_scopes` holds one counter row per scope. The scope is `'global'` or a tail number
  (normalized to upper case). Each row has a configurable `prefix`, `padding` and per-scope
  `start_number`, plus `next_number`.
- `allocateSerial` runs in a single transaction:
  `UPDATE serial_scopes SET next_number = next_number + 1 WHERE scope = $1 RETURNING next_number - 1, prefix, padding`,
  then `INSERT INTO serials`, then the audit row. The row lock serializes concurrent
  allocators, including across app instances. A rolled-back transaction leaves no gap,
  unlike a Postgres `SEQUENCE`.
- `serials` has `UNIQUE (scope, number)`, so a number can never be issued twice, even by a
  bug or manual SQL. Triggers forbid deleting or renumbering serials and reinstating voided
  ones. **Voiding keeps the number**: the row stays, with `status = 'void'`, a reason, who
  voided it, and when.
- Re-configuring a scope never moves `next_number` backwards. Raising START skips ahead;
  lowering it only changes the recorded setting. Each serial stores its `formatted` value,
  so changing the prefix doesn't rewrite history.

#### Audit log

`audit_log` is append-only: triggers reject `UPDATE` and `DELETE`. Serial issue, void and
scope configuration are written in the same transaction as the change, and submissions log
`submission.emailed` / `submission.dry_run`.

## Deploying on Render

`render.yaml` is a Blueprint for one free web service. Deploys are manual:
`autoDeployTrigger: off` is the current name for the deprecated `autoDeploy: false`. Secrets
(`DATABASE_URL`, `POSTMARK_SERVER_TOKEN`, `MAIL_FROM`, `DEFAULT_RECIPIENT`) are declared
`sync: false`, so they are entered in the Render Dashboard and never committed. `DRY_RUN`
starts as `"true"`.

Storage on the free instance:

- **Use Postgres via `DATABASE_URL`** (for example a free Neon database). It lives outside
  the instance, so records survive deploys, restarts and spin-downs.
- The Render filesystem is **ephemeral**. If `DATABASE_URL` is unset, the SQLite fallback
  writes to local disk and **loses everything on every deploy, restart or spin-down**. That
  is fine for a demo, but not for records.
- No persistent disk is configured, and none is needed. (Render disks require a paid instance
  anyway.)
- Free web services spin down after 15 minutes idle, so the first request after that takes a
  few seconds.

## Roadmap

- **M0 (this PR)**: multi-form registry; CDC Attachment A ported; Tech Log Form 1 template +
  overlay field map + basic fill/render; repository interface with Postgres + SQLite;
  transactional serials schema; append-only audit log; Render Blueprint.
- **M1: logins, PIN and audit (AC 120-78A).** Admin-managed user accounts and session login.
  A per-user signing PIN (hashed, with lockout) is re-entered to sign. Each signature binds
  the authenticated signer, intent to sign, timestamp and record. Signed PDFs are flattened
  and hashed. The audit trail is hash-chained for tamper evidence, and records can be
  retrieved by tail and date. These cover the AC 120-78A electronic signature and
  recordkeeping elements: identification, intent, association, integrity and retention.
- **M2: serials.** Allocate a serial on submit (per-tail page numbers for Form 1, or global),
  stamp it on the PDF, add an admin UI to configure prefix, padding and START per tail, and
  add a void flow that requires a reason.
- **M3: form-setup formulas.** `calculated` fields with formats `hh:mm`, `decimal` and
  `TENTHS`, which converts minutes to tenths per the Form 1 table (0-2=.0, 3-8=.1, 9-14=.2,
  15-20=.3, 21-26=.4, 27-32=.5, 33-38=.6, 39-44=.7, 45-50=.8, 51-56=.9, 57-59=1.0). Also
  `SUM` across legs: total block (IN minus OUT), duty total, total flight (Hobbs IN minus
  OUT), and This Page plus To Date equals Total.
- **M4: full Tech Log and CSV export.** The complete Form 1 workflow: carry To Date forward
  from the previous page per tail, validation, crew pick lists, per-tail history, and CSV
  export of pages and legs.

## Data rules

- Test fixtures use fake names and tails only (`Jane Testpassenger`, `A. Testpilot`,
  `N123AB`). Never commit real crew, passenger or aircraft records.
- The only binaries in the repo are the two blank templates in `forms/*/template.pdf`.
- No secrets in the repo. Configuration lives in environment variables only.

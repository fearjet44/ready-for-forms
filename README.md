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
| `npm run sample` | Dry-run CDC Attachment A samples (self and on-behalf) with fake data into `OUT_DIR`. Sends nothing. |

## Configuration

All configuration comes from environment variables. Nothing secret is committed; see
`.env.example`.

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Render injects `PORT`. |
| `DRY_RUN` | **on** | On unless explicitly `0`/`false`/`no`/`off` (any case). This one value drives both sending and the UI button label: "Create PDF (dry run)" or "Create PDF & send". In dry run, PDFs are written to `OUT_DIR` and returned for download, and nothing is emailed. |
| `OUT_DIR` | `out` | Where dry-run PDFs go. This is on the ephemeral disk on Render. |
| `ACCESS_CODE` | — | Secret, optional shared crew PIN. When set, the form pages show a blocking overlay until the code is accepted (see below). |
| `DEFAULT_TO_EMAIL` | — | Optional. Pre-fills **Email to** (e.g. `fltdocs@yourdomain`). Users can edit or clear it, and a blank Email to means download only. |
| `MAIL_PROVIDER` | `postmark` | Only Postmark is supported. Any other value is reported as missing config in live mode. |
| `MAIL_FROM` | — | Required live. A confirmed Postmark Sender Signature or verified-domain address. |
| `MAIL_BCC` | — | Optional archive copy address(es), comma-separated. |
| `POSTMARK_SERVER_TOKEN` | — | Secret, required live. Sent as `X-Postmark-Server-Token`. |
| `POSTMARK_MESSAGE_STREAM` | `outbound` | Must be a **Transactional** stream. Any ID containing "broadcast" is refused. |
| `DATABASE_URL` | — | Secret. `postgres://` / `postgresql://` URL. This is the production store. |
| `DB_PATH` | `./data/dev.sqlite` | SQLite file, used **only when `DATABASE_URL` is unset**. `:memory:` works. |
| `PG_POOL_MAX` | `5` | Postgres pool size. Keep it small on free-tier databases. |

## Architecture

```
iPad Safari ──HTTP──▶ src/app.js (node:http router, static UI from public/)
                         │
                         ├─ forms/registry.js  ◀── forms/<id>/{form.json, template.pdf}
                         ├─ forms/handlers.js  per-form handler: validate, buildPdf, message, record
                         │    ├─ generic.js            form.json-driven (values.js + pdf/fill.js)
                         │    └─ cdc-attachment-a/     ported cdc-attestation validate.js + pdf.js
                         ├─ mail/deliver.js    DRY_RUN, Postmark fetch, error mapping, download-only
                         └─ storage/           repository interface
                              ├─ postgres.js   production (pg, DATABASE_URL)
                              └─ sqlite.js     local dev/tests (node:sqlite, DB_PATH)
migrations/{postgres,sqlite}/NNN_*.sql         schema, applied on boot / npm run migrate
```

### Request flow

1. `GET /api/config` returns `{ defaultTo, accessCodeRequired, dryRun, mailReady }`, always
   `no-store`. The pages re-read it on Safari's back/forward-cache `pageshow` and whenever the
   tab becomes visible, so the DRY_RUN button label is never stale.
2. `GET /api/forms` lists forms, each with its UI path. CDC Attachment A has its own page
   (`/forms/cdc-attachment-a/`); other forms use the generic `fill.html`.
   `GET /api/forms/:id` returns the definition that drives the generic UI.
3. `POST /api/unlock` checks `ACCESS_CODE` (see below).
4. `POST /api/forms/:id/render` with `{ values }` returns the filled PDF (preview).
5. `POST /api/forms/:id/submit` with `{ values, to, unlockToken }`:
   - validates (a 400 response lists the problems as `Check: …`) and renders the PDF;
   - writes a `submissions` row with the template hash and PDF SHA-256;
   - delivers the PDF. In dry run it writes it to `OUT_DIR`. A blank To means download only.
     In live mode it emails via Postmark, and refuses if mail config is missing;
   - returns `{ subject, filename, dryRun | emailed | error, pdfBase64, submissionId }`. The PDF
     is always returned for **Download PDF**, even when mail fails (HTTP 502).
6. `GET /healthz` is the Render health check.

Always on:
- per-IP limits of 10 submits and 5 wrong access codes per 10 minutes;
- a 1 MB body cap;
- CSP (`script-src 'self'`) on HTML;
- `no-store` on everything;
- no logging of names, form values or addresses.

#### Access code (optional)

When `ACCESS_CODE` is unset, the forms are open. When it is set:
- A blocking overlay keeps the form inert until `POST /api/unlock` accepts the code, using a
  constant-time compare.
- The server never sends the code back. It returns an HMAC-derived unlock token, which the
  browser keeps in `sessionStorage` (`cdc-att-unlocked`). Rotating the code invalidates all
  tokens.
- If the config can't be read, the overlay stays up (fails closed).

M1 replaces this with per-user logins and PINs.

### Form registry

Each form is a directory `forms/<id>/` containing:

- `template.pdf`: the blank form, unmodified.
- `form.json` contains:
  - metadata, including an optional `templateSha256` pin (a mismatched template refuses to load);
  - an optional `handler` (custom validation and rendering code in `src/forms/handlers.js`) and
    an optional custom `ui` page;
  - email subject/body/filename templates for the generic handler (`{field_name}`, `{today}`);
  - `sections` and `fields`.

Each field has:

| Key | Meaning |
| --- | --- |
| `name` | Stable machine name, which is also the submitted value key. |
| `type` | `input` (entered by the user) or `calculated` (reserved for M3). |
| `widget` | `text`, `multiline`, `date`, `checkbox`, `signature`, `radio`, `select`, or `choice` (circles a printed option). |
| `source` | `acroform` (write into the template field(s) named by `acroName`; an array writes one value to several fields), `overlay` (draw at `rect`), or `data` (captured but not drawn on the template). |
| `options` | For `radio`/`select`/`choice`. AcroForm radio options map `value` to the template's `/Opt` label via `acroValue`. |
| `rect`, `page` | Overlay position in PDF points, origin bottom-left: `[x, y, width, height]`. |
| `grid` | `{ leg, row }` for multi-leg forms; the UI renders these as a table. |

At boot the registry validates every definition and checks every `acroName` against the
template, including the field type and radio options. A broken `form.json` or a wrong
template stops the server instead of producing a bad PDF later.

### Forms in this repo

- **`cdc-attachment-a`**: CDC Attachment A, Traveler Disclosure and Attestation (Ebola/DRC),
  ported from `AB-Jets/cdc-attestation`.
  - **Template**: the official CDC fillable form (CS367886-A, OMB 0920-1474, exp 3/31/2027),
    a U.S. Government work in the public domain. It is byte-identical to the original app's
    `assets/Attachment-A-fillable.pdf.b64` and pinned by SHA-256 (`034df6ca…`).
  - **Field mapping** in `form.json`, checked against the template at boot:
    - `printedName` → `Name` and `Name3`
    - `option` → radio `Selection` (`self` = `Traveler`, `behalf` = `Authorized Representative`)
    - `behalfOf` → `Name2`
    - `signature` → `/Sig` field `Signature`
    - `signDate` → `Date`
    - Data-only fields (`tail`, `date`, `depAirport`, `arrAirport`, `role`, `affirm`) go on
      the filing record page only.
  - **Behavior** (`src/forms/cdc-attachment-a/`, from `validate.js` and `pdf.js`):
    - strict validation;
    - the finger signature is drawn into the `/Sig` box;
    - the PDF is flattened and the AcroForm removed;
    - a Filing Record page is appended;
    - the document is rebuilt clean, giving 3 pages.
  - **Subject and file name**: `CDC Attestation – <tail> – <date> – <dep>` and
    `CDC-Attestation_<tail>_<date>_<dep>_<Traveler>.pdf` when tail, flight date and departure
    are all present. Otherwise `CDC Attestation – <traveler> – <sign date>` and
    `CDC-Attestation_<Traveler>_<sign date>.pdf`, where the traveler is the "on behalf of"
    person when that option is chosen.
  - **Page** (`public/forms/cdc-attachment-a/`, with shared pure logic in `public/logic.js`):
    - **Next person** clears the per-person fields: name, option, attestee, **role**,
      acknowledgement, signature, date and To. It keeps the flight fields.
    - The flight-details **Clear** clears only tail, date and airports. Role sits in the
      flight section but is per person.
  - **Privacy**: as in cdc-attestation, nothing identifying is stored. The `submissions` row
    has an empty `data` object and the tail only, and the audit entry records a recipient
    count, not addresses. The emailed PDF is the record. Operators keep it at least 42 days
    (for example in a `fltdocs@` mailbox and/or via `MAIL_BCC`).
  - **Not ported**: cdc-attestation's SMTP and Resend mail providers. Postmark is the only
    provider here.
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
scope configuration are written in the same transaction as the change. Submissions log one of
`submission.emailed`, `submission.dry_run`, `submission.download_only` or
`submission.email_failed`, with a recipient count but no addresses.

## Deploying on Render

`render.yaml` is a Blueprint for one free web service. Deploys are manual:
`autoDeployTrigger: off` is the current name for the deprecated `autoDeploy: false`.

Secrets and site-specific values are declared `sync: false`, so they are entered in the
Render Dashboard and never committed: `DATABASE_URL`, `ACCESS_CODE`, `DEFAULT_TO_EMAIL`,
`MAIL_FROM`, `MAIL_BCC` and `POSTMARK_SERVER_TOKEN`.

`DRY_RUN` starts as `"1"`. To go live:
1. While in dry run, check on an iPad that the PDF downloads.
2. Set `DRY_RUN=0`.
3. Check that `/api/config` shows `"mailReady": true`.
4. Send one test to `test@blackhole.postmarkapp.com` or an internal address.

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

- **M0 (this PR)**: multi-form registry with per-form handlers; CDC Attachment A ported from
  cdc-attestation (real CDC template, behavior and tests); Tech Log Form 1 template + overlay
  field map + basic fill/render; repository interface with Postgres + SQLite; transactional
  serials schema; append-only audit log; Render Blueprint.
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
  `Test Pilot`, `Sample Minor`, `N123AB`, `N999ZZ`). Never commit real crew, passenger or
  aircraft records.
- The only binaries in the repo are the two blank templates in `forms/*/template.pdf`.
- No secrets in the repo. Configuration lives in environment variables only.

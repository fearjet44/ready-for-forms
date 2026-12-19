# ready-for-forms

Ready 4 Forms: iPad form filling, e-signature, serialized PDFs for small flight departments
(Part 91 / 91K / 135).

Pilots open a form on an iPad, fill it in, sign with a finger or Apple Pencil, and the app
renders the official PDF and emails it (via Postmark) to the right people. Forms are defined
by files, records go to Postgres, and serial numbers are allocated transactionally so a
number is never issued twice.

**Status: M0, Form 1 test-drive fixes, Batch Signing, M1 (AC 120-78A logins, signing PINs, hash-chained audit log, and immutable PDF retention), M2 (Org Configure & UI void flow), M3 (formula engine, Excel import & visual field builder), M4 (full Tech Log workflow & CSV exports), Forms Vault & per-form serial controls (#38), Delivery Destinations (#35: durable outbox, email, signed webhooks, S3-compatible object storage, and Dropbox monthly filing), Read-only MCP server & one-click agent onboarding (#36 / #39), the thin deterministic `r4f` CLI (#40), and One-time guest / external signer form links (#41) are complete.**
M0 provides the multi-form registry, PDF fill, mail (`postmark` / `smtp`), storage layer (`Postgres` + `SQLite`), and Render Blueprint. Form 1 includes single-select circled options, pax/cargo, the Returning signature, and serial numbers issued at signing. Batch signing (`/batch/`) lets authorized signers sign duty-assignment PDFs on an iPad (with anchor/AcroForm placement detection and clear-space serial stamping) and download the signed set as one ZIP. M1 adds admin-managed user accounts, per-user signing PINs with lockout, explicit signature intent, hardened PDF flattening, a canonical SHA-256 hash-chained audit log (`/api/audit/verify`, `npm run verify-audit`), and immutable retained PDFs searchable in `/records/`. M2 + #38 provide the **Forms Vault (`/vault/`)** (decoupling shipped/DB-persisted custom forms from active org distribution), **per-form serial controls (`/vault/form.html`)** (single sequential counter vs. multiple domain-agnostic serial lines via field or explicit picker, independent per-form counters, archiving, and per-form ledger/voiding), and **Org Configure (`/configure/`)** for MEL calendar basis, configurable stage signers, crew roster, and cross-org / Batch `DA` serial ledger voiding. See [docs/BATCH-SIGNING.md](docs/BATCH-SIGNING.md) and [GitHub Milestones](https://github.com/fearjet44/ready-for-forms/milestones).

## Quick start

```bash
npm install
export MFA_KEY="$(openssl rand -base64 32)"   # required locally for TOTP MFA enrollment & /admin
npm run dev          # http://localhost:3000, DRY_RUN on, SQLite at ./data/dev.sqlite
npm test             # unit + HTTP tests (SQLite); Postgres tests skip without TEST_DATABASE_URL
TEST_DATABASE_URL=postgres://user:pass@localhost:5432/r4f_test npm test   # also run the Postgres contract
```

For MODC App Store deployments, see [docs/MODC.md (Section 2b)](docs/MODC.md#2b-post-install--post-update-configure-mfa_key-and-admin-totp-required-once) for the one-time post-install/post-update `MFA_KEY` setup and `/account.html#mfa` TOTP enrollment steps.

Requires Node 22.13 or newer (uses the built-in `node:sqlite` for local dev and tests).

Other scripts:

| Script | Purpose |
| --- | --- |
| `npm start` | Production start (`src/server.js`). Runs pending migrations on boot and optional first-boot admin bootstrap. |
| `npm run migrate` | Apply pending SQL migrations to `DATABASE_URL` (or `DB_PATH`). |
| `npm run create-admin` | Create an initial user/admin via CLI without starting the web server (`--email`, `--password`, `--name`, `--pin`, `--role`). |
| `npm run operator` | Audited emergency operator recovery CLI (`reset-mfa`, `demote`, `promote` with documented reason `>= 10` chars). |
| `npm run verify-audit` | Read-only verification of the SHA-256 hash chain across all `audit_log` entries (exits `0` if valid, `1` on tamper/gap). |
| `npm run r4f -- <args>` / `r4f <args>` | Thin deterministic CLI (`bin/r4f.mjs`) over the HTTP JSON API (`health`, `forms`, `records`, `batch`, `audit verify`, `agent-prompt`, `auth`). |
| `npm run extract-fields -- <pdf>` | List a PDF's AcroForm field names, types and rects. |
| `npm run import-formulas -- <workbook.xlsx> [options]` | Inspect an Excel workbook or import its cell formulas into a `form.json` (`--form`, `--map`, `--auto`, `--write`, `--record-cells`). |
| `npm run build:form1-fields` | Regenerate `forms/tech-log-form1/form.json` from the measured grid. |
| `npm run sample` | Dry-run CDC Attachment A samples (self and on-behalf) with fake data into `OUT_DIR`. Sends nothing. |
| `npm run sample:form1` | Dry-run Tech Log Form 1 samples with fake data into `OUT_DIR`: a DRAFT preview and a signed copy with an issued serial. Uses an in-memory database, so no real counter moves. |
| `npm run sample:mx` | Dry-run Form MX-101 samples with fake data (`A. Testpilot`, `R. Wrench`, `C. Logbook`, `N123AB`) into `OUT_DIR`: a `DRAFT` preview and a fully signed 5-stage record with an issued serial (`3AB 000123`). Uses an in-memory database. |
| `npm run serial-scope -- <TAIL|global> [--start N] [--prefix P] [--padding N]` | CLI companion to show or set a serial scope's settings (START, prefix, padding) in `DATABASE_URL`/`DB_PATH`; also configurable in the browser on `/configure/`. |
| `npm run sample:letters` | Write four fake duty-assignment PDFs (A. Testpilot and similar) into `OUT_DIR/letters`, for trying batch signing. |

## Configuration

All configuration comes from environment variables. Nothing secret is committed; see
`.env.example`.

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | Listen port and bind address. |
| `DRY_RUN` | **on** | On unless explicitly `0`/`false`/`no`/`off` (any case). This one value drives both sending and the UI button label: "Create PDF (dry run)" or "Create PDF & send". In dry run, PDFs are written to `OUT_DIR` and returned for download, and nothing is emailed. |
| `OUT_DIR` | `out` | Where dry-run PDFs go. This is on the ephemeral disk on Render. |
| `SESSION_HOURS` | `12` | Browser login session lifetime (rolling/DB-backed `r4f_session` cookie). |
| `COOKIE_SECURE` | auto | Set `true` behind TLS reverse proxies, `false` for plain HTTP LAN/tailnet dev, or leave blank to auto-detect from HTTPS / `X-Forwarded-Proto`. |
| `PIN_MAX_ATTEMPTS` | `5` | Consecutive failed signing PIN entries before lockout. |
| `PIN_LOCKOUT_MINUTES` | `15` | Duration of a signing PIN lockout (admins can unlock earlier on `/admin/`). |
| `BATCH_PIN_MINUTES` | `60` | How long a verified batch signing PIN session remains unlocked before re-prompting. |
| `MFA_KEY` | — | **Required for TOTP MFA & `/admin`:** 32-byte canonical base64 key (`openssl rand -base64 32`) used with AES-256-GCM + user-ID AAD to encrypt TOTP secrets at rest. Missing/invalid values fail closed (`503`). |
| `R4F_PLAN` | — | Workspace plan: `solo`, `team`, or `demo`. `solo` makes two-factor authentication optional for administrators (the email code at first claim still verifies their email; 2FA can be turned on or off later from Account). Unset or any other value keeps 2FA required for administrators. |
| `MFA_ISSUER` / `MFA_PENDING_MINUTES` | `Ready 4 Forms` / `10` | Issuer label in `otpauth://` URIs and expiry window (minutes) for pending MFA challenges/setups. |
| `ADMIN_CLAIM_TOKEN` | — | Optional bootstrap guard for zero-user `/login.html` admin claim (`auto` prints a one-time startup token; or supply a shared secret). |
| `SELF_REGISTRATION_ENABLED` | `false` | Optional self-service account registration on `/login.html` (can also be toggled at runtime by an admin on `/admin/`). |
| `SELF_REGISTRATION_DEFAULT_ROLE` | `viewer` | Default role assigned on self-registration (`viewer`, `pilot`, or `mechanic`; `admin` is strictly disallowed and falls back to `viewer`). |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` / `ADMIN_PIN` | — | Optional headless first-boot admin bootstrap. Ignored once any user exists in the database. Remove `ADMIN_PASSWORD` / `ADMIN_PIN` from `.env` after bootstrap. |
| `DEFAULT_TO_EMAIL` | — | Optional. Pre-fills **Email to** (e.g. `fltdocs@yourdomain`). Users can edit or clear it, and a blank Email to means download only. |
| `DEFAULT_TIMEZONE` | `UTC` | Optional IANA time zone (e.g. `America/Chicago`) used as the fallback for API/agent-created batches when `timezone` is omitted. Overridable per workspace in Org Configure (`org.timezone`). Browser-created batches always use the browser's local time zone. |
| `MAIL_PROVIDER` | `postmark` | `postmark` or `smtp`. Any other value is reported as missing config in live mode. |
| `MAIL_FROM` | — | Required live. Confirmed Postmark Sender Signature or SMTP sender address. |
| `MAIL_BCC` | — | Optional archive copy address(es), comma-separated. |
| `POSTMARK_SERVER_TOKEN` | — | Secret, required live when `MAIL_PROVIDER=postmark`. Sent as `X-Postmark-Server-Token`. |
| `POSTMARK_MESSAGE_STREAM` | `outbound` | Must be a **Transactional** stream. Any ID containing "broadcast" is refused. |
| `SMTP_HOST` | — | Required live when `MAIL_PROVIDER=smtp`. Hostname or IP of the SMTP server/relay. |
| `SMTP_PORT` | `587` | SMTP port (`465` auto-enables implicit TLS; `587`/`25` use STARTTLS or plain). |
| `SMTP_SECURE` | auto | Optional boolean (`true` on port `465`, `false` otherwise). |
| `SMTP_USER` / `SMTP_PASS` | — | Optional SMTP credentials (omit both for unauthenticated internal relays). |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | `true` | Set to `false` only for internal SMTP servers using self-signed certificates. |
| `DATABASE_URL` | — | Secret. `postgres://` / `postgresql://` URL. This is the production store (required for user auth, serials, batch signing, and audit). |
| `DB_PATH` | `./data/dev.sqlite` | SQLite file, used **only when `DATABASE_URL` is unset**. `:memory:` works. |
| `PG_POOL_MAX` | `5` | Postgres pool size. Keep it small on free-tier databases. |
| `BATCH_MAX_FILES` / `BATCH_MAX_FILE_MB` / `BATCH_MAX_TOTAL_MB` | `50` / `5` / `50` | Per-batch upload limits. |
| `BOT_API_ENABLED` | — | `1` starts the bot listener so admin-issued scoped API tokens (`bot:read`, `batch:read`, `batch:prepare`, `batch:download`) work on it. See [docs/MODC.md](docs/MODC.md#5b-bot-api-on-port-3412). |
| `BOT_READ_TOKEN_SHA256` | — | Legacy static, **read-only** bot token: the SHA-256 hex digest (never the token). A valid digest also starts the listener. It can never upload or download. |
| `BOT_PORT` | `3001` | Port of the bot listener (`/api/bot/...`). Must differ from `PORT`. |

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

1. `GET /api/config` returns `{ defaultTo, dryRun, mailReady, authRequired, setupRequired, selfRegistrationEnabled, selfRegistrationPinApplicable }`, always
   `no-store`. The pages re-read it on Safari's back/forward-cache `pageshow` and whenever the
   tab becomes visible, so the DRY_RUN button label is never stale.
2. `POST /api/auth/login` creates a DB-backed `r4f_session` cookie (`HttpOnly`, `SameSite=Lax`,
   `Secure` behind HTTPS), with CSRF protection (`X-R4F-CSRF: 1`) required on browser state changes.
   When self-registration is enabled (`SELF_REGISTRATION_ENABLED=true` or via `/admin/`),
   `POST /api/auth/register` lets new users create an active account on `/login.html` with the
   configured non-admin default role (`viewer`, `pilot`, or `mechanic`), records `user.self_register`
   in the audit chain, and issues an authenticated session cookie.
3. `GET /api/forms` lists forms, each with its UI path. CDC Attachment A has its own page
   (`/forms/cdc-attachment-a/`); other forms use the generic `fill.html`.
   `GET /api/forms/:id` returns the definition that drives the generic UI.
4. `POST /api/forms/:id/render` with `{ values }` returns the filled PDF (preview). Serialized
   forms carry a red **DRAFT** stamp. No serial number is allocated.
5. `POST /api/forms/:id/submit` with `{ values, to, pin, intentConfirmed }` is the **sign action**:
   - validates inputs, signature presence, explicit `intentConfirmed`, and per-user signing `pin`
     when `signing.requirePin` is set;
   - renders the flattened PDF and writes a `submissions` row with the template hash and signer
     attribution (`signer_name`, `signed_at`, `signature_intent`, `signature_sha256`);
   - for serialized forms, issues the next serial through the transactional allocator, linked to
     the submission, stamps it on the PDF, and records the final PDF SHA-256 (plus immutable
     `signed_pdf` bytes when `retainPdf !== false`);
   - delivers the PDF. In dry run it writes it to `OUT_DIR`. A blank To means download only.
     In live mode it emails via Postmark or SMTP, and refuses if mail config is missing;
   - returns `{ subject, filename, dryRun | emailed | error, pdfBase64, pdfSha256, serial, submissionId, signerName, signedAt, signatureSha256 }`.
     The PDF is always returned for **Download PDF**, even when mail fails (HTTP 502).
6. `GET /api/records`, `GET /api/records/:id`, and `GET /api/records/:id/pdf` expose searchable
   retained submission metadata, audit trails, and integrity-checked PDF downloads (via user session
   or `records:read` Bearer token) powering `/records/`.
7. `GET /api/audit/verify` runs an admin-only SHA-256 hash-chain verification over `audit_log`
   (surfaced on `/admin/` and via `npm run verify-audit`).
8. `GET /healthz` is the health check (`{ ok, dryRun, db }`).

Always on:
- per-IP limits of 10 submits and 5 failed sign-ins per 10 minutes;
- scrypt password & signing PIN hashing with per-user PIN lockout (`PIN_MAX_ATTEMPTS` / `PIN_LOCKOUT_MINUTES`);
- a 1 MB JSON body cap;
- CSP (`script-src 'self'`) on HTML;
- `no-store` on everything;
- no logging of names, form values or addresses.

#### Authentication, roles & signing PINs

All app routes require an authenticated user (human session cookie, or scoped Bearer API tokens for automation):
- Roles: `admin` (user/token CRUD + `/api/audit/verify`), `pilot` & `mechanic` (fill, sign forms, prepare/sign batches), `viewer` (read-only forms & `/records/`).
- Signing forms (`signing.requirePin`) and batch signing require the signer's personal 4–8 digit PIN (`POST /api/auth/verify-batch-pin` for batches) and explicit intent confirmation.
- Admins can unlock locked PINs, reset passwords/PINs, toggle self-service registration & default non-admin role (`/api/admin/settings`), deactivate accounts (immediately revoking active sessions), and issue/revoke scoped API tokens on `/admin/`.

### Form registry

Each form is a directory `forms/<id>/` containing:

- `template.pdf`: the blank form, unmodified.
- `form.json` contains:
  - metadata, including an optional `templateSha256` pin (a mismatched template refuses to load);
  - an optional `handler` (custom validation and rendering code in `src/forms/handlers.js`) and
    an optional custom `ui` page;
  - email subject/body/filename templates for the generic handler (`{field_name}`, `{today}`,
    and `{serial}`, which is `DRAFT` for previews);
  - optional `signing` (`{ "field": "<signature field>" }`: single-stage submitting requires that signature)
    **or** mutually exclusive multi-stage `stages` (see [Multi-stage forms, `skipIf`, `rules`, and `hooks`](#multi-stage-forms-skipif-rules-and-hooks)),
    and `serial` (see [Serial stamp on forms](#serial-stamp-on-forms));
  - optional declarative `rules` and per-form pure `hooks` (`src/forms/hooks/<id>.js`);
  - `sections` and `fields`.

Each field has:

| Key | Meaning |
| --- | --- |
| `name` | Stable machine name, which is also the submitted value key. |
| `type` | `input` (entered by the user) or `calculated` (read-only; populated by `hooks.computeStage`, rejected if submitted by the client). |
| `widget` | `text`, `multiline`, `date`, `checkbox`, `signature`, `radio`, `select`, `integer` (whole number, optional `min`/`max`, numeric keypad), or `choice` (circles a printed option; single-select unless `"multiple": true`). |
| `source` | `acroform` (write into the template field(s) named by `acroName`; an array writes one value to several fields), `overlay` (draw at `rect`), or `data` (captured but not drawn on the template). |
| `options` | For `radio`/`select`/`choice`. AcroForm radio options map `value` to the template's `/Opt` label via `acroValue`. |
| `rect`, `page` | Overlay position in PDF points, origin bottom-left: `[x, y, width, height]`. |
| `grid` | `{ leg, row }` for multi-leg forms; the UI renders these as a table. |
| `circle` | Checkbox overlays: `{ cx, cy, rx, ry }` ellipse drawn around a printed glyph instead of an X. |
| `whenChecked` | Checkboxes: `{ "<field>": "<value>" }` forced (and locked in the UI) while checked. A conflicting submitted value is rejected. |

At boot the registry validates every definition and checks every `acroName` against the
template, including the field type and radio options. A broken `form.json` or a wrong
template stops the server instead of producing a bad PDF later.

- **Excel formula import (`npm run import-formulas`):** Zero-dependency `.xlsx` reader (`src/forms/xlsx-reader.js`) and formula translator (`src/forms/xlsx-import.js`) map Excel cells onto `form.json` fields (via `--map`, `field.cell`, workbook `definedNames`, or `--auto` grid/label heuristics), unwrap blank guards (`IF`/`IFERROR`), translate midnight-rollover time differences (`MOD`/`IF` -> `TIME_DIFF`, `* 24` -> `decimal`, `ROUND(..., 1)` -> `TENTHS`) and `SUM`/`AVERAGE`/`MIN`/`MAX`/`ROUND`, validate the result with `validateFormDefinition`, and write updates only when `--write` is passed.
- **Visual PDF field builder (`/builder/`):** MFA-gated admin workspace (`public/builder/`, `src/forms/builder-service.js`, `src/forms/builder-routes.js`) that lets admins upload blank non-fillable PDFs (or inspect existing forms), drag-to-place and resize overlay field rectangles (`text`, `multiline`, `date`, `integer`, `checkbox`, `signature`, `choice`, `select`), circled-option ellipses, and `SERIAL NO. DRAFT` stamp boxes, replicate repeated grid arrays (`Duplicate Array`), preview filled PDFs live (`POST /api/admin/forms/:id/preview`), and write pinned `forms/<id>/form.json` with immediate atomic `registry.reload()` (replacing hand-measured coordinate scripts like `scripts/build-form1-fields.mjs`).

#### Multi-stage forms, `skipIf`, `rules`, and `hooks`

Forms whose lifecycle spans multiple signers declare `"stages"` (mutually exclusive with `"signing"`, using the generic handler) so every field belongs to exactly one stage (via `"sections"` and/or `"fields"`), with one signature widget per stage:

- **Stage keys:** `id`, `title`, `sections` / `fields`, `signature`, `intent`, `requirePin`, `roles` (subset of `admin`, `pilot`, `mechanic`), `rolesConfigurable` (`true` allows an MFA-verified admin on `/configure/` to override `roles` per organization via `stageRoleOverrides`, audited as `settings.stage_roles`), `allowSameSigner` (`false` requires a different user than earlier stages, enforced even on top of role overrides), `deliver` (`true` emails/exports an intermediate snapshot at that stage; the final stage always delivers), and `skipIf`.
- **Conditional stages (`skipIf: { "field": "<name>", "equals": <scalar> }`):**
  - Forbidden on stage `0` (so serial allocation always happens on stage `0`) and on the last stage (so final sign-off and delivery always execute). `skipIf.field` must belong to that stage or an earlier one.
  - **Elective skip** (`skipIf.field` belongs to the stage itself, e.g. MX-101 `defer` with `notDeferred: true`): `POST /api/forms/:id/instances/:instanceId/stages/:stageId/skip` enforces active-stage order, effective `roles`, `allowSameSigner`, and `requirePin`, verifies the trigger matches `equals` and every other field of the stage is empty, and logs `form.stage_skip`. On `/fill.html`, setting the trigger switches the action button from **Sign Stage** to **Skip Stage**.
  - **Auto-skip** (`skipIf.field` belongs to an earlier locked stage, e.g. MX-101 `pic-accept`): after any sign or skip, the engine transactionally cascades past consecutive auto-skip stages whose `skipIf` matches locked values (`signer_user_id = NULL`, `signer_name = "system (skipIf: <field>=<equals>)"`, audited as `form.stage_autoskip`).
  - **Continuous hash chain:** skipped stages still append an immutable row to `submission_signatures` (`kind = 'skipped'`, `skip_condition`, nullable `signature_png` / `signature_sha256`, re-rendered `pdf_sha256` / `signed_pdf`) so `prev_hash → stage_hash` and `GET /api/audit/verify` (`stageChains`) stay continuous without altering legacy `kind = 'signed'` digests.
- **Declarative `rules` (`src/forms/rules.js`, mirrored in `public/logic.js`):**
  - Types: `exactlyOne`, `atMostOne`, `requiredWhen`, `forbiddenWhen`, with optional `message` and `when: { field, equals | notEquals | in }` (unchecked checkboxes evaluate as `false`, empty values as `""`).
  - Validated at boot: fields must exist, all `fields` of a rule in a staged form must belong to one stage, and `when.field` must belong to that stage or an earlier one.
  - Evaluated on stage sign (against locked values + active stage values) and single-stage submit — never on draft save, preview, or skipped stages.
- **Per-form `hooks` (`"hooks": "<id>"` → `src/forms/hooks/<id>.js`):**
  - Pure functions `{ computeStage, validateStage }` receiving `{ def, stage, values, locked, now, settings }` (`settings` injects `melCalendarBasis` — `"utc"` default `2359Z` or `"local"` `2359 L` + IANA `melTimeZone`, configured on `/configure/` and audited as `settings.mel_calendar_basis`).
  - `computeStage` runs before validation on draft save, preview, and sign, and may only return `"type": "calculated"` fields owned by the active stage (user-submitted calculated fields are rejected with `400`; invalid hook writes fail closed with `500`). `validateStage` runs after `rules` on sign and skip.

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
  - **Not ported**: cdc-attestation's Resend mail provider. `ready-for-forms` supports Postmark and SMTP.
- **`tech-log-form1`**: Tech Log Form 1 (Challenger). It is one landscape 792×612 page with an
  aircraft/VOR/APU header, 8 leg columns, remarks, and accept/return sign-off blocks. The supplied
  PDF is an Excel export. It has an `/AcroForm` dictionary, but its `/Fields` array is
  **empty** and the page has no widget annotations, so there are **0 AcroForm field names**
  to extract. Instead, `form.json` defines **279 overlay fields**: 23 header and sign-off
  fields, plus 8 legs × 32 rows. Their rects were measured from the template's ruled lines.
  29 total fields use `type: "calculated"` with declarative `formula` expressions
  (`TIME_DIFF` with Form 1's minutes-to-tenths `TENTHS` table for Duty Total & Total Block,
  `Hobbs IN - OUT` decimal hours for Total Flight, `SUM` across legs, and
  `This Page + To Date = Total` for Airframe Hours, Landings, and APU). Takeoffs and landings are split into day and night counts,
  and CG limits into FWD and AFT.
  - **Circled options.** Regulation (91 / 135) and Pilot Flying (P / S) are single-select,
    like radio buttons. On the iPad they are toggle buttons, and tapping the selected one
    again clears it. Approach Type (P / N / V) stays multi-select. The PDF draws an ellipse
    around the chosen option at its printed position. Ellipse centers come from the
    template's glyph boxes: x is the middle of the option text, y is half the cap height above
    the baseline. The Approach options are printed 0.9pt further left in legs 7 and 8.
  - **# Pax/Cargo (`#P __ / C`).** `legN_pax_count` is the pax count: a whole number from 0
    to 999, entered with the numeric keypad and written in the blank after `#P`.
    `legN_cargo_only` is a checkbox that circles the printed `C`. When it is set, pax is
    forced to 0 and the input is disabled. A non-zero pax count sent with Cargo only is
    rejected rather than silently overwritten.
  - **Signature.** The sign action is the **Returning** signature (`return_signature`, drawn
    with a finger or Apple Pencil). The printed Accepting block is left blank and is not
    wired: aircraft acceptance becomes a separate Release form (see [#29](https://github.com/fearjet44/ready-for-forms/issues/29)).
  - **Serial stamp.** Per-tail serials, stamped at the top right above the grid (see
    [Serial numbers](#serial-numbers)). Previews show `DRAFT`. Supports `"drafts": true`
    and acts as the parent record for linked `aircraft-release` submissions.
  - **Full workflow (M4).** Declarative `carryForward` carries `To Date` counters (`airframe_hours_total → airframe_hours_to_date`, `aircraft_landings_total → aircraft_landings_to_date`, `apu_total → apu_to_date`) forward automatically per tail from the latest signed page (including auto-created draft parents and void fallback); shared client + server `tech-log-form1` hooks (`public/tech-log-validation.js`, `src/forms/hooks/tech-log-form1.js`) enforce cross-field consistency (Hobbs monotonicity, flight ≤ block, takeoff/landing balance, PIC/SIC, weight & CG limits, 14 CFR 91.171 VOR tolerances) on sign/submit while keeping WIP drafts forgiving; crew & tail `pickList` suggestions (`/api/pick-lists`, configured under Org Configure's Crew Roster); per-tail logbook history at `/logbook/` (`GET /api/tech-log/tails`, `GET /api/tech-log/tails/:tail/history`); and filterable RFC 4180 CSV exports (`GET /api/tech-log/export/pages.csv` and `GET /api/tech-log/export/legs.csv` with `tail`, `from`/`to`, `includeVoid`, `includeDrafts`, `status`, and `order` filters, formula-injection neutralization, linked release + void metadata, serial, signer, rendered PDF SHA-256, `tech_log.csv.export` audit logging, and `/logbook/` fleet/tail CSV download buttons).
  - Version 2 of the definition: `pax_cargo_count`/`pax_cargo_type` became
    `pax_count`/`cargo_only`, and `accept_signature`/`accept_date` were removed.
- **`aircraft-release`**: Aircraft Release & Acceptance (1-page portrait AcroForm template
  generated by `scripts/build-release-template.mjs`, pinned by SHA-256 `cd9df63e…`, `retainPdf: true`).
  - **Linked 1:1 to `tech-log-form1` (`link` + `serial.inheritFromParent`):** Shares a single
    lockstep serial with its parent Tech Log Form 1 page (`cardinality: "one"`, `serialMode: "inherit"`,
    `autoCreateParent: true`, `copyFromParent` prefill). Whichever form is signed first allocates
    the serial via `ensureSubmissionSerial`, and the other inherits and stamps it without calling
    the allocator. Voiding the shared serial voids both records with one reason and one audit entry.
  - Run `npm run sample:release` to generate dry-run `DRAFT` and lockstep `3AB 000123` sample PDFs.
- **`mx-discrepancy-mel`**: Form MX-101, Aircraft Discrepancy, MEL Deferral & Corrective Action
  Record. Two portrait 612×792 pages (page 1 fillable record with 68 mapped AcroForm fields +
  top-right `serial.stamp`, page 2 regulatory completion notes citing FAA Order 8900.1 Vol 4 Ch 4,
  AC 91-67A, AC 43-9D, AC 120-16G, and 14 CFR 43.9/43.13/91.213/91.405/91.417/135.65/135.179),
  pinned by SHA-256 (`0c358934…`) with `retainPdf: true`.
  - **5 ordered stages:** `report` (pilot/mechanic/admin; allocates per-tail or global serial) →
    `defer` (mechanic/admin; elective `skipIf` on `notDeferred`) → `pic-accept` (pilot/admin;
    auto-`skipIf` on `notDeferred`) → `rts` (mechanic/admin; 14 CFR 43.9(a) return to service,
    intermediate `deliver: true`) → `review` (default mechanic/admin, `rolesConfigurable: true`,
    `allowSameSigner: false`).
  - **Rules & MEL hooks (`src/forms/hooks/mx-discrepancy-mel.js`):** enforces single phase,
    repair category (A/B/C/D), and RIE selection; forbids RIE on Categories A and D; calculates
    `calendarDay1` (`deferralDate + 1`, day of discovery always excluded) and `deferralExpires`
    (`2359Z` UTC or `2359 L` local per `/configure/` `melCalendarBasis`); requires `melCleared` +
    `dilUpdated` on `rts` when deferred; shows an overdue banner on open expired deferrals; and
    refuses `rts` after `deferralExpires` unless `rieUsed` is set.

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

##### Serial stamp on forms

Any form can opt in with a `serial` block in its `form.json`. The stamp is drawn onto the
rendered PDF after the form's handler has built it (`src/pdf/stamp.js`), so custom handlers
get it too.

```json
"signing": { "field": "return_signature" },
"serial": {
  "scopeField": "tail",
  "prefix": "{tail:3} ", "padding": 6, "startNumber": 1,
  "stamp": { "page": 0, "rect": [601.4, 562, 160, 24] }
}
```

- **Forms Vault & DB Persistence (`/vault/`):** Shipped defaults in `forms/` and custom/edited forms created in `/builder/` (`definition` + `template_pdf` persisted in Postgres/SQLite so custom forms survive container upgrades and ephemeral deploys) live in the Forms Vault catalog. MFA-verified admins browse the Vault on `/vault/` and activate/deactivate forms for distribution on `/` (enforcing linked-form parent/child dependencies and blocking new submissions on inactive forms with `403 form_inactive` while keeping `/records/` and open in-progress instances intact).
- **Per-Form Serial Controls (`/vault/form.html?form=<id>`):** Each serialized form independently configures its serial numbering policy (unless `inheritFromParent: true`):
  - **Single sequential counter:** one dedicated counter per form (`<formId>:default`) with configurable prefix, padding (`0–12`), and `START`.
  - **Multiple prefixed serial lines:** independent lines per form (`<formId>:<lineKey>`) for any domain (aircraft tails, physicians, clinics, departments), chosen either from a bound form field (`lineSource: "field"`, with `{value}` / `{value:N}` / `{tail}` / `{tail:N}` prefix templates and optional auto-create) or via an explicit **Serial Line** selector on `/fill.html` (`lineSource: "picker"`). Lines can be edited, archived/reactivated, and voided directly inside the form's control view.
  - **Disabled:** disables serial allocation and stamping on that form without losing historical records.
- **Draft vs signed.** Previews and unsigned pages show `SERIAL NO. DRAFT` in red (when serials are enabled). A number is
  allocated only when the page is signed (submitted), after validation and rendering have
  succeeded, so drafts, previews and rejected submissions never consume a number. The fill page
  shows the same stamp: `DRAFT` until signing, then the issued serial. After that the sign
  button is disabled so a second tap can't issue another number.
- **Format & monotonic START.** `prefix` + zero-padded number. The prefix, padding and START only seed a
  line on its first issue (`ensureSerialScope`, insert-if-missing). After that the stored
  scope wins, so configure a form's line or counter ahead of time on `/vault/form.html` (or via
  `npm run serial-scope -- <LINE_KEY> --form <id> --start 123`). Lowering `START` never moves an existing
  counter backwards.
- **Voiding serials.** MFA-verified admins can inspect per-form serial ledgers on `/vault/form.html` (and the cross-org / Batch `DA` ledger on `/configure/`) and void an issued serial from `/vault/form.html`, `/configure/`, or `/records/` (`POST /api/admin/serials/void` with a required reason up to 500 characters). The number stays permanently consumed (`status = 'void'`, never reused), any linked submission is atomically marked `void` while keeping its audit trail and immutable PDF, and `serial.void` (plus `submission.void` or `batch.document.serial_void`) is recorded in `audit_log`.
- **Failure handling.** If stamping fails after a number was issued, the number is voided with
  a reason (never reused) and the submission is marked `void`.
- **Dry run.** `DRY_RUN` only controls email. Signing in dry run still issues a real number, so
  test with a fake tail (for example `N123AB`) or a throwaway database.

#### Audit log

`audit_log` is append-only and hash-chained: triggers reject `UPDATE` and `DELETE`, and every
row links to the previous `entry_hash` with a deterministic canonical SHA-256 digest (`prev_hash` /
`entry_hash`, serialized under SQLite `BEGIN IMMEDIATE` or Postgres `pg_advisory_xact_lock`).
Serial issue, void and scope creation/configuration are written in the same transaction as the
change. Submissions log one of `submission.emailed`, `submission.dry_run`, `submission.download_only`
or `submission.email_failed`, with a recipient count, the PDF hash, signer attribution, and the
serial, without email addresses. Retained PDF downloads log `record.pdf.download`.
Verify chain integrity at any time via `GET /api/audit/verify`, the Admin UI, or `npm run verify-audit`.

### Batch signing

`/batch/` signs a stack of PDFs that were filled out somewhere else, such as duty-assignment
letters exported from Word. The flow, the iPad steps, and the Render and Neon checklist are in
[docs/BATCH-SIGNING.md](docs/BATCH-SIGNING.md). In short:

- Upload is PDF only. A `.docx` is refused with a message to export it to PDF first. Each
  original is kept in Postgres, with its SHA-256 and filename, so a restart loses nothing.
- The signer draws once per batch (or reuses the signature saved on his signer profile). He
  places the box on the first letter; that place is used for every letter, and any one letter
  can be adjusted before it is signed. The signed date is stamped beside the signature.
- **Sign** issues the next `DA-0001` serial from the `DA` scope, which is separate from the
  Tech Log's per-tail scopes and reserved so a tail cannot be named `DA`. The number is issued
  only at that tap, stamped at the top right of page 1, and put in the filename
  (`DA-0001_<original name>.pdf`). A double tap returns the first result. If stamping fails,
  the number is voided with a reason and never reused.
- **Download ZIP** returns every signed PDF plus `manifest.csv` (serial, both filenames, both
  SHA-256s, signer, signed-at UTC). Skipped and unsigned letters are rows in the manifest and
  not files in the ZIP.
- **Complete & Deliver Batch** locks the batch against further uploads/edits and dispatches `batch.completed` (signed ZIP + `manifest.csv`) to configured org/batch delivery destinations, with a **Re-deliver** action available anytime afterwards.
- Uploads, placements, signs, voids, completions, and downloads are appended to `audit_log`.

### Delivery Destinations & Durable Outbox (`/delivery/`)

MFA-verified administrators can configure automatic downstream delivery rules on `/delivery/` (org-wide, per-form, or batch-only) and on each form's `/vault/form.html` page:

- **Durable outbox (`delivery_jobs`)**: Signing a single-stage form, finishing a multi-stage form, or completing a batch enqueues idempotent delivery jobs processed asynchronously with exponential backoff (`30s → 2m → 10m → 30m → 2h`) and manual one-click **Retry** for `failed` / `dead` jobs.
- **Email adapter**: Sends signed PDF attachments + metadata summary (or batch ZIP + `manifest.csv`) via Postmark or SMTP; respects `DRY_RUN=1`.
- **Signed Webhook adapter**: Sends `POST` requests with `X-R4F-Event` (`form.signed`, `batch.completed`, or `delivery.test`), `X-R4F-Delivery-Id`, `X-R4F-Timestamp`, and `X-R4F-Signature: t=<unix>,v1=<hmac_sha256>` computed over `${timestamp}.${raw_body}` using an AES-256-GCM encrypted `whsec_...` secret (shown once on creation/rotation). Includes structured field values and a short-lived `GET /api/delivery/download/:token` URL (`DELIVERY_DOWNLOAD_TTL_MINUTES`, default 15 min). Refuses `http://` and private/loopback/metadata IPs unless `WEBHOOK_ALLOW_PRIVATE_URLS=1`.

To verify a webhook signature on the receiving server:

```js
import crypto from 'node:crypto';
// Expects rawBody (Buffer/string), X-R4F-Signature header, and your whsec_... secret
const parts = Object.fromEntries(sigHeader.split(',').map((p) => p.split('=')));
const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
const valid = crypto.timingSafeEqual(Buffer.from(parts.v1, 'hex'), Buffer.from(expected, 'hex'));
```

## Deterministic CLI (`r4f`)

`bin/r4f.mjs` (exposed as `r4f` via `package.json` `"bin"`, or `npm run r4f -- ...`) is a thin, non-interactive CLI over the shared Ready 4 Forms HTTP JSON API. All validation, scoped `r4f_...` Bearer auth, and audit logging remain on the server; the CLI never bypasses PIN-gated human signing.

- **Auth & secret hygiene:** Reads `R4F_URL` (optional `R4F_BOT_URL` for bot-port `batch download`) and `R4F_TOKEN` from environment variables, OS keyring (`secret-tool` on Linux / `security` on macOS when saved with `--keyring` or `R4F_USE_KEYRING=1`), or a `0600` config file (`~/.config/r4f/config.json`, overridable via `R4F_CONFIG` / `--config`). Rejects `--token` / `-t` CLI flags and insecure (`> 0600`) config files, and redacts raw tokens from error output.
- **Deterministic exit codes:** `0` success (and verification `ok: true`), `1` runtime/network/404/409/429/5xx or verification `ok: false`, `2` CLI usage, validation, config-permission, or `401`/`403` auth/scope error.

```bash
# Configure or redeem a one-time #39 agent invite (saves to 0600 config or --keyring; never prints raw token)
r4f auth register --url https://forms.example.com --code r4fi_... --agent-name "Terminal Agent"
r4f auth status

# Core verbs (structured JSON stdout)
r4f health
r4f forms list [--include-inactive]
r4f forms get tech-log-form1
r4f records list --form tech-log-form1 --tail N123AB --include-data --limit 20
r4f records get 42
r4f records pdf 42 --out ./signed-record-42.pdf [--stage 0]
r4f records verify 42
r4f batch status [batchId] [--open] [--queue] [--via main|bot]
r4f batch prepare ./Letter-1.pdf ./Letter-2.pdf [--batch <id>] [--timezone <tz>]  # omitting --timezone falls back to Org Configure default → DEFAULT_TIMEZONE → UTC
r4f batch download 17 --out ./signed-letter-17.pdf      # targets R4F_BOT_URL / --bot-url (batch:download)
r4f audit verify                                        # requires records:read scope; exits 1 if tampered
r4f agent-prompt [--url https://forms.example.com] [--raw]
```

## One-time guest / external signer form links (`/guest/:token` & `/guest-links/`)

For external sign-offs where creating a full workspace account and signing PIN is unnecessary (patient intake, field service work orders, individual contracts, or occasional one-off Part 91 trips), authenticated operators (`admin`, `pilot`, or `mechanic` via human session only — Bearer API tokens are blocked) can generate single-use, time-limited signing links:

- **Opt-in per form (off by default):** Every form starts with `guestSigningEnabled = false` so regulated FAA Part 135 / OpSpec A025 workflows cannot accidentally expose guest signing. An MFA-verified admin explicitly enables or disables guest signing per single-stage form in **Forms Vault → Form Controls** (`/vault/form.html` → `PUT /api/admin/forms/:id/guest-signing`). Multi-stage forms remain authenticated-only.
- **Operator workflow (`/guest-links/`):** Choose an opt-in form, optionally enter recipient name/email, prefill and lock fields, choose a link TTL (5 minutes to 30 days), optionally require a 6-digit one-time email verification code, and optionally email the link immediately (`POST /api/guest-invites`). Pending links can be listed (`GET /api/guest-invites`) and revoked (`DELETE /api/guest-invites/:id`).
- **Strictly isolated guest view (`/guest/:token`):** Hashed single-use tokens (`token_sha256` only in DB), IP and token rate limiting, zero workspace chrome/links, and zero access to `/records/`, `/vault/`, `/admin/`, `/delivery/`, `/builder/`, or any other form/record. Submitting atomically consumes the invite, allocates any configured serial, flattens and retains the SHA-256-hashed PDF, records explicit guest attribution (`"via": "guest-link"`, `guest_invite_id`, `created_by_user_id`, signer name, and optional verified email) in the hash-chained `audit_log`, and dispatches configured Delivery Destinations. Re-opening a completed link returns a clean "Already completed" state with zero record exposure.

## Deploying on Render

`render.yaml` is a Blueprint for one free web service. Deploys are manual:
`autoDeployTrigger: off` is the current name for the deprecated `autoDeploy: false`.

Secrets and site-specific values are declared `sync: false`, so they are entered in the
Render Dashboard and never committed: `DATABASE_URL`, `MFA_KEY`, `ADMIN_CLAIM_TOKEN`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`,
`ADMIN_NAME`, `ADMIN_PIN`, `DEFAULT_TO_EMAIL`, `MAIL_FROM`, `MAIL_BCC` and
`POSTMARK_SERVER_TOKEN`.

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

## Deploying on My Own Data Center (Tailnet)

This repo is also packaged as a self-hosted [My Own Data Center](https://github.com/MyOwnDataCenter/Server)
app (`omarchy-app-store.yml` + `ready-for-forms/`, with a bundled PostgreSQL 16 container and
GHCR image build workflow) so you can deploy it privately on your own Tailscale tailnet. See
[docs/MODC.md](docs/MODC.md).

## Roadmap

Planned work is tracked in [GitHub Milestones](https://github.com/fearjet44/ready-for-forms/milestones) and [GitHub Issues](https://github.com/fearjet44/ready-for-forms/issues). In short:

- **Done:** M0 foundation; Form 1 test-drive fixes (single-select circled options, pax/cargo,
  Returning signature, and the DRAFT/serial stamp); Batch Signing; M1 (logins, signing PINs
  with lockout, explicit intent, PDF flattening, canonical SHA-256 audit hash-chain + verifier,
  and immutable PDF retention with `/records/`); M2 (org-level serial scheme and per-tail
  START on `/configure/`, plus MFA-gated serial void UI on `/configure/` and `/records/`);
  Multi-stage forms (unsigned drafts, per-stage `roles`/`allowSameSigner`/`deliver`, single
  serial allocation at Stage 1, re-render from clean template with locked stage signatures,
  append-only hash-chained `submission_signatures`, and per-stage PDF downloads); and Form MX-101
  (5-stage Aircraft Discrepancy / MEL Deferral / Corrective Action record with `skipIf`
  elective & auto-skip stages, declarative `rules`, pure `hooks`, and `/configure/` MEL calendar
  basis & configurable stage signers); and Linked forms sharing a lockstep serial + separate
  **Aircraft Release & Acceptance** form (`aircraft-release` linked 1:1 to `tech-log-form1`,
  first-signature lockstep serial allocation, `autoCreateParent`, `copyFromParent`, and unified
  cascading voiding); and M3 calculated fields (`public/formulas.js` / `src/forms/formulas.js`
  supporting `hh:mm`, `decimal`, Form 1 `TENTHS`, `TIME_DIFF`, and `SUM` across legs)
  plus Excel workbook formula import (`npm run import-formulas`), the M3 visual drag-to-place PDF field builder (`/builder/`), M4 full Tech Log Form 1 workflow (per-tail `To Date` carry-forward, shared cross-field validation, crew & tail pick lists, `/logbook/` per-tail logbook history, and filterable CSV exports of Tech Log pages & legs via `/api/tech-log/export/{pages,legs}.csv`), **Forms Vault & generalized per-form serial controls** ([#38](https://github.com/fearjet44/ready-for-forms/issues/38)), **Delivery Destinations** ([#35](https://github.com/fearjet44/ready-for-forms/issues/35): durable outbox, email, signed webhooks, S3-compatible object storage [AWS S3 / R2 / B2 / MinIO], and Dropbox monthly folder filing), **Read-only Streamable HTTP MCP server & one-click agent onboarding** ([#36](https://github.com/fearjet44/ready-for-forms/issues/36), [#39](https://github.com/fearjet44/ready-for-forms/issues/39)), the **thin deterministic `r4f` CLI** ([#40](https://github.com/fearjet44/ready-for-forms/issues/40)), and **One-time guest / external signer form links** ([#41](https://github.com/fearjet44/ready-for-forms/issues/41)).
- **Next:** Additional customer-driven cloud storage adapters (Google Drive, Microsoft OneDrive/SharePoint Graph, Box) tracked under [#35](https://github.com/fearjet44/ready-for-forms/issues/35).

## Versioning & Releases

Ready 4 Forms follows Semantic Versioning (`MAJOR.MINOR.PATCH`) with immutable container tags (`ghcr.io/fearjet44/ready-for-forms:<version>`):

- **Pre-GA (`0.x`):** `0.1.x` covers pre-launch development; `0.2.0` marks the early-access production baseline for live deployments, where database migrations remain strictly additive and backwards-compatible.
- **General Availability (`1.0.0`):** Cut once core operational workflows and public contracts (HTTP API, `r4f` CLI, MCP tools, `form.json` schema, and migration continuity) are validated in production.
- **Release cadence & tags:**
  - **`PATCH` (`X.Y.Z+1`):** Bug fixes, security patches, and hotfixes (never introducing breaking changes).
  - **`MINOR` (`X.Y+1.0`):** New backwards-compatible features and additive SQL migrations.
  - **`MAJOR` (`X+1.0.0`):** Breaking API, CLI, MCP, schema, or configuration changes.
  - Published GHCR version tags are strictly immutable rollback targets — always bump `package.json` / `package-lock.json` before pushing a release commit to `main`.

## Data rules

- Test fixtures use fake names and tails only (`Jane Testpassenger`, `A. Testpilot`,
  `R. Wrench`, `C. Logbook`, `Test Pilot`, `Sample Minor`, `N123AB`, `N999ZZ`). Never commit real crew, passenger or
  aircraft records.
- The only binaries in the repo are the blank templates in `forms/*/template.pdf`. A directory
  with a `template.pdf` but no `form.json` is a staged template awaiting implementation; the
  registry skips it.
- No secrets in the repo. Configuration lives in environment variables only.

## License

Licensed under the [Apache License, Version 2.0](LICENSE). The CDC Attachment A template in
`forms/cdc-attachment-a/template.pdf` is a U.S. Government work in the public domain.

# Ready 4 Forms roadmap

What's done, what's next, and the design notes that should shape it. Milestones are ordered by
dependency, not by date.

## Done

- **M0: foundation.** Multi-form registry with per-form handlers; CDC Attachment A ported from
  cdc-attestation; Tech Log Form 1 template and overlay field map; repository interface with
  Postgres and SQLite; transactional serials schema; append-only audit log; Render Blueprint.
- **Form 1 test-drive fixes (part of M2).**
  - Circled options are single-select (Regulation 91/135, PF P/S) with ellipses aligned to the
    printed glyphs.
  - `#P __ / C`: the pax count is a whole number, and Cargo only circles the `C` and forces pax
    to 0.
  - The Returning signature is the sign action. The Accepting block is left unwired.
  - Serial stamp, reusable by any form: `DRAFT` until signing, then a per-tail number like
    `2AB 000123` issued at sign time by the transactional allocator. Drafts never consume a
    number.
- **Batch signing.** A stack of exported duty-assignment PDFs, one signature placed for the
  batch (auto-detected from AcroForm/anchor labels or manually adjusted), and one tap per letter.
  Each letter gets a `DA-0001` serial from its own scope stamped in bottom-right clear space,
  separate from the Tech Log counters. The signed set downloads as one ZIP with a manifest.
  See [docs/BATCH-SIGNING.md](docs/BATCH-SIGNING.md). Filing the PDFs to Dropbox is later.
- **M1: logins, PIN and audit (AC 120-78A).**
  - Admin-managed user accounts, DB-backed sessions (`r4f_session`), CSRF protection, and scoped
    Bearer API tokens (`bot:read`, `batch:read`, `batch:prepare`, `batch:download`, `records:read`,
    `forms:read`), replacing the shared `ACCESS_CODE` and `BATCH_PASSCODE`.
  - A per-user signing PIN (scrypt-hashed with failed-attempt lockout and admin unlock/reset),
    verified with explicit signature intent on Form 1 and Batch Signing.
  - Signed PDFs are flattened, hashed, and stored immutably on `submissions` (`retainPdf`, DB
    immutability triggers) for retrieval by tail, form, serial, status, and date on `/records/`.
  - `audit_log` is append-only and canonical SHA-256 hash-chained across every mutation, with
    verification via `GET /api/audit/verify`, the Admin UI, and `npm run verify-audit`.
  - Covers the AC 120-78A electronic signature and recordkeeping elements: identification,
    intent, association, integrity and retention.

## M2: serials and the form/org configure page

The stamp and per-tail allocation shipped with the Form 1 fixes. What remains:

- **Org-level serial scheme choice**, set on a form/org configure page:
  - **Per tail** (the current default): one counter per aircraft with a tail-derived prefix,
    e.g. `2AB 0000` for N602AB. This suits multi-aircraft operators whose logbooks are kept
    per airframe.
  - **Plain sequential**: one counter for the organization (`global` scope, e.g. `000123`).
    This suits single-aircraft operators that don't want a tail prefix.
  - The engine already supports both (`"scheme": "per-tail" | "global"` in `form.json`). The
    choice moves from the file into org settings.
- **Per-tail start numbers** on the same page, so an operator can continue from the last
  paper page (e.g. START 123 makes the first electronic page `2AB 000123`). Today this is
  `npm run serial-scope -- N602AB --start 123`. Prefix and padding are configurable there too.
  Lowering START never moves a counter backwards; that rule is already enforced by the schema.
- **Void flow** in the UI: void an issued serial with a required reason. The number stays
  consumed and the void is audited. The repository already implements `voidSerial`.

## Multi-step / multi-signature forms

A form instance can have **ordered signature stages** instead of a single sign action.

- **Examples.**
  - Tech Log page: *accept* (aircraft accepted as airworthy) then *return* (flights conducted
    per company policy and FARs).
  - Maintenance: *MEL defer* (item deferred, by whom, under which MEL) then *clear* (item
    corrected and signed off).
- **Each stage locks its own fields.** A stage declares the fields it owns. Signing it
  freezes them, and later stages can't edit them. A correction requires a new, audited entry
  rather than an edit.
- **Each stage has its own audit entry and hash.** It records the signer, timestamp, stage
  name, and a SHA-256 over the stage's field values plus the previous stage's hash, so the
  stages form a chain. The rendered PDF is re-hashed after every stage.
- **Model sketch.** A `form_instances` row (form, version, tail, serial, current stage) with
  one `signatures` row per stage: stage, signer, signed_at, fields_hash, prev_hash and
  pdf_sha256. In `form.json`, `"signing": { "field": … }` becomes
  `"stages": [{ "id": "accept", "signature": …, "fields": [...] }, …]`.
- **Aircraft acceptance becomes a separate Release form** linked to the Tech Log page,
  instead of the Accepting block on Form 1. Acceptance happens at a different time, often by
  a different person, and may need its own content (discrepancies reviewed, fuel, MEL items).
  Until then the Form 1 Accepting block stays printed but unwired, and the Returning signature
  is the page's only sign action.

## Linked forms share a lockstep serial

- A **Release (acceptance) form** for a Tech Log page carries the **same serial as that
  page**, e.g. `2AB 000123` on both. It does not have its own counter.
- **Design.** The serial is allocated **once per page/trip instance**. Child forms (Release,
  and later others such as MEL deferrals raised on that trip) reference the parent instance
  and stamp its serial; they never call the allocator.
- **Allocation point.** The serial is issued at the first signature on the instance,
  whichever linked form is signed first. If the Release is signed before the Tech Log page is
  returned, the Release signature issues the number and the page inherits it. A draft
  instance still shows `DRAFT` everywhere and consumes nothing.
- **Integrity.** `serials` stays `UNIQUE (scope, number)`. A child links to the serial row
  (or the instance) by id instead of inserting a second row. Voiding the parent's serial
  voids it for every linked form, with one reason and one audit entry.

## M3: form setup and formulas

- **Calculated fields.** `type: "calculated"` with formats `hh:mm`, `decimal` and `TENTHS`.
  `TENTHS` converts minutes to tenths per the Form 1 table: 0-2=.0, 3-8=.1, 9-14=.2,
  15-20=.3, 21-26=.4, 27-32=.5, 33-38=.6, 39-44=.7, 45-50=.8, 51-56=.9, 57-59=1.0.
- **`SUM` across legs**: total block (IN minus OUT), duty total, total flight (Hobbs IN minus
  OUT), and This Page plus To Date equals Total.
- **Formulas from Excel.** Many operators' forms are spreadsheet exports (Form 1 is one).
  Import the workbook's cell formulas and map them onto field names, so the electronic form
  computes what the spreadsheet did.
- **Drag-to-place fields for non-fillable PDFs.** A setup page that shows the template and
  lets an admin draw field rectangles, circled-option ellipses and stamp positions, then
  writes `form.json`. This replaces hand-measured scripts like `build-form1-fields.mjs` for
  PDFs with no AcroForm fields.

## M4: full Tech Log and CSV export

- The complete Form 1 workflow: carry To Date forward from the previous page per tail,
  cross-field validation, crew pick lists and per-tail history.
- CSV export of pages and legs (filterable by tail and date range), including serial, signer
  and PDF hash for each page.

## Later

- **Dropbox auto-filing.** After a duty-assignment batch is signed, file each signed PDF and
  the manifest into the department's Dropbox (for example a folder per month). Until then the
  signed set is the ZIP download from the batch page. The Dropbox token is a secret and stays
  out of the repo.

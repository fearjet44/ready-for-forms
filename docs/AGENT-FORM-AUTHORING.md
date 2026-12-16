# Agent Form Authoring Guide

Ready 4 Forms provides a scoped HTTP API (`/api/agent/forms/*`) and an audited operator CLI (`npm run operator -- forms ...`) so automated agents and workspace administrators can create, preview, copy, publish, and version forms programmatically without driving the browser UI.

---

## Security & Scope Isolation

Form-authoring credentials are strictly isolated from submitted form records and e-signature authority:

- **Pre-claim & tenant-scoped agent token (`FORMS_AGENT_TOKEN_SHA256`):**
  Set `FORMS_AGENT_TOKEN_SHA256` to the lowercase hex SHA-256 digest of a dedicated high-entropy bearer secret. Requests to `/api/agent/forms/*` with `Authorization: Bearer <token>` work **both before and after** the initial administrator has claimed the workspace, and never grant access to `/api/records`, `/api/audit/verify`, or user administration.
- **Post-claim API token (`forms:write`):**
  An MFA-verified administrator can mint a scoped API token with `forms:write` (and optionally `forms:read`) in `/admin/`.
  - A `forms:write` token can create/edit inactive drafts, preview PDFs, copy forms, publish/unpublish forms, and toggle guest signing on `/api/agent/forms/*`.
  - Unless explicitly granted `records:read`, a `forms:write` token receives `403 insufficient_scope` on `/api/records` and cannot sign or void records.
- **Read-only (`forms:read`):**
  Can call `GET /api/agent/forms*`, and receives `403` on all mutating endpoints.
- **Every write is audit-logged** inside the tamper-evident hash-chained `audit_log` (`form.agent_upserted`, `form.copied_to_draft`, `form.version_published`, `form.activated`, `form.deactivated`, `form.guest_signing_enabled`).

---

## Lifecycle & Versioning Model

Forms follow a strict read-only-active, edit-by-copy lifecycle:

1. **Draft upsert (`PUT /api/agent/forms/:id`):** Saves a validated `form.json` + PDF template as an **inactive draft** (`active: false`). Calling `PUT` repeatedly with the same definition & PDF is **idempotent** (`200`, `changed: false`).
2. **Active forms are read-only:** Attempting to `PUT` a modified definition onto an active form returns `409 form_active_readonly`.
3. **Copy to draft (`POST /api/agent/forms/:id/copy`):** Clones an active form (or any historical version `{ "version": 1 }`) into an editable inactive draft (`<id>-draft` or an explicit `draftId`). Passing the same `draftId` again for the same source is idempotent (`200`, `created: false`).
4. **Publish (`POST /api/agent/forms/:id/publish`):**
   - **New form (`{ "mode": "new" }`):** Activates the form at its current version (`v1`) and records an immutable snapshot in `form_versions`.
   - **Replace existing (`{ "mode": "replace", "replaceFormId": "<target>" }`):** Promotes the draft onto `<target>` as `v(N+1)`, retires `<target>`'s previous version (`vN`) into immutable `form_versions` history, cleans up the temporary draft, and reloads the live registry immediately.
   - Open in-progress drafts and already-issued unconsumed guest links stay pinned to the version they started on (`vN`), while new fills and form links serve `v(N+1)`.

---

## HTTP API Reference (`/api/agent/forms/*`)

| Method & Path | Auth Scope | Purpose |
|---|---|---|
| `GET /api/agent/forms` | `forms:read` or `forms:write` | List full catalog (active, inactive, staged) |
| `GET /api/agent/forms/:id` | `forms:read` or `forms:write` | Read form definition, template metadata, and version history |
| `GET /api/agent/forms/:id/versions` | `forms:read` or `forms:write` | List immutable version history + submission counts per version |
| `PUT /api/agent/forms/:id` | `forms:write` | Idempotently create or update an inactive draft |
| `POST /api/agent/forms/:id/copy` | `forms:write` | Copy an existing form or retired `{ "version": N }` into a draft |
| `POST /api/agent/forms/:id/preview` | `forms:write` | Render a sample-filled `DRAFT` PDF (`application/pdf`) |
| `POST /api/agent/forms/:id/publish` | `forms:write` | Publish as new (`mode: "new"`) or replace existing (`mode: "replace"`) |
| `POST /api/agent/forms/:id/unpublish` | `forms:write` | Deactivate an active form (`{ "cascade": true }` for linked children) |
| `PUT /api/agent/forms/:id/guest-signing` | `forms:write` | Enable/disable one-time external guest signing (`{ "enabled": true }`) |

---

## Schema & Coordinate System Quick Reference

Ready 4 Forms uses standard PDF **bottom-left points** (`72 pt = 1 inch`):
- **US Letter portrait:** `612 × 792 pt` (`x=0..612` left→right, `y=0..792` bottom→top).
- **US Letter landscape:** `792 × 612 pt`.
- **A4 portrait:** `595.28 × 841.89 pt`.
- Each overlay field uses `rect: [x, y, width, height]` where `(x, y)` is the bottom-left corner of the box on 0-indexed `page`.
- Widgets: `text`, `multiline` (supports `lines`), `date`, `integer` (`min`, `max`), `checkbox` (optional `circle: { cx, cy, rx, ry }`), `signature`, `select`, `radio`, `choice` (`options: [{ value, cx, cy, rx, ry }]`).
- Single-stage forms with a `signature` field automatically default to PIN + electronic signature intent (`signing: { field, requirePin: true, intent }`) unless `signing: null` is specified.
- Calculated fields use `type: "calculated"` with `formula` (`SUM(...)`, arithmetic, etc.).

### Example: Create, Preview, Publish & Enable Guest Signing

```bash
export R4F_URL="https://example.r4forms.com"
export R4F_AGENT_TOKEN="<token>"

# 1. Create an inactive draft with a generated blank Letter PDF
curl -fsS -X PUT "$R4F_URL/api/agent/forms/service-agreement" \
  -H "Authorization: Bearer $R4F_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "blankTemplate": { "pageSize": "letter", "orientation": "portrait", "pages": 1, "title": "Service Agreement" },
    "category": "Contracts",
    "def": {
      "id": "service-agreement",
      "title": "Service Agreement",
      "template": "template.pdf",
      "sections": [{ "id": "details", "title": "Agreement Details" }],
      "fields": [
        { "name": "client_name", "label": "Client Name", "type": "input", "widget": "text", "source": "overlay", "page": 0, "rect": [72, 660, 260, 20], "section": "details", "required": true },
        { "name": "effective_date", "label": "Effective Date", "type": "input", "widget": "date", "source": "overlay", "page": 0, "rect": [360, 660, 140, 20], "section": "details", "required": true },
        { "name": "client_signature", "label": "Client Signature", "type": "input", "widget": "signature", "source": "overlay", "page": 0, "rect": [72, 120, 220, 48], "section": "details" }
      ]
    }
  }'

# 2. Render a visual sample PDF to inspect placement
curl -fsS -X POST "$R4F_URL/api/agent/forms/service-agreement/preview" \
  -H "Authorization: Bearer $R4F_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{}' -o service-agreement-preview.pdf

# 3. Publish and optionally enable guest signing links
curl -fsS -X POST "$R4F_URL/api/agent/forms/service-agreement/publish" \
  -H "Authorization: Bearer $R4F_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "mode": "new" }'

curl -fsS -X PUT "$R4F_URL/api/agent/forms/service-agreement/guest-signing" \
  -H "Authorization: Bearer $R4F_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "enabled": true }'
```

### Example: Update an Active Form Safely (`copy` → `upsert` → `publish --replace`)

```bash
# Copy active v1 into an editable draft
curl -fsS -X POST "$R4F_URL/api/agent/forms/service-agreement/copy" \
  -H "Authorization: Bearer $R4F_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "draftId": "service-agreement-draft" }'

# Edit the inactive draft (with updated form.json / base64 PDF)
curl -fsS -X PUT "$R4F_URL/api/agent/forms/service-agreement-draft" \
  -H "Authorization: Bearer $R4F_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d @updated-draft.json

# Replace active service-agreement -> publishes v2, retires v1, removes temporary draft
curl -fsS -X POST "$R4F_URL/api/agent/forms/service-agreement-draft/publish" \
  -H "Authorization: Bearer $R4F_AGENT_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{ "mode": "replace", "replaceFormId": "service-agreement" }'
```

---

## Operator CLI (`scripts/operator.mjs`)

For local or out-of-band administration against the same workspace DB (stdout is pure JSON):

```bash
npm run operator -- forms list
npm run operator -- forms get service-agreement
npm run operator -- forms versions service-agreement
npm run operator -- forms upsert --id service-agreement --def ./form.json --blank --reason "Initial agreement setup"
npm run operator -- forms upsert --id intake-form --def ./form.json --pdf ./intake.pdf
npm run operator -- forms publish service-agreement --mode new
npm run operator -- forms copy service-agreement --draft-id service-agreement-draft
npm run operator -- forms publish service-agreement-draft --mode replace --target service-agreement
npm run operator -- forms unpublish service-agreement
```

---

## MCP Server (`/api/mcp`)

Agents connected over **Streamable HTTP MCP (`POST /api/mcp`)** can use either a **pre-claim/tenant `FORMS_AGENT_TOKEN_SHA256`** Bearer token or an **admin-owned `forms:write` API token**. Read-only tokens (`records:read`, `forms:read`, `batch:read`) continue to see only read-only tools.

### Example MCP Client Configuration

```json
{
  "type": "http",
  "url": "https://example.r4forms.com/api/mcp",
  "headers": {
    "Authorization": "Bearer <R4F_TOKEN>"
  }
}
```

### MCP Form-Authoring Tools (`forms:write`, admin-owned or `FORMS_AGENT_TOKEN_SHA256`)

| Tool Name | Purpose |
|---|---|
| `upsert_form_draft` | Idempotently create or update an inactive draft from `def` + `blankTemplate` or `templatePdfBase64` (`409 form_active_readonly` if active) |
| `copy_form_to_draft` | Copy an active form (or historical `{ "version": N }`) into an editable inactive draft |
| `preview_form_pdf` | Render a sample-filled `DRAFT` PDF (returns base64 + SHA-256 + alignment warnings) |
| `publish_form` | Publish a draft as `mode: "new"` or `mode: "replace"` (`replaceFormId`), retiring the prior version cleanly |
| `unpublish_form` | Deactivate an active form without deleting existing records or version history |
| `set_form_guest_signing` | Enable or disable single-use guest signing links for a single-stage form |
| `list_form_versions` | Inspect version history (`active` / `retired`) and record counts per version |

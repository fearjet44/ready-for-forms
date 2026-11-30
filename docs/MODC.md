# Deploying on My Own Data Center (Tailnet)

Ready 4 Forms can be installed directly onto a [My Own Data Center](https://github.com/MyOwnDataCenter/Server)
(MODC) server and reached privately over your Tailscale tailnet, without publishing to the
public MODC App Store first.

## How it is packaged

This repository is itself a valid MODC app store:

- `omarchy-app-store.yml` — store metadata at the repo root.
- `ready-for-forms/omarchy-app.yml` — MODC app listing (port `3410`, web service `web:3000`, generated password enabled).
- `ready-for-forms/docker-compose.yml` — runs `web` (`ghcr.io/fearjet44/ready-for-forms:0.1.0`) alongside a bundled `postgres:16-alpine` container (`ready-for-forms-db`).
- `ready-for-forms/icon.svg` — plain-text SVG app icon matching the iPad tile.
- `Dockerfile` and `.github/workflows/container.yml` — builds and pushes multi-arch images (`linux/amd64`, `linux/arm64`) to GitHub Container Registry (`ghcr.io`).

Key MODC details:

- **Rootless & zero extra permissions:** both containers run under rootless Podman with no host network, device, or extra folder permissions required.
- **Behind MODC sign-in:** MODC removes the host port mapping for `web` and puts its own sign-in gateway (HTTP + HTTPS) on port `3410`. Only browsers signed in to your MODC server can reach the app.
- **Persistent storage & backups:** PostgreSQL data (`data/db`) and dry-run PDFs (`data/out`) live under `${APP_DATA_DIR}` (`~/.local/share/omarchy-server/apps/installed/ready-for-forms/data/`), which survives app updates and is included in MODC's restic backups.
- **Safe defaults:** boots with `DRY_RUN=1` (no email sent) and wires `BATCH_PASSCODE` to MODC's generated `${APP_PASSWORD}` (shown on the app's card in MODC) so `/batch/` works right away.

---

## 1. Publish the container image (one-time)

MODC's **Add by link** clones a public HTTPS Git repository and pulls the container image from GHCR.

1. Make sure this GitHub repository is **public**.
2. Push to `main` (or run the **container** workflow manually from the Actions tab) so GitHub Actions builds and pushes `ghcr.io/fearjet44/ready-for-forms:0.1.0`.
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

## 3. Reach it over your Tailnet (including from an iPad)

1. Install **Tailscale** from MODC's built-in App Store (if you haven't already) and log in to your tailnet.
2. On your iPad (or laptop), connect to the same Tailscale tailnet and open MODC at your server's Tailscale address (`https://<server-tailscale-name>:7780` or `http://<tailscale-ip>:7780`).
3. Sign in to MODC and open **Ready 4 Forms** (either inside MODC or directly at `https://<server-tailscale-name>:3410`).
4. For the best iPad experience:
   - Trust your MODC server's certificate authority (**Settings → Security** in MODC) so Safari loads the app over `https://` without warnings (and marks the `/batch/` session cookie `Secure`).
   - Open `/` or `/batch/` in Safari and tap **Share → Add to Home Screen**.

Because MODC's gateway already requires your MODC sign-in on the tailnet, `ACCESS_CODE` can stay unset unless you want an extra shared crew PIN on top of MODC sign-in.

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

# Optional extra crew PIN on form pages (leave blank to rely on MODC sign-in alone)
ACCESS_CODE=

# Batch signing (/batch/):
# - Leave commented out to use MODC's generated Password (shown on the app card).
# - Set a custom 8+ character passcode to override it.
# - Set empty (BATCH_PASSCODE=) to turn batch signing off.
# BATCH_PASSCODE=
```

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

## 5. Managing serial numbers

To view or configure per-tail serial settings (such as a starting number before the first Tech Log submission), open **Apps → Ready 4 Forms → Shell** in MODC and run:

```bash
npm run serial-scope -- N602AB --start 123
```

---

## 6. Updating to a new version

When you want to roll out a new release to your MODC server:

1. Bump `"version"` in `package.json`, `version:` in `ready-for-forms/omarchy-app.yml`, and the `ghcr.io/fearjet44/ready-for-forms:<version>` tag in `ready-for-forms/docker-compose.yml`.
2. Push to `main` and wait for the **container** workflow to finish publishing the new image tag.
3. In MODC, open **App Store → Check for new apps** and update **Ready 4 Forms**. Your PostgreSQL database (`data/db`), dry-run output (`data/out`), and `.env` file are preserved.

---

## 7. Standalone Docker / Podman Compose (optional)

`ready-for-forms/docker-compose.yml` also works outside MODC. From `ready-for-forms/`:

```bash
APP_SEED_32=$(openssl rand -hex 16) \
APP_PASSWORD=$(openssl rand -hex 16) \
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

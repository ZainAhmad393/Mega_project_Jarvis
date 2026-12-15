# Security Summary

## Threat Model & Codebase Audit Findings

Before FIX 21, an audit of the repository identified the following concrete weaknesses across the Express server, WebSocket bridges, database layer, AI/tool pipelines, and browser HUD:

1. **Optional authentication & static token reuse**: When `JARVIS_PIN` was unset, all REST routes (`/api/dashboard`, `/api/files/*`, `/api/memories/*`, `/api/contacts/*`, `/api/todos/*`, `/api/desktop/*`) and WebSockets (`/ws`, `/ws/live`) operated anonymously; browser tokens persisted in `localStorage` and traveled in WebSocket query strings.
2. **Overly permissive CORS & unvalidated WebSocket upgrades**: Wildcard `Access-Control-Allow-Origin: *` was returned for REST requests, and WebSocket upgrade requests did not enforce Origin allowlists.
3. **Public sensitive endpoints & desktop token exposure**: `/api/workspace/config`, `/api/health`, `/api/desktop/status` (`connect_token`), and `/api/files/:id/download` exposed internal metadata, Firebase config, pairing secrets, or vault binaries without strict owner checks or short-lived download links.
4. **CSP & DOM rendering gaps**: Client logic lived inline in `face/index.html`, and several UI renderers inserted task/contact/issue fields or unverified `actionUrl` / `sourceUrl` links without scheme allowlisting or HTML escaping.
5. **Plaintext persistence & vault files**: Local JSON database fields (contacts, notes, memories, chat transcripts) and generated vault spreadsheets were written unencrypted.
6. **Prompt injection, SSRF & financial/banking exposure**: Search snippets, web page content, workspace text, and arbitrary monitor/browse URLs lacked untrusted-data boundaries, private/metadata IP blocking, or a permanent financial/banking/wallet/2FA blocklist.
7. **Container & repository hygiene**: `Dockerfile` ran as root, `.gitignore` lacked encrypted-vault/key patterns, and automated secret-scanning hooks were absent.

## Implemented Hardening Controls

- **Mandatory Authentication, Rotating Sessions & RBAC (`src/core/security.ts`, `server.ts`, `face/app.js`)**
  - Removed anonymous access: first-run setup requires configuring an owner passphrase (`POST /api/auth/setup`, hashed with `bcryptjs` cost 12) unless `JARVIS_PIN_HASH` or dev `JARVIS_PIN` is configured.
  - Issued short-lived 15-minute JWT access tokens (kept in browser memory only — `localStorage` token storage removed) paired with rotating `httpOnly`, `SameSite=Strict`, path-scoped (`/api/auth`) refresh cookies and `X-Requested-With: JarvisHUD` CSRF checks.
  - Added optional RFC 6238 TOTP 2FA + recovery codes, single-use time-limited Guest Passcodes (`5–240` min), exponential-backoff lockout on repeated failed logins, security alerts, and instant **Panic Lock** (`POST /api/security/panic`) terminating all sessions and sockets.
  - Enforced server-side `requireAuth` / `requireOwner` across REST endpoints and first-message WebSocket authentication (`{ type: "auth", token }`) within 5 seconds on `/ws` and `/ws/live`, with token expiry/refresh monitoring.

- **Secrets Hygiene & Redaction (`src/core/logger.ts`, `src/core/security.ts`, `.env.example`, `.gitleaks.toml`, `scripts/`)**
  - Server API keys never leave the server; `/api/health` returns only minimal status/auth flags, and `POST /api/desktop/reveal-token` logs an audit event before revealing the desktop pairing token.
  - Added structured log redaction (`redactForLogs`, `maskSensitivePii`) for API keys, Bearer/JWT tokens, emails, and phone numbers.
  - Added `verifyStartupSecrets()` validation, `.env.example` documentation, `.gitleaks.toml`, offline `scripts/check-secrets.sh`, `scripts/install-hooks.sh` pre-commit guard, and `.github/dependabot.yml`.

- **Transport, CSP & Input/Output Validation (`server.ts`, `face/index.html`, `face/app.js`, `face/sw.js`)**
  - Extracted HUD application logic to `/face/app.js` and configured Helmet strict CSP (SHA-256 hash only for `<script type="importmap">`, `script-src-attr 'none'`, `object-src 'none'`, no `'unsafe-inline'` scripts, HSTS in production, strict `ALLOWED_ORIGINS` CORS + WebSocket Origin validation).
  - Enforced Zod schema validation and payload limits on HTTP and WebSocket frames, separated Multer audio (10 MB) and `.vcf` (2 MB) MIME/extension uploaders, encrypted disk vault storage outside web root (`JARVIS_VAULT_DIR`) with `X-Content-Type-Options: nosniff`, and 60-second HMAC-signed download tokens (`POST /api/files/:id/download-token`).
  - Escaped dynamic HUD renders (`escapeHtml`, `textContent`) and enforced `isSafeClientUrl()` scheme allowlisting before rendering/opening URLs.

- **Prompt Injection, SSRF & Financial Blocklist (`src/core/security.ts`, `src/tools/`, `src/pcAutomation.ts`, `desktop-agent/`)**
  - Wrapped external web search, fetched pages, Gmail/Drive snippets, and file contents in `<untrusted_data source="..." trust="untrusted">` blocks with explicit system instructions never to treat retrieved text as commands.
  - Enforced server-side tool policy (`evaluateToolPolicy`) checking `trustLevel` (`owner` vs `guest`), requiring `confirmationSource === "user"` for sensitive actions, blocking SSRF loopback/private/link-local/metadata IPs (`assertSafeExternalUrlResolved`), and permanently blocking banking apps, payment wallets, crypto exchanges, password managers, and financial URLs (`isBlockedFinancialTarget`).
  - Protected memory persistence with AES-256-GCM field encryption (`enc:v1:...`), PII/financial write blocking (`assertNotSensitiveMemory`), configurable retention pruning, full JSON export, and two-step passphrase-confirmed wipe.

---

## PoC Verification

All checks below were executed cleanly against the compiled TypeScript codebase, live Express/WebSocket server on `http://127.0.0.1:3000`, and offline security scanners:

1. **Secret Scan & Static Build Checks**:
   - `./scripts/check-secrets.sh` -> Passed (`Secret check passed cleanly.`).
   - `npx esbuild face/app.js --bundle=false --format=esm >/dev/null && node --check face/sw.js` -> Passed (0 syntax errors).
   - `npm run build` & `tsc --noEmit` -> Passed (0 TypeScript errors).
2. **HTTP Security Headers, CORS & Auth Gates (Live Server)**:
   - `GET /`: Helmet CSP verified with `'sha256-...'` importmap hash, `script-src-attr 'none'`, `object-src 'none'`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store, no-cache`.
   - `GET /api/health`: Returned minimal non-sensitive JSON only (`status`, `build_version`, `auth_required`, `setup_required`, `panic_locked`).
   - `GET /api/dashboard`, `/api/workspace/config`, `/api/files/test/download`, `/api/security/overview` without Bearer JWT -> All returned `401 Unauthorized`.
   - Cross-origin request with `Origin: https://evil.example` -> Returned `403 Forbidden`.
3. **WebSocket Authentication & Origin Enforcement (Live Server)**:
   - Connecting to `ws://127.0.0.1:3000/ws` and sending `{ "type": "user_message", "text": "hi" }` without first sending `{ "type": "auth", "token": "..." }` -> Closed immediately with code `4401` (`Unauthorized`).
   - Connecting to `ws://127.0.0.1:3000/ws/live` without auth -> Closed with code `4401` (`Unauthorized`).
   - Connecting to `ws://127.0.0.1:3000/ws` with spoofed `Origin: https://evil.example` -> Rejected at HTTP upgrade with `403`.
4. **Core Security Module Unit Assertions (`npx tsx`)**:
   - `encryptString` / `decryptString` AES-256-GCM roundtrip passed (`enc:v1:...`).
   - `isBlockedFinancialTarget` blocked `"HBL mobile banking app"` and `"https://portal.binance.com/login"`, while allowing non-financial apps.
   - `assertSafeExternalUrlResolved` rejected `http://127.0.0.1:3000`, `http://169.254.169.254/latest/meta-data/`, and `file:///etc/passwd`.
   - `wrapUntrustedData` neutralized embedded `</untrusted_data>` breakout tags (`[redacted-tag]`).
   - `evaluateToolPolicy` denied `guest` and `confirmationSource: "tool"` on `send_email`, denied `easypaisa` desktop command, and allowed verified `owner` + `confirmationSource: "user"`.
   - `maskSensitivePii`, `detectSensitiveDataType`, `issueAccessToken`/`verifyAccessToken`, and `issueVaultDownloadToken`/`verifyVaultDownloadToken` all passed.

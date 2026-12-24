# what-i-ordered — Implementation Specification

> **TL;DR:** A small self-hosted Docker app that reads one IMAP mailbox, uses an LLM to detect order confirmations, shipping notices, invoices, returns and refunds, merges them into one record per order in SQLite, and shows them in a large-print, touch-friendly web UI where the user confirms "yes, I ordered this" and "yes, it arrived". Suspicious emails (fake invoices, phishing) trigger an alert email. Home-network only, no auth, MIT licensed.

This document is the complete brief for implementing the project. Where something is not specified, choose the simplest robust option and note it in the README.

---

## 1. Goals and non-goals

### Goals
- Give users a clear overview of everything they ordered online, including users who are not technical or have poor eyesight (for example, an older person).
- Detect orders automatically from email, including small shops, English/German mails, PayPal receipts, and order details that are only in PDF attachments.
- Merge all mails belonging to one order (confirmation → shipping → delivery → return → refund) into **one** order record.
- Let the user confirm each order and its arrival.
- Warn about suspicious emails and about refunds that never arrive.
- Be generic enough to publish as a public GitHub repo: everything configured via environment variables, LLM provider exchangeable.

### Non-goals (do NOT build)
- Authentication / authorization (runs in the home network only).
- Multiple mailboxes or multiple users.
- Storing PDFs or email bodies for display. A reference to the original mail is enough.
- Any mail-client features: no mail list, no rule/filter editor, no allow/deny lists in the UI.
- Agents or agent frameworks. The LLM is called as a plain function with fixed input and JSON output.
- Package tracking via carrier APIs.

---

## 2. Architecture

**One container, one Node.js process**, containing:

1. **Worker:** an internal scheduler runs a pipeline every `POLL_INTERVAL_MINUTES`. Runs never overlap: skip a tick if the previous run is still busy.
2. **Web server:** a server-rendered UI and a small JSON API for the checkbox actions.
3. **SQLite:** a single file in `DATA_DIR`, mounted as a volume.

```
IMAP ──► fetch new mails ──► Stage 1: classify (cheap LLM call)
                                   │ relevant / suspicious
                                   ▼
                             Stage 2: extract (LLM, JSON schema, incl. PDFs)
                                   │
                                   ▼
                             merge into orders (SQLite) ──► web UI
                                   │
                                   └──► alerts via SMTP (optional)
```

### Tech stack
- Node.js 22 LTS, TypeScript, ESM.
- `imapflow` for IMAP and `mailparser` to parse MIME.
- `better-sqlite3`, with migrations as plain SQL files that run at startup.
- `fastify` (or `express`) with server-rendered templates (`eta` or similar). No SPA framework. Keep client JS minimal and progressive: forms must work even without JS.
- `nodemailer` for SMTP.
- `zod` for config validation and for validating LLM JSON output.
- `pdf-parse` (or similar) as a text fallback for providers that cannot take PDFs natively.
- `pino` for logging to stdout.
- `vitest` for tests.

---

## 3. Configuration (environment variables)

Every secret variable also supports a `*_FILE` variant (e.g. `IMAP_PASSWORD_FILE=/run/secrets/imap_password`). If both are set, `_FILE` wins. The file content is trimmed. This allows Docker secrets or files with mode 600 instead of plaintext env vars.

Validate all config at startup with zod. On an invalid config, log a clear error and exit non-zero.

| Variable | Default | Description |
|---|---|---|
| `IMAP_HOST` | — (required) | IMAP server hostname |
| `IMAP_PORT` | `993` | |
| `IMAP_SECURITY` | `tls` | `tls` (implicit TLS), `starttls`, `none` |
| `IMAP_USER` | — (required) | |
| `IMAP_PASSWORD` / `_FILE` | — (required) | |
| `IMAP_FOLDERS` | `INBOX` | Comma-separated folders to scan with classification |
| `IMAP_MANUAL_FOLDER` | empty | Optional folder (e.g. `Rechnungen`). Every mail in it **skips Stage 1** and is always extracted. This is how missed mails are fed in manually. |
| `IMAP_TLS_REJECT_UNAUTHORIZED` | `true` | Set `false` for self-signed certs |
| `POLL_INTERVAL_MINUTES` | `30` | |
| `INITIAL_LOOKBACK_DAYS` | `0` | Backfill window when the DB is missing or has no processed mails. `0` = no backfill, only mails arriving from now on. |
| `LLM_PROVIDER` | `gemini` | `gemini`, `openai`, `anthropic`, `ollama` (`ollama` = any OpenAI-compatible endpoint) |
| `LLM_API_KEY` / `_FILE` | — | Required unless `ollama` |
| `LLM_BASE_URL` | provider default | For `ollama` / OpenAI-compatible endpoints |
| `LLM_MODEL_CLASSIFY` | provider-specific small model | Stage 1 model |
| `LLM_MODEL_EXTRACT` | provider-specific model | Stage 2 model |
| `LLM_MAX_CALLS_PER_RUN` | `200` | Safety cap per pipeline run; leftover mails stay queued for the next run |
| `SMTP_HOST` | empty | **Empty = alert feature disabled** |
| `SMTP_PORT` | `465` | |
| `SMTP_SECURITY` | `tls` | `tls` (implicit, typically 465), `starttls` (typically 587), `none` |
| `SMTP_USER` | empty | Optional (no auth if empty) |
| `SMTP_PASSWORD` / `_FILE` | empty | |
| `SMTP_FROM` | — (required if SMTP enabled) | |
| `ALERT_RECIPIENTS` | — (required if SMTP enabled) | Comma-separated |
| `APP_LANGUAGE` | `de` | `de` or `en` (UI and alert mails) |
| `APP_PORT` | `8080` | |
| `TZ` | `Europe/Berlin` | |
| `DATA_DIR` | `/data` | SQLite location |
| `DELIVERY_OVERDUE_DAYS` | `14` | Days after order date without a delivery signal → "overdue" (used only if no expected delivery date was extracted) |
| `RETURN_REFUND_WARN_DAYS` | `21` | Days after the return was registered without a refund → warning |
| `ARRIVAL_CHECK_GATING` | `true` | If true, the "arrived" checkbox is only enabled once delivery is plausible (see §7) |
| `WEBMAIL_URL_TEMPLATE` | empty | Optional, e.g. `https://mail.example.com/?search={messageId}`. If set, the mail reference becomes a link. `{messageId}` is URL-encoded. |
| `LOG_LEVEL` | `info` | |

---

## 4. Mail ingestion

- Connect read-only: open folders with `readOnly: true` and fetch bodies with `BODY.PEEK`. **Never change flags, move or delete mails.**
- Per folder, store `uidvalidity` and `last_uid` in the DB. On a `uidvalidity` change, rescan the folder within the lookback window and rely on Message-ID dedup.
- Deduplicate globally by `Message-ID`. If a mail has none, use a SHA-256 of from + date + subject.
- **Initial backfill:** if the DB file does not exist or the `emails` table is empty, fetch mails with `SINCE (today - INITIAL_LOOKBACK_DAYS)`. If it is 0, set `last_uid` to the current `UIDNEXT - 1` and process only new mails. The app creates the DB and runs migrations itself.
- Record every fetched mail in `emails` with a processing status, so a crash never causes reprocessing or loss.

---

## 5. LLM pipeline

### Provider abstraction
One interface:

```ts
interface LlmProvider {
  classify(input: ClassifyInput): Promise<ClassifyResult>;
  extract(input: ExtractInput): Promise<ExtractResult>; // input may include PDF attachments
}
```

- Use native structured output / JSON mode where the provider supports it. Always validate with zod. On invalid JSON, retry once with the validation error appended, then mark the mail `failed`.
- PDFs: send them natively if the provider supports it (Gemini, Anthropic, OpenAI). Otherwise extract the text with `pdf-parse` and append it. Cap the input size (e.g. 30k characters of text total, max 3 PDFs at 5 MB each).
- Retry transient errors (429/5xx) with exponential backoff. After 3 failed runs, a mail stays `failed`, is logged, and is shown as a counter on the status page.
- Prompts live in `src/llm/prompts/` as separate files and are language-agnostic: mails can be German or English.

### Stage 1 — Classification (cheap)
**Input:** from (name + address), reply-to, subject, date, the names of any attachments, and the first ~800 characters of the plain-text body (HTML converted to text).

**Output:**
```json
{
  "category": "order_confirmation | shipping | delivery | invoice | payment_receipt | return | refund | cancellation | suspicious | irrelevant",
  "confidence": 0.0,
  "suspicious_reasons": ["string"]
}
```
- Newsletters, ads, account notices and personal mail count as `irrelevant`.
- `suspicious`: fake invoices, payment demands for unknown orders, phishing (sender domain mismatches the brand, urgency plus login/payment link, unusual attachments such as .zip/.html/.exe).
- Anything other than `irrelevant` goes to Stage 2. `suspicious` mails are extracted too, so the alert can carry details.
- Mails from `IMAP_MANUAL_FOLDER` skip Stage 1.

### Stage 2 — Extraction
**Input:** full plain text (HTML converted to text, truncated), headers, and PDFs.

**Output (validated with zod):**
```json
{
  "category": "same enum as stage 1",
  "merchant_name": "string",
  "merchant_domain": "string | null",
  "order_number": "string | null",
  "order_date": "YYYY-MM-DD | null",
  "items": [{ "name": "string", "quantity": 1, "price_cents": 1999 }],
  "total_cents": 4999,
  "currency": "EUR",
  "payment_method": "string | null",
  "expected_delivery_date": "YYYY-MM-DD | null",
  "tracking_number": "string | null",
  "carrier": "string | null",
  "is_suspicious": false,
  "suspicious_reasons": ["string"],
  "summary": "one short sentence in APP_LANGUAGE"
}
```
Amounts are stored as integer cents. Never use floats for money.

---

## 6. Merging into orders

Each extraction result is an **event** attached to exactly one order.

1. **Primary match:** normalized merchant (lowercased domain, otherwise a normalized name) + normalized order number (trimmed, whitespace and leading `#` removed).
2. **Fallback match** when there is no order number: same merchant, `order_date` within ±3 days, and the same `total_cents`. Only match if exactly one candidate exists.
3. **Otherwise:** create a new order. An invoice, shipping notice or refund without a matching order creates an order with the flag `orphan = true`, shown as "Bitte prüfen". This also catches fake invoices.
4. Merge rules: fill empty fields from newer events and never overwrite user-set fields. Items come from the most complete event.

### Order status (derived, not user-editable)
`ordered → shipped → delivered`, plus the side states `cancelled`, `return_started → refunded`. Derive it from the latest relevant event. A user tick "arrived" counts as `delivered`.

### Warning conditions (computed at render time and in the worker)
- `suspicious`: an event was flagged as suspicious, and the user has not confirmed the order since.
- `disputed`: the user marked "Not mine / something's wrong" and has not settled it since.
- `orphan`: an invoice/shipping/refund without an order confirmation.
- `overdue`: not delivered and today > `expected_delivery_date` + 3 days, or with no expected date: > `order_date` + `DELIVERY_OVERDUE_DAYS`.
- `refund_missing`: `return_started` and no refund after `RETURN_REFUND_WARN_DAYS`.

---

## 7. User checks (the "Haken")

Per order:

1. **Bestellung bestätigt / Order confirmed** — three states: unset, `✓ Passt – habe ich bestellt`, `⚠ Passt nicht`. "Passt nicht" sets `disputed`, which puts the order into the warnings view.
2. **Angekommen / Arrived** — a checkbox. With `ARRIVAL_CHECK_GATING=true`, it is enabled only once a delivery/shipping event exists or `expected_delivery_date` (or `order_date` + 2 days if unknown) is reached. Before that, show it disabled with a hint like "ab 23.12. möglich".

3. **Geld zurück / Money back** — only for an open return: ends it when no refund mail arrives.
4. **Geklärt / Settled** — only after "Passt nicht": takes the order out of the warnings until another mail for it arrives (refunds and cancellations excepted).

Every user action is stored with a timestamp and can be undone (each control toggles back).

---

## 8. Alerts (SMTP, optional)

Active only if `SMTP_HOST` is set. Sent to all `ALERT_RECIPIENTS`.

- **Triggers:** a new suspicious event (immediately, one mail per suspicious source mail) and, once per order, `refund_missing`.
- **Content:** a summary only, made of sender name + address, subject, date, merchant, amount, the LLM's `suspicious_reasons` and summary, and a hint where to find the original mail (or the webmail link).
- **Safety: never include links, URLs, attachments, or HTML from the original mail.** Plain-text mail. Strip any URL-looking strings from the LLM summary before sending.
- Log every alert in `alerts` for dedup, so the same source mail/condition never alerts twice.
- If sending fails, log it and retry on the next run (max 5 attempts).

---

## 9. Data model (SQLite)

```sql
CREATE TABLE imap_state (
  folder TEXT PRIMARY KEY,
  uidvalidity INTEGER NOT NULL,
  last_uid INTEGER NOT NULL
);

CREATE TABLE emails (
  id INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE,
  folder TEXT NOT NULL,
  uid INTEGER NOT NULL,
  from_name TEXT, from_address TEXT,
  subject TEXT,
  received_at TEXT NOT NULL,           -- ISO 8601
  status TEXT NOT NULL,                -- pending | irrelevant | extracted | failed
  category TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  processed_at TEXT
);

CREATE TABLE orders (
  id INTEGER PRIMARY KEY,
  merchant_name TEXT NOT NULL,
  merchant_key TEXT NOT NULL,          -- normalized for matching
  order_number TEXT,
  order_number_key TEXT,
  order_date TEXT,
  total_cents INTEGER,
  currency TEXT,
  payment_method TEXT,
  expected_delivery_date TEXT,
  tracking_number TEXT,
  carrier TEXT,
  status TEXT NOT NULL,
  orphan INTEGER NOT NULL DEFAULT 0,
  suspicious INTEGER NOT NULL DEFAULT 0,
  user_confirmed TEXT,                 -- NULL | ok | disputed
  user_confirmed_at TEXT,
  user_arrived INTEGER NOT NULL DEFAULT 0,
  user_arrived_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX orders_merchant_ordernr
  ON orders(merchant_key, order_number_key) WHERE order_number_key IS NOT NULL;

CREATE TABLE order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  quantity INTEGER NOT NULL DEFAULT 1,
  price_cents INTEGER
);

CREATE TABLE order_events (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  email_id INTEGER NOT NULL REFERENCES emails(id),
  category TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  summary TEXT,
  suspicious INTEGER NOT NULL DEFAULT 0,
  suspicious_reasons TEXT,             -- JSON array
  raw_extraction TEXT NOT NULL         -- JSON, for debugging
);

CREATE TABLE alerts (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,                  -- suspicious | refund_missing
  ref TEXT NOT NULL,                   -- email message_id or order id
  status TEXT NOT NULL,                -- sent | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at TEXT,
  UNIQUE(kind, ref)
);
```

Enable WAL mode and foreign keys.

---

## 10. Web UI

**Audience:** anyone on a tablet or phone; design for the hardest case, e.g. an older person with poor eyesight. Accessibility comes first.

### Design rules
- Base font size ≥ 20px, headings larger, line height ≥ 1.5. A system font stack.
- High contrast (WCAG AA minimum, aim for AAA for body text). Never rely on color alone: always pair it with an icon and a text label (e.g. "⚠ Bitte prüfen").
- Touch targets ≥ 48×48px with generous spacing. Checkbox controls are large buttons, not tiny native checkboxes.
- Responsive and mobile-first: one card per order and no tables on small screens.
- Plain language, no jargon. Dates are shown as "Mo, 23.12.2026" (locale-aware). Amounts are shown as "49,99 €" (locale-aware via `Intl`).
- Honor `prefers-color-scheme` but default to light. An optional "A+ / A−" text-size toggle, persisted in a cookie.

### Pages
1. **Übersicht / Overview (`/`)**, with three large tabs:
   - **Zu prüfen / To check** (default): orders not yet confirmed or with any warning condition. Warnings sort first.
   - **Alle / All**: every order, newest first, grouped by month.
   - **Warnungen / Warnings**: only orders with suspicious, disputed, orphan, overdue or refund_missing.

   Each order card shows the merchant, order date, total, an item list (first 3 items plus "+N weitere"), a status line in plain words ("Unterwegs, voraussichtlich Mo, 23.12."), any warning badges, and the two check controls.
2. **Bestellung / Order detail (`/orders/:id`)**: all fields, the timeline of events (date, category in plain words, summary), and for each event the mail reference (sender, subject, date; a link if `WEBMAIL_URL_TEMPLATE` is set).
3. **Status (`/status`)**: last run time, next run, counts of processed/failed mails, whether SMTP is enabled, the LLM provider/model. This page is meant for the admin.

### API (for the check controls; forms POST to the same routes)
- `POST /orders/:id/confirm` with body `{ "value": "ok" | "disputed" | null }`
- `POST /orders/:id/arrived`, `/refunded`, `/resolved` with body `{ "value": true | false }`
- `GET /healthz` returns 200 when the DB is reachable and the last run neither crashed nor failed to read a folder or reach the LLM.

i18n: all UI strings live in `src/i18n/de.json` and `en.json`, and `APP_LANGUAGE` selects one.

---

## 11. Docker

- A multi-stage `Dockerfile`: build stage (TypeScript compile, native module build for `better-sqlite3`) → runtime on `node:22-alpine` or `-slim`.
- Run as a non-root user and expose `APP_PORT`. Add a `HEALTHCHECK` against `/healthz`.
- Volume: `/data`.
- Handle `SIGTERM` gracefully: finish the current mail, close IMAP and the DB.

A `docker-compose.yml` example:
```yaml
services:
  what-i-ordered:
    build: .
    image: what-i-ordered:latest
    container_name: what-i-ordered
    restart: unless-stopped
    env_file: .env
    ports:
      - "8080:8080"          # home network only — do not expose to the internet
    volumes:
      - ./data:/data
    # secrets example:
    # secrets: [imap_password, llm_api_key]
```

---

## 12. Repository layout and deliverables

```
what-i-ordered/
├── src/
│   ├── config.ts            # env + _FILE loading, zod validation
│   ├── db/                  # connection, migrations/*.sql, repositories
│   ├── imap/                # fetching, state tracking
│   ├── llm/                 # provider interface, providers/*, prompts/*
│   ├── pipeline/            # classify, extract, merge, warnings
│   ├── alerts/              # SMTP sender, templates
│   ├── web/                 # routes, templates, static (css, minimal js)
│   ├── i18n/
│   ├── scheduler.ts
│   └── index.ts
├── test/                    # vitest; fixtures/ with anonymized sample mails (.eml)
├── Dockerfile
├── docker-compose.yml
├── .env.example             # every variable with comments, no real values
├── .gitignore               # node_modules, dist, data/, .env, *.db*, secrets/
├── .dockerignore
├── LICENSE                  # MIT, copyright holder: Florian Wilhelm, year 2026
├── README.md
└── package.json
```

### README.md must contain
- A one-paragraph description and who it is for, plus screenshots (placeholder section).
- Features, and explicitly the non-goals.
- **A privacy note:** mail contents are sent to the configured LLM provider. Recommend `ollama` for fully local operation.
- **A security note:** no authentication. Run only in a trusted home network and never expose it to the internet. Use a read-only IMAP account if possible.
- Quick start (`cp .env.example .env`, `docker compose up -d`) and a configuration table (from §3), including the `_FILE` secrets mechanism.
- How the manual folder works ("move a missed mail into the folder `Rechnungen`").
- Development setup (`npm ci`, `npm run dev`, `npm test`), license, and contributing notes.

### Tests (minimum)
- Config loading incl. `_FILE` precedence and validation errors.
- Merge logic: primary match, fallback match, orphan creation, no overwriting of user fields.
- Warning conditions (overdue, refund_missing) with a fixed clock.
- LLM output validation, including the retry on invalid JSON (with a mocked provider).
- The alert content contains no URLs.

---

## 13. Git

- Work locally **without a remote**.
- Run `git init` once the **first runnable version** exists: the container starts, fetches mails, and the UI shows orders. Then make an initial commit with all files listed in §12.
- Use Conventional Commits from then on (`feat:`, `fix:`, `docs:` …).
- Never commit `.env`, `data/`, secrets, or real mail fixtures. Before the first commit, verify that `.gitignore` covers them.

---

## 14. Acceptance criteria

1. `docker compose up -d` with a valid `.env` starts the app. It creates the DB and becomes healthy.
2. With `INITIAL_LOOKBACK_DAYS=120`, the first run backfills 120 days. With `0`, it only processes new mails.
3. Order confirmation, shipping and delivery mails for one order show up as **one** order with a correct status timeline.
4. A mail moved into `IMAP_MANUAL_FOLDER` is extracted even if Stage 1 would have rejected it.
5. A fake invoice (no matching order, suspicious signals) appears under Warnungen. If SMTP is configured, it triggers exactly one plain-text alert to all recipients, with no links or attachments.
6. A return without a refund after `RETURN_REFUND_WARN_DAYS` shows a warning and triggers one alert.
7. With `SMTP_HOST` empty, the app runs without alert functionality and without errors.
8. Switching `LLM_PROVIDER` between `gemini` and `ollama` works without code changes.
9. The UI is fully usable on a phone (375px width) and a tablet. Every control is ≥ 48px, and the body font is ≥ 20px.
10. The app never modifies the mailbox: no flags, moves or deletes.
11. All tests pass, and the README and `.env.example` are complete.

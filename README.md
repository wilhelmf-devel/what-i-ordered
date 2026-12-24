# what-i-ordered

**A clear, large-print overview of everything you ordered online, built automatically from your mailbox.**

`what-i-ordered` is a small self-hosted Docker app. It reads one IMAP mailbox and uses an LLM to spot order confirmations, shipping notices, invoices, returns and refunds. It merges all mails that belong to one order into **one** record and shows them in a touch-friendly web page with big text. There you can confirm "yes, I ordered this" and "yes, it arrived". Suspicious mails such as fake invoices or phishing are flagged, and an alert e-mail can be sent.

It is made for anyone who orders online and wants to keep track, and it is designed to stay easy to use for people who find that hard, for example older users or people with poor eyesight. It runs in your home network, without accounts or passwords.

## Screenshots

> _Placeholder: add screenshots of the overview ("Zu prüfen"), an order detail page and the warnings tab._

## Features

- **Automatic detection** from e-mail, in German and English: shops of any size, PayPal and Klarna receipts, carrier notices, and order details that only appear in PDF attachments.
- **One order, one card.** Confirmation → shipping → delivery → return → refund are merged by merchant and order number. If there is no order number, merging falls back to tracking number, or to date (±3 days) plus amount.
- **Two simple yes/no questions per order:** "Habe ich das bestellt?" (Ja / Nein) and "Ist es angekommen?" (Ja). You can undo either one by tapping again. Two more appear only where they apply: "Ist das Geld zurück?" for an open return, and "Ist das geklärt?" after a "Nein". An order with both answered and nothing open is marked "Erledigt" and steps back visually.
- **Warnings in two levels.** Red ("Achtung") for what needs action: suspicious mails, orders marked "Nein", refunds that never arrived. These get a banner at the top of the page and their own tab. Amber ("Bitte prüfen") for a quick look: overdue deliveries and mails without a matching order confirmation.
- **Clear cards:** a progress bar (Bestellt → Unterwegs → Zugestellt), the status in plain words, and the date of the mail itself.
- **Alert e-mails** (optional, via SMTP). They are plain text and never contain links, URLs or attachments from the original mail.
- **Accessible UI:** 20 px base font, an A−/A+ toggle with five steps (the layout stacks instead of overflowing at large sizes), high contrast, 48 px+ touch targets, icons and text together (never color alone), no automatic hyphenation, and light/dark mode. Icons are a small built-in SVG set rather than emoji, so they look the same on every device. It works on phones, tablets and without JavaScript.
- **Exchangeable LLM:** Gemini, OpenAI, Anthropic, or any OpenAI-compatible endpoint (Ollama, LM Studio, vLLM …) for fully local operation.
- **Safe by design:** the mailbox is opened read-only, and mails are never flagged, moved or deleted.

### Non-goals

This project deliberately does **not** do the following:

- authentication or user management (it runs in a trusted home network only)
- multiple mailboxes or multiple users
- storing PDFs or mail bodies for display (each order keeps a reference to its original mail)
- mail client features: no mail list, no filter rules, no allow or deny lists
- agents or agent frameworks (the LLM is called as a plain function with fixed input and JSON output)
- package tracking through carrier APIs

## ⚠ Privacy note

**Mail contents are sent to the configured LLM provider.** If that is not acceptable, use `LLM_PROVIDER=ollama` with a model running on your own hardware: then no mail content leaves your network.

### What the LLM sees

**Stage 1 (classify) — every new mail in `IMAP_FOLDERS`:**
- sender name and address, `Reply-To`, date and subject;
- the file names of attachments (not their content);
- the first 800 characters of the body.

**Stage 2 (extract) — only mails that stage 1 considers order-related or suspicious, and every mail in the manual folder.** Mails classified as irrelevant stop after stage 1.
- the same header fields as above;
- the full body text, cut off after 30,000 characters;
- up to 3 PDF attachments of up to 5 MB each. Gemini, OpenAI and Anthropic get the PDF file itself. For `ollama` and other OpenAI-compatible endpoints only the text extracted from the PDF is sent.

**Never sent:**
- IMAP, SMTP and API credentials;
- the recipient addresses (`To`, `Cc`) of the mail header;
- attachments other than PDFs (only their file names);
- images and the targets of links. The HTML part is converted to plain text first. If a mail has no usable HTML part, its plain-text part is used as is, and any URLs written in it stay in the text.
- your clicks in the web UI and the order database.

Keep in mind that order mails usually contain your name, delivery address and the items you bought in the body text. These are part of what stage 2 sends.

**Free tiers:** some providers may use what you send on a free tier to improve their products, and let people review it. The Gemini API free tier is one example. Check your provider's terms. A paid tier (for Gemini: a project with billing enabled) usually excludes this, and at a few mails a day it costs very little.

**Free tier settings:** set `LLM_REQUESTS_PER_MINUTE` a little below the per-minute quota. Keep `LLM_MAX_CALLS_PER_RUN` times the runs per day below the daily quota. Use a small `INITIAL_LOOKBACK_DAYS`: the first scan sends about one call for every mail in that period, plus one more for every order mail.

## ⚠ Security note

- **There is no authentication.** Anyone who can reach the web port can see the orders and change the checks. Run it only in a trusted home network and **never expose it to the internet** (no port forwarding, no public reverse proxy).
- Use a **read-only IMAP account** if your provider offers one, or an app password. The app opens folders read-only (`EXAMINE`, `BODY.PEEK`) and never changes flags, moves or deletes mail.
- Keep secrets out of `.env` where you can: use the `*_FILE` variants with Docker secrets or files with mode `600`.

## Quick start

```bash
git clone <this repo> what-i-ordered && cd what-i-ordered
cp .env.example .env
# edit .env: IMAP_HOST, IMAP_USER, IMAP_PASSWORD, LLM_PROVIDER, LLM_API_KEY …
docker compose up -d
```

Then open `http://<your-server>:8080`. The first run starts immediately. After that the app checks the mailbox every `POLL_INTERVAL_MINUTES`. The admin page at `/status` shows the last run, mail counts and the configured provider.

To import past orders on the first start, set `INITIAL_LOOKBACK_DAYS` (e.g. `120`) **before** the first start. With the default `0`, only mails arriving from now on are processed.

## Configuration

Everything is configured through environment variables. They are validated at startup, and an invalid configuration exits with a clear error message.

### Secrets via files (`*_FILE`)

Every secret also supports a `*_FILE` variant: `IMAP_PASSWORD_FILE`, `LLM_API_KEY_FILE`, `SMTP_PASSWORD_FILE`. The file content is trimmed. If both the plain and the `_FILE` variable are set, **`_FILE` wins**. With Docker secrets:

```yaml
services:
  what-i-ordered:
    # …
    environment:
      IMAP_PASSWORD_FILE: /run/secrets/imap_password
      LLM_API_KEY_FILE: /run/secrets/llm_api_key
    secrets: [imap_password, llm_api_key]
secrets:
  imap_password: { file: ./secrets/imap_password }
  llm_api_key: { file: ./secrets/llm_api_key }
```

### All variables

| Variable | Default | Description |
|---|---|---|
| `IMAP_HOST` | — (required) | IMAP server hostname |
| `IMAP_PORT` | `993` | |
| `IMAP_SECURITY` | `tls` | `tls` (implicit TLS), `starttls`, `none` |
| `IMAP_USER` | — (required) | |
| `IMAP_PASSWORD` / `_FILE` | — (required) | |
| `IMAP_FOLDERS` | `INBOX` | Comma-separated folders to scan with classification |
| `IMAP_MANUAL_FOLDER` | empty | Optional folder (e.g. `Rechnungen`). Every mail in it **skips stage 1** and is always extracted. |
| `IMAP_TLS_REJECT_UNAUTHORIZED` | `true` | Set `false` for self-signed certificates |
| `POLL_INTERVAL_MINUTES` | `30` | |
| `INITIAL_LOOKBACK_DAYS` | `0` | Backfill window when the DB is new or has no processed mails. `0` = only new mails. |
| `LLM_PROVIDER` | `gemini` | `gemini`, `openai`, `anthropic`, `ollama` (`ollama` = any OpenAI-compatible endpoint) |
| `LLM_API_KEY` / `_FILE` | — | Required unless `ollama` |
| `LLM_BASE_URL` | provider default | For `ollama` / OpenAI-compatible endpoints, e.g. `http://ollama:11434/v1` |
| `LLM_MODEL_CLASSIFY` | see below | Stage 1 model |
| `LLM_MODEL_EXTRACT` | see below | Stage 2 model |
| `LLM_MAX_CALLS_PER_RUN` | `200` | Safety cap per run; leftover mails stay queued for the next run |
| `LLM_REQUESTS_PER_MINUTE` | `0` | Spaces LLM requests (retries included) to at most this many per minute; `0` = no limit. Set it a little below a free tier's per-minute quota |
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
| `DELIVERY_OVERDUE_DAYS` | `14` | Days after the order date without a delivery signal → "overdue" (used only if no expected delivery date was found) |
| `RETURN_REFUND_WARN_DAYS` | `21` | Days after the return was registered without a refund → warning |
| `ARRIVAL_CHECK_GATING` | `true` | If true, "arrived" can only be ticked once delivery is plausible |
| `WEBMAIL_URL_TEMPLATE` | empty | Optional, e.g. `https://mail.example.com/?search={messageId}`. If set, the mail reference becomes a link. `{messageId}` is URL-encoded. |
| `LOG_LEVEL` | `info` | |

### Default models

| Provider | Classify (stage 1) | Extract (stage 2) | PDFs |
|---|---|---|---|
| `gemini` | `gemini-flash-lite-latest` | `gemini-flash-latest` | native |
| `openai` | `gpt-5-nano` | `gpt-5-mini` | native |
| `anthropic` | `claude-haiku-5-5` | `claude-haiku-5-5` | native |
| `ollama` | `qwen2.5:7b` | `qwen2.5:7b` | text extracted locally |

The defaults are the cheap model tiers of each provider; they are good enough for reading order mails. Model names change over time, so override them with `LLM_MODEL_CLASSIFY` / `LLM_MODEL_EXTRACT` whenever needed (e.g. a larger model for extraction if small shops' mails are misread). For `anthropic`, Claude's server-side refusal fallback (`fallbacks: "default"`) is switched on automatically for models that support it.

Example for a local Ollama on the same Docker network:

```env
LLM_PROVIDER=ollama
LLM_BASE_URL=http://ollama:11434/v1
LLM_MODEL_CLASSIFY=qwen2.5:7b
LLM_MODEL_EXTRACT=qwen2.5:14b
```

## The manual folder ("Rechnungen")

Sometimes a mail is missed, for example an invoice from a tiny shop that stage 1 took for advertising. To fix that:

1. Set `IMAP_MANUAL_FOLDER=Rechnungen` (any folder name works) and create the folder in your mail program.
2. **Move the missed mail into the folder `Rechnungen`.**
3. On the next run, the mail is extracted directly, without the classification step, and shows up as an order.

This also works for mails that were already rejected earlier: they are re-queued as soon as they appear in the manual folder.

When the app sees the manual folder for the first time, it reads everything in it if it holds at most 50 mails. In a larger folder, such as an existing invoice archive, only mails that arrive from then on are processed (on the very first start also those within `INITIAL_LOOKBACK_DAYS`).

## How it works

```
IMAP ──► fetch new mails ──► Stage 1: classify (cheap LLM call)
                                   │ relevant / suspicious
                                   ▼
                             Stage 2: extract (LLM, JSON, incl. PDFs)
                                   │
                                   ▼
                             merge into orders (SQLite) ──► web UI
                                   │
                                   └──► alerts via SMTP (optional)
```

One container runs one Node.js process with three parts: a scheduler (runs never overlap), a small server-rendered web UI with a JSON API, and a SQLite file in `DATA_DIR`. Every fetched mail is recorded with a processing status, so a crash or restart never loses a mail and never processes one twice. LLM output is validated against a schema. If it is invalid, the call is retried once with the error appended. Transient API errors (429/5xx) are retried with exponential backoff. A mail that fails in 3 runs is marked `failed` and listed on `/status`, where a button queues all failed mails again. If a run could not read a folder or reach the LLM, the overview shows a notice. A rate limit (429) that persists after the retries is different: it is not the mail's fault, so the run stops, no failed attempt is counted, and the remaining mails are processed in the next run. An outage, a network problem or a rejected API key is treated the same way: the mail stays queued, and it only counts as its own failure if other mails got through in the same run. `LLM_REQUESTS_PER_MINUTE` avoids hitting per-minute limits in the first place.

### API

The check controls are plain HTML forms that work without JavaScript. They POST to these routes, which also accept JSON:

- `POST /orders/:id/confirm` with `{ "value": "ok" | "disputed" | null }`
- `POST /orders/:id/arrived` with `{ "value": true | false }`
- `POST /orders/:id/refunded` with `{ "value": true | false }` (`true` only for an open return)
- `POST /orders/:id/resolved` with `{ "value": true | false }` (`true` only for an order marked "Nein")
- `GET /healthz` returns 200 when the DB is reachable and the last run could read every folder and reach the LLM (503 otherwise)
- `POST /status/retry` queues all failed mails again

### Decisions where the spec left room

- **Merchant matching** uses the shop's domain (reduced to the registrable part, e.g. `shop.example.co.uk` → `example.co.uk`) **or** its normalized name (lowercase, legal suffixes like "GmbH" removed). So a mail with a domain and one without still meet. Tracking numbers are an extra matching key between order number and the date/amount fallback.
- **Reseller platforms:** platforms like Digistore24 send mails for many small shops, so the same order arrives under two merchant names. A distinctive order number (at least 6 characters mixing letters and digits, or at least 10 digits) is therefore matched across merchant names, as long as the amounts don't contradict each other and exactly one order fits. Short numbers like `3318` still need the merchant to match.
- **Mails without any number:** some shops send two mails within minutes for one order (a plain and a styled confirmation), neither with an order number. Mails of the same merchant without order and tracking number are merged if they arrive within 60 minutes, their amounts and order dates don't contradict each other, and exactly one order fits.
- **Expected delivery date:** the newest value wins, because a shipping notice usually knows better than the order confirmation. All other order fields are only filled when still empty, and user-set fields are never touched.
- **Orphans:** an order counts as proven by an order confirmation or a payment receipt. Invoices, shipping notices, returns or refunds without one create an order marked "Keine Bestellbestätigung gefunden". Answering "Ja" to "Habe ich das bestellt?" settles it.
- **Settling red warnings:** "Ist das Geld zurück?" ends a return when no refund mail comes; another return opens it again. "Ist das geklärt?" takes an order marked "Nein" out of the warnings. Any later mail for it opens it again, except a refund or cancellation.
- **Returns:** once a return has started, shipping and delivery notices are taken to be about the returned parcel and don't change the status. Suspicious mails don't change it either until the user confirms the order, and a suspicious refund mail never does.
- **Clearing a suspicion:** "Ja" also removes the suspicious warning; undoing the answer brings it back. The reasons stay visible in the order's history. If another suspicious mail for the same order is processed later, the order warns again and the question is open again.
- **Warnings tab:** the spec lists all five warning conditions there. After a backfill, however, most older orders are "overdue" (many shops never send a delivery mail) or lack their order confirmation (it was older than the lookback), and a real fraud warning would drown among them. So the warnings tab and the banner show only the red conditions (suspicious, disputed, refund missing). The amber ones are listed in the "Zu prüfen" tab, in their own section below the red ones.
- **Dates:** an order without an order date shows and sorts by the date of its earliest mail, not by the time the app processed it, so a backfill does not put everything under the current month.
- **What counts as suspicious:** only fraud that is about money or an order (fake invoices, payment demands, impersonated brands, phishing links, dangerous attachments). Only stage 2 decides, because it sees the whole mail; stage 1 sees only the start and merely routes a mail to stage 2. Dubious products, pushy advertising, server spam tags like `***SPAM***`, pending payments, purchase on invoice, payment services and platform checkout domains are explicitly not reasons. A suspicious mail without order number, amount and tracking number creates no order card: in practice these are advertising mails, and an empty card only adds noise.
- **Stage 2 may overrule stage 1:** if extraction decides a classified mail is irrelevant after all, it is dropped. A mail from the manual folder is always kept, and stored as an invoice if the LLM finds nothing better.
- **Mail date:** the mail's own `Date` header is used, so a mail moved into the manual folder keeps its real date. The server's arrival time is used instead if the header is missing or lies in the future.
- **Alerts on backfill:** suspicious mails older than 14 days, for example found during the initial backfill, are shown in the UI but do not trigger an alert e-mail, to avoid a flood of old warnings. Refund warnings are sent once per order. Alerts are only queued while SMTP is configured.
- **Overdue:** this warning is not shown for orders with an open suspicion or marked "Nein".
- **UIDVALIDITY change:** the folder is rescanned within `INITIAL_LOOKBACK_DAYS`, and Message-ID deduplication prevents duplicates. With `0`, scanning continues from the current end of the folder.
- **Size limits:** at most 3 PDFs of up to 5 MB each are passed to stage 2, together with at most 30,000 characters of text. Links and images are stripped from HTML before anything is sent to the LLM.
- **Alert safety:** alert mails are plain text. URL-looking strings are removed from subject, reasons and summary, and sender addresses are "defanged" (`evil[.]example`) so mail programs don't turn them into links. The only link an alert can contain is your own webmail link from `WEBMAIL_URL_TEMPLATE`.

## Development

Requirements: Node.js 22+.

```bash
npm ci
cp .env.example .env          # and fill in, then export the variables, e.g.:
set -a; . ./.env; set +a
DATA_DIR=./data npm run dev   # runs src/index.ts with auto-reload
npm test                      # vitest
npm run typecheck
npm run build && npm start    # production build in dist/
```

Project layout:

```
src/
├── config.ts        env + _FILE loading, zod validation
├── db/              connection, migrations/*.sql
├── imap/            folder sync, state tracking, read-only fetching
├── mail/            MIME parsing, HTML → text
├── llm/             provider interface, providers/*, prompts/*, schemas
├── pipeline/        classify/extract per mail, merge, status & warnings, run
├── alerts/          SMTP sender, plain-text templates
├── web/             server, views (Eta), static (css, minimal js)
├── i18n/            de.json, en.json
├── scheduler.ts
└── index.ts
test/                vitest; fixtures/ with anonymized sample mails (.eml)
```

Tests use anonymized fixture mails and a mocked LLM; they never call a real provider.

## Specification

The project was built from the implementation brief in [`what-i-ordered-spec.md`](what-i-ordered-spec.md). It describes goals, architecture, data model, UI rules and acceptance criteria, and is a good starting point if you want to rebuild or extend the app.

## Contributing

Issues and pull requests are welcome. Please:

- keep the UI accessible (large text, contrast, ≥ 48 px targets, no color-only signals) and usable without JavaScript
- add or update tests for behavior changes (`npm test` must pass)
- **never commit real mails**, `.env` files, databases or secrets; fixtures must be fully anonymized
- use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:` …)

## License

[MIT](LICENSE) © 2026 Florian Wilhelm

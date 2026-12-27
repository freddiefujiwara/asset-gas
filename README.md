# asset-gas Technical Specification (Very Detailed)

This document is a full technical specification for this repository.
It is written in very simple English.
The goal is: a new engineer can understand the full behavior without reading the source code.

---

## 1. Project Overview

### 1.1 Background

This project is a **Google Apps Script Web API**.
It reads data files from one Google Drive folder and returns one JSON response.

The data source has 2 file families:

1. **CSV files** (general portfolio and liability data)
2. **XML files** named like `mfcf.YYYYMM.xml` (cash-flow / transaction feed in RSS-style XML)

The API is published as a Google Apps Script Web App.
Consumers can call it with HTTP `GET`.

### 1.2 Purpose

The purpose is to provide a single endpoint that:

- converts many CSV files to JSON arrays,
- applies file-specific cleanup / normalization rules,
- parses XML transaction files into normalized objects,
- and can return cached data for fast response.

### 1.3 Problems Solved

This project solves these practical problems:

- **Data format fragmentation**: source files are split across many CSV and XML files.
- **Raw data noise**: some CSV fields are temporary/internal and should be removed.
- **Inconsistent naming**: e.g., one file has `y` but consumers want `amount_yen`.
- **Date inconsistency in XML feed**: transaction date can appear in title, description, or pubDate.
- **Performance pressure**: reading many Drive files on every request is expensive.
- **Access control requirement**: API should only allow specific Google accounts.

---

## 2. System Architecture

### 2.1 Runtime

- Platform: **Google Apps Script** (`V8` runtime)
- API style: single `doGet(e)` entrypoint
- Transport: HTTPS GET (Web App URL)
- Response format: JSON text response with JSON MIME type

### 2.2 Main Components

1. **HTTP Handler**
   - `doGet(e)` routes incoming GET requests.
2. **Authentication Layer**
   - Verifies the Google ID token locally as an RS256 JWT against Google's published signing keys.
   - Checks issuer, audience, expiry, email verification, and allow-list membership.
3. **CSV Pipeline**
   - Reads all CSV files in target folder.
   - Parses CSV rows.
   - Applies rule-based field cleanup per file type.
4. **XML Pipeline**
   - Finds `mfcf.YYYYMM.xml` files.
   - Sorts by month descending.
   - Parses RSS items to normalized transaction objects.
5. **Cache Layer**
   - Uses script cache for full API payload pieces.
   - Supports pre-warming by special function parameter.
6. **Build/Deploy Tooling**
   - Node.js script strips `export` statements for Apps Script deployment.
   - `clasp` push-based deployment flow.

### 2.3 Data Flow (Normal Request)

1. Client sends `GET /exec`.
2. The caller's credential is verified (Google ID token, owner session token, or share token).
3. If no functional query params (except optional `id_token`):
   - Try to load full response from cache keys.
   - If cache incomplete/invalid, load live data from Drive.
4. Return JSON object with:
   - each CSV file as one key, and
   - `mfcf` key containing merged XML entries.

---

## 3. API Specification

## 3.1 Endpoint

- Method: `GET`
- Path: `/exec`
- Host: deployed Google Apps Script Web App URL

(An OpenAPI document exists in `openapi.yaml`.)

## 3.2 Query Parameters

- `f` (optional)
  - Supported value: `preCacheAll`
  - If set, API runs cache pre-warm logic and returns status.
- `id_token` (optional in query)
  - Google ID token.
  - Can also be provided in `Authorization: Bearer <token>` header.

## 3.3 Authentication Behavior

By default, authentication is **required**.

There is no bypass: every request must present a verified Google ID token, a valid owner session token, or a valid share token.

When required, token verification must pass all checks:

1. token exists and is a three-part RS256 JWT with a `kid`
2. `GOOGLE_OAUTH_CLIENT_ID` script property exists
3. `iss` is `accounts.google.com` or `https://accounts.google.com`
4. `aud` equals configured OAuth client ID
5. `exp` is in the future (60-second clock skew), `nbf`/`iat` are not
   implausibly in the future
6. `email_verified` is true
7. email exists and is in comma-separated allow-list from `AVAILABLE_GMAILS`
8. the RS256 signature verifies against Google's signing key for the
   token's `kid` (see 11.2)

## 3.4 Response Patterns

### A) Default data fetch (no functional params)

Response is a JSON object:

- CSV file data: dynamic keys based on CSV filename (without `.csv`)
- `mfcf`: array of normalized XML transaction objects

### B) Cache warm request (`f=preCacheAll`)

Returns:

```json
{
  "status": true,
  "cachedKeys": ["0", "mfcf", "mfcf.202602", "mfcf.202601"]
}
```

(Example keys. Actual month keys depend on existing files.)

### C) Other query params

Returns:

```json
{ "status": true }
```

### D) Auth / verification failure

Returns JSON error object:

```json
{ "status": 401, "error": "<message>" }
```

Special case:

- if error message is exactly `forbidden email`, status is `403`.

---

## 4. Detailed Functional Specification

## 4.1 File Discovery

### 4.1.1 CSV files

- Folder is identified by a fixed folder ID constant.
- Only files with CSV MIME type are iterated.
- File basename without `.csv` becomes output key.

### 4.1.2 XML files

- All files in folder are scanned.
- Only names matching `^mfcf\.(\d{6})\.xml$` are accepted.
- Captured `YYYYMM` is used for sorting and cache key naming.
- Files are processed newest month first (`YYYYMM` descending numeric order).

## 4.2 CSV Parsing and Mapping

Input: raw CSV text.

Process:

1. Parse with `Utilities.parseCsv`.
2. If row count < 2, return empty array.
3. First row = headers.
4. For each next row, map `headers[i] -> row[i]`.

Output: array of plain objects.

Notes:

- Values are strings as returned by CSV parser.
- Missing cells map to `undefined`.
- Extra cells beyond headers are ignored.

## 4.3 CSV Formatting Rules

Rules are selected by output key (`typeName` from filename).
Exactly one first-matching rule is applied.
If no rule matches, data is returned unchanged (cloned object per row).

### Rule group 1

Match: `breakdown-liability` or `breakdown`

Remove fields:

- `timestamp`
- `amount_text_num`
- `percentage_text_num`

### Rule group 2

Match: key starts with `details__liability`

Remove fields:

- `timestamp`
- `detail_id`
- `table_index`
- `残高_yen`

### Rule group 3

Match: `total-liability`

Remove fields:

- `timestamp`
- `total_text_num`

### Rule group 4

Match: `assetClassRatio`

Remove fields:

- `timestamp`

Transform:

- if field `y` exists, rename it to `amount_yen`

### Rule group 5

Match: key starts with `details__portfolio`

Remove fields:

- `timestamp`
- `detail_id`
- `table_index`

## 4.4 XML Parsing (mfcf)

Each XML file is expected to be RSS 2.0 style:

- `<rss><channel><item>...</item></channel></rss>`

Each `<item>` produces one output object:

- `date` (normalized `YYYY-MM-DD` or empty string)
- `amount` (integer, yen sign/comma removed)
- `currency` (always `JPY`)
- `name` (derived from title)
- `category` (from description segment)
- `is_transfer` (boolean, default false)

### 4.4.1 Amount and Name extraction

Expected title pattern example:

- `02/12(木) -¥3,000 DF.トウキユウカ-ド`

Regex extracts:

- amount text: `-¥3,000`
- name: `DF.トウキユウカ-ド`

If regex does not match:

- amount defaults to 0
- name becomes full title text

### 4.4.2 Category and Transfer extraction

From description text, parser attempts:

- `category: ... is_transfer:` block for category
- `is_transfer: true|false` for transfer flag

Fallbacks:

- category: empty string
- is_transfer: `false`

### 4.4.3 Date selection priority

Date candidate is selected in this order:

1. `pubDate` if it already has explicit year (`YYYY/MM/DD` or `YYYY-MM-DD`)
2. `date:` token found in description
3. date-like prefix in title
4. raw `pubDate` as last fallback

Then normalized by formatter.

### 4.4.4 Date normalization rules

Given chosen date text and file month tag (`YYYYMM`):

1. If explicit `YYYY/MM/DD` or `YYYY-MM-DD` exists, keep that year.
2. Else if `MM/DD` style and no year:
   - use year extracted from file tag (`YYYYMM` -> `YYYY`),
   - if missing, use current system year.
3. Else try `new Date(text)` parse.
4. If invalid parse, return empty string.

All successful outputs are returned as `YYYY-MM-DD`.

## 4.5 Cache Design

Script cache keys:

- `0`: all CSV object data
- `mfcf`: JSON array of month keys (e.g., `mfcf.202602`)
- `mfcf.<YYYYMM>`: XML entries for each month file

TTL:

- `21600` seconds (6 hours)

### 4.5.1 Pre-cache behavior (`preCacheAll`)

- The rebuild stops starting new work after 300 seconds. It can publish an already prepared result until 330 seconds, with the rest reserved for in-flight calls and cleanup.
- Both response scopes require a complete CSV and XML read, including the inputs for historical totals. Publish recent first, then full, as independently complete JSON responses. Each scope switches to new cache chunks only after they have been written and keeps a Drive copy for cold-cache requests.
- Publish the complete part caches in a batch when they fit Script Cache limits. An interrupted source scan never replaces existing data with partial results. If work is deferred, `preCacheAll` returns `{ status: false, deferred: true, cachedKeys: [...] }`, leaves the warm timestamp unchanged, and lets the next eligible run retry.

### 4.5.2 Read path cache behavior

The default path tries assembled cache, then the part caches, then the last-good Drive copy. Only if all are unavailable does it read the live source files. `NO_CACHE=true` bypasses the caches and reads the live files directly.

---

## 5. Exception Handling and Edge Cases

## 5.1 HTTP-level failures

`doGet` wraps entire flow in try/catch.

- Any thrown error returns JSON error payload.
- Status code is represented in JSON body (`401` or `403`), not as HTTP status setting.

## 5.2 Authentication edge cases

- Missing token -> `missing id token`
- Missing OAuth client ID property -> `missing GOOGLE_OAUTH_CLIENT_ID`
- Malformed token, bad signature, or unknown signing key -> `token verification failed`
- Invalid issuer/audience/expiry/email checks -> specific messages
- Email not in allow list -> `forbidden email` (mapped to status 403)

## 5.3 Cache edge cases

- Cache service unavailable: helper returns `null`, flow falls back to live data.
- Corrupt JSON in cache: parsing exceptions are swallowed and live load is used.
- Missing one monthly key: full cache is considered incomplete.

## 5.4 CSV edge cases

- Header-only or empty CSV -> empty array.
- Unknown filename type -> no formatting rule; row objects returned as-is.
- Input not array in formatter -> returned unchanged.

## 5.5 XML edge cases

- Non-matching filenames ignored.
- File read or parse failure per month -> month contributes empty list, processing continues.
- Missing `<channel>` -> empty list.
- Missing fields in `<item>` -> safe defaults.
- Unparseable date -> empty date string.

---

## 6. Algorithm Explanation (Step-by-Step)

## 6.1 Main Request Algorithm (`doGet`)

1. Read query params from event.
2. If `f=preCacheAll`, execute cache warm and return.
3. Perform token verification pipeline.
4. If request has no functional params:
   1. Try full cache hydration.
   2. If success, return cached merged object.
   3. Else read live CSV+XML and return.
5. For non-empty unrelated params, return `{status:true}`.
6. On any error, map to 401/403 JSON error.

Time complexity (default, live path):

- `O(C + X + R)` roughly, where
  - `C` = number of CSV files + rows processed,
  - `X` = number of XML files,
  - `R` = total XML items.

Cache-hit path is lower and mostly linear to total cached month entries.

## 6.2 XML Date Resolution Algorithm

For each XML item:

1. Build candidate from pubDate/description/title by priority.
2. Normalize by explicit-year rule.
3. If only MM/DD, inject file year.
4. Else use JS Date parse.
5. If parse fails, return empty.

This deterministic priority reduces wrong-year errors in month exports.

## 6.3 CSV Formatting Algorithm

For each data row object:

1. Clone object.
2. Find first matching formatting rule by type name.
3. Remove listed keys.
4. Apply optional transform (e.g., `y -> amount_yen`).
5. Return transformed clone.

Time complexity:

- Let `n` = rows, `k` = rule count.
- Rule selection is O(k) per file; row transform is O(n * removed_keys).
- With fixed small `k`, effectively linear in row count.

---

## 7. Data Structures

## 7.1 Core Response Structure

Top-level JSON object:

```json
{
  "<csv_type_name>": [
    { "columnA": "...", "columnB": "..." }
  ],
  "mfcf": [
    {
      "date": "2026-02-12",
      "amount": -3000,
      "currency": "JPY",
      "name": "DF.トウキユウカ-ド",
      "category": "現金・カード/カード引き落とし",
      "is_transfer": false
    }
  ]
}
```

`<csv_type_name>` is dynamic from filename.

## 7.2 Internal Entry Models

### CSV temporary entry

```ts
{
  typeName: string,
  data: Array<Record<string, string | undefined>>
}
```

### XML monthly cache entry

```ts
{
  key: string,           // e.g., mfcf.202602
  entries: MfcfEntry[]
}
```

### MfcfEntry

```ts
{
  date: string,
  amount: number,
  currency: 'JPY',
  name: string,
  category: string,
  is_transfer: boolean
}
```

## 7.3 Persistent/External Data Storage

There is no database in this repo.
External stores are:

1. Google Drive folder files (source of truth)
2. Apps Script Script Cache (ephemeral cache)
3. Apps Script Script Properties (config/env-like values)

---

## 8. Technology Choices and Rationale

## 8.1 Google Apps Script

Why chosen:

- Native integration with Google Drive APIs.
- Easy web app publishing.
- Good fit for lightweight internal API automation.

Trade-off:

- Runtime/platform limits compared to full server frameworks.

## 8.2 Plain JavaScript (ES modules in source)

Why chosen:

- Simple codebase.
- Easy unit testing in Node-like environment.
- Build step strips `export` for Apps Script compatibility.

## 8.3 Vitest for tests

Why chosen:

- Fast test runner.
- Good mocking for Apps Script globals (`DriveApp`, `CacheService`, etc.).
- Coverage support integrated.

## 8.4 OpenAPI document

Why chosen:

- Gives machine-readable contract for consumers.
- Helps client developers understand endpoint/query/response schema.

## 8.5 Cache strategy

Why chosen:

- Reduces repeated Drive reads.
- Keeps response latency lower.
- Month-split cache for XML allows controlled memory usage and rebuild behavior.

---

## 9. Configuration Specification

Configuration is read from **Script Properties** (Apps Script).

Required properties:

- `GOOGLE_OAUTH_CLIENT_ID`
  - expected audience value for ID token verification.
- `AVAILABLE_GMAILS`
  - comma-separated allowed emails.
  - comparison is lowercased and trimmed.

Optional properties:

- `GOOGLE_JWKS_JSON`
  - cached Google signing keys (JWKS JSON) for local ID-token
    verification; written automatically on key rotation, may be
    seeded by hand.
- `NO_CACHE`
  - `true` bypasses cache reads in `doGet` and always loads from Drive.
  - any other value keeps normal cache-read behavior.

Hard-coded constants in code:

- `FOLDER_ID`: target Google Drive folder ID.
- `MAX_CACHE_DURATION_SECONDS`: 21600 (6h).

---

## 10. Setup, Build, Test, Deploy

## 10.1 Prerequisites

- Node.js + npm
- Google Apps Script project linked with `clasp`
- Access to target Google Drive folder

## 10.2 Local Setup

```bash
npm install
```

## 10.3 Test

```bash
npm test
```

Runs Vitest with V8 coverage on `src/**/*.js`.

## 10.4 Build

```bash
npm run build
```

Build behavior:

1. reads `src/Code.js`
2. removes `export` statements
3. writes `dist/Code.gs`
4. copies `appsscript.json` to `dist/appsscript.json`

## 10.5 Deploy

```bash
npm run deploy
```

Deploy script runs build then:

```bash
clasp push --force
```

Important scope-update note:

If you changed `oauthScopes` in `appsscript.json`, pushing code is not enough for existing deployment.
After deploy, create new version and redeploy that version/deployment ID.
Then re-authorize with deploying account (because executeAs is USER_DEPLOYING).

## 10.6 Manifest Details

`appsscript.json` currently sets:

- timezone: `Asia/Tokyo`
- runtime: `V8`
- exception logging: `STACKDRIVER`
- scopes:
  - drive.readonly
  - drive
  - script.external_request
- webapp:
  - executeAs: `USER_DEPLOYING`
  - access: `ANYONE_ANONYMOUS`

---

## 11. Security Model

## 11.1 Access level

Web App access is `ANYONE_ANONYMOUS`, and the application-level auth gate is inside `doGet`.
So practical access is controlled by ID token + allow list.

## 11.2 Token verification

The ID token is verified locally as an RS256 JWT against Google's published signing keys: the `GOOGLE_JWKS_JSON` script property first, then an embedded public-key snapshot. UrlFetch is spent only when a token arrives with an unknown `kid` (key rotation), to fetch `https://www.googleapis.com/oauth2/v3/certs` once and cache it in `GOOGLE_JWKS_JSON`; if that fetch fails, verification fails closed. There is no tokeninfo call, so sign-in keeps working while the UrlFetch quota is exhausted.
The external request scope is still required for the Drive CSV
exports and the occasional JWKS fetch.

---

## 12. Testing Strategy and Coverage Intent

The repository includes unit tests for:

- CSV parsing and formatting behavior
- endpoint route behavior and auth outcomes
- cache behavior paths
- XML parsing, ordering, and date handling
- build script behavior

Goal of tests:

- preserve stable JSON contracts,
- detect regressions in parsing logic,
- validate tricky edge cases (MM/DD with file-year injection, etc.).

---

## 13. Operational Notes

- Cache TTL is 6 hours, but manual warm-up exists via `f=preCacheAll`.
- If cache contents are inconsistent, service safely rebuilds from live files.
- XML parse failure in one file does not stop other files.
- Error information is included in JSON body for troubleshooting.

---

## 14. Known Constraints

- Source folder ID is hardcoded in code (not property-based yet).
- API response includes all CSV files; no selective query by file type.
- HTTP response code is not explicitly set to 401/403, only JSON payload shows status.
- XML parsing is regex-based and depends on expected text patterns.

---

## 15. Suggested Future Improvements (Optional)

- Move `FOLDER_ID` to Script Properties.
- Return actual HTTP status code with body status for better API semantics.
- Add schema validation for CSV headers by file type.
- Add optional query filters (e.g., only one dataset).
- Add structured logging with correlation IDs.

---

## 16. Quick Reference

- Entry point: `doGet(e)`
- Cache warm: `GET /exec?f=preCacheAll`
- Auth token:
  - Header: `Authorization: Bearer <id_token>`
  - or query: `id_token=<id_token>`
- Main output: merged CSV datasets + `mfcf` transactions


---

## 17. Monthly Snapshots

### 17.1 Purpose

The API normally returns only the current figures, so clients cannot
show how the household position moved since the end of last month.
A monthly snapshot records the headline figures as one CSV row per
month.

### 17.2 Storage

- File: `snapshots.csv` in the same data folder as the other CSVs.
- Because it is a CSV in the data folder, the generic CSV pipeline
  returns it in the API response under the `snapshots` key (values are
  strings, like all CSV data in this API). No response plumbing or
  cache change is needed; the rows join the normal 6-hour cache.
- Columns:
  - `month`: `YYYY-MM` the row describes (figures as of that month's end)
  - `total_assets`: sum of the `breakdown` rows' `amount_yen`
  - `total_liabilities`: `total-liability` total (`total_yen`)
  - `net_assets`: `total_assets - total_liabilities`
  - `cash`: the `預金・現金` breakdown row
  - `risk_assets`: categories starting with `株式` (e.g. `株式(現物)`)
    plus the `投資信託`, `年金` and `暗号資産` breakdown rows.
    Category matching uses the names Money Forward writes into
    `breakdown.csv`, not the labels the client displays
  - `living_cost_12m_avg`: average monthly living cost (fixed +
    variable expenses) over the trailing 12 months ending at `month`
  - `income_12m_avg`: average monthly income over the same window
- The averages use the same expense classification rules as the
  client (freddiefujiwara/asset, `src/domain/cashFlow`), and the
  divisor is the number of months that have non-transfer entries in
  the window.
- Rows are upserted by month and kept sorted: re-running for an
  existing month replaces its row instead of duplicating it. This
  makes it safe to create a provisional row mid-month and let the
  monthly run refresh it with month-end data.

### 17.3 Entry points

- `createMonthlySnapshot()`: trigger handler. Records the previous
  month's row from the current data files. Intended to run on the 1st
  of each month, after the source data files have been refreshed.
- `createSnapshotForMonth(monthKey)`: manual creation for a specific
  month (`YYYY-MM` or `YYYYMM`). With no argument it targets the
  current month.
- `installMonthlySnapshotTrigger()`: one-time setup. Run it once from
  the Apps Script editor to install the monthly time-driven trigger
  (1st of each month, 07:00-08:00, project time zone). It removes
  existing triggers for the same handler first. Trigger installation
  cannot be done by clasp push, so this manual step is required once
  per project (production; the staging project does not need it).

## Staging environment

A separate staging deployment of this script can be pointed at dummy
data by setting script properties on the staging project:

- `DATA_FOLDER_ID`: Drive folder holding the staging CSV/XML data files
  and the staging share-session file. When unset, the built-in
  production folder is used and behavior is identical to production.
- `AVAILABLE_GMAILS` / `GOOGLE_OAUTH_CLIENT_ID`: same as production
  (the owner's account and the shared OAuth client).

The staging project has no triggers; it only serves requests.

## 18. Dashboard RSS

### 18.1 Purpose

The /asset top page (dashboard) is also published as an RSS 2.0
feed so it can be read in /reader, mirroring the /social
performance highlights feed (`action=perf_rss` in social-gas).

- Endpoint: `GET /exec?action=dashboard_rss&token=<redacted>
- One item per day, for the 06:20 (Asia/Tokyo) delivery slot:
  a request at or after 06:20 JST returns today's item; before
  06:20 it returns yesterday's (today's is not generated yet).
  /reader polls hourly, so the item is picked up the same
  morning.
- The item is computed on the fly from the same payload the
  JSON API serves (the aggregated cache when warm, live Drive
  reads otherwise). Nothing is stored for the feed.
- Title: `M月D日 資産ダッシュボード`. The guid is
  `asset-dashboard-YYYY-MM-DD` (the slot's JST date), stable
  across fetches, so re-fetching never duplicates an item.
  pubDate is the slot instant (06:20 JST).
- The description follows the highlights format: a compact
  summary (about 110 characters), a `-------` separator, then
  the full detail lines, ending with the /asset link.

### 18.2 Contents

All five home blocks, with the same values and wording as the
screen. The builders in `src/Code.js` (the `dashboard*`
functions) are ports of the front end's home view models
(`freddiefujiwara/asset`: `domain/home/*`, `domain/cashFlow/review`,
`domain/progress`) and of its FIRE engine (`domain/fire/*`,
including the pension model and the default simulator
assumptions assembled by `useFireBaseParams`), verified to
produce identical figures for identical inputs.

1. Headline: net assets versus the previous snapshot month
   (amount and %), plus the pace read from the full-FIRE
   projection delta.
2. Asset movement: the risk assets' day-over-day change
   (amount and %) and the top-3 contributing holdings, using
   only the same-day move columns of the holdings rows (never
   the cumulative 評価損益), with the coverage note when only
   some rows carry a move.
3. Attention items (at most 3, priority order): stale import,
   last month's investment below the owner's standard, living
   categories more than 10% above their 12-month average
   (each with its top-3 expenses of the month), living cost
   overall, and a large special expense.
4. The last 3 days of spending, ending at the newest
   cash-flow date, grouped by day with daily totals (the
   screen's exclusion rules: transfers, income and
   double-counted rows are out; special expenses are in).
5. Full-FIRE progress: progress rate, required assets, gap,
   and the projected reach month with its month-over-month
   delta from the snapshot trend. The section also carries the
   two ¥100M asset goals (total assets and net assets): each
   goal's progress rate and projected reach month, computed by
   `dashboardBuildAssetGoals_` (a port of the front end's
   `buildAssetGoals`) with the FIRE engine's accumulation
   phase under the same assumptions. Net assets subtract a
   liabilities projection that declines the mortgage portion
   by the monthly payment (principal-only approximation;
   other liabilities stay constant).

### 18.3 Token gate

The items carry real amounts, so the feed is token-gated by
the `DASHBOARD_RSS_TOKEN` script property and fails closed:
while the property is unset, or the token mismatches, every
request returns `{ ok: false, status: 403, error: 'invalid token' }`.
The action sits outside the session / ID-token auth in
`doGet`. The token must be set on each project (staging and
production) as a script property; /reader's feeds sheet holds
the matching tokenized URL. The token value itself is never
written to this repository.

## 19. Cache warming endpoint

- Endpoint: `GET /exec?action=warm_cache&token=<redacted>
- Runs `preCacheAll()` and returns its result as JSON
  (`{ status: true, cachedKeys: [...] }`), rebuilding the
  aggregated cache from Drive.
- The home server's data-refresh job (`playwright-mf.sh`,
  daily 06:10) calls it right after exporting fresh data
  files, so the first reader of the day never pays the
  rebuild. The job holds no user session, so the endpoint
  sits outside the session / ID-token auth in `doGet` —
  unlike `f=preCacheAll`, which stays behind that auth.
- It is token-gated by the `WARM_CACHE_TOKEN` script
  property and fails closed, in the same style as the
  dashboard RSS gate: while the property is unset, or the
  token is missing or mismatches, every request returns
  `{ ok: false, status: 403, error: 'invalid token' }`.
  The token must be set on each project (staging and
  production) as a script property; its value is never
  written to this repository.

## 19.1 UrlFetch consumption counts

- Endpoint: `GET /exec?action=urlfetch_stats&token=<URLFETCH_STATS_TOKEN>`
  returns `{ ok: true, counts }` (daily UrlFetch counts, Pacific
  Time, last 14 days).
- It is token-gated by the dedicated stats-only
  `URLFETCH_STATS_TOKEN` script property and fails closed while
  unset, in the same style as the dashboard RSS / warm_cache
  gates, so a collector needs no live owner session. Owner
  authentication (session / ID token) also works; share tokens
  do not, and the stats token opens nothing else. The token
  must be set on each project (staging and production) as a
  script property; its value is never written to this
  repository.

## 20. Region weights (look-through allocation)

The front end's "effective regional allocation" pie splits
index funds into region buckets instead of one opaque
"global" block. The split ratios ("weights") are owned here:

- The source of truth is `region-weights.csv` in the data
  folder, with columns `weight_set,bucket,weight,effective_date`
  (weight sets: `acwi`, `acwi_ex_japan`, `developed`,
  `emerging`; buckets:
  `japan`, `us`, `developed_other`, `emerging`, `other`).
- Every data payload gains a structured `weights` key
  (reshaped from the CSV rows by `buildRegionWeights_`).
  When the CSV is missing or unparsable, an embedded seed is
  served instead, so the key is always present. The seed was
  derived from the official MSCI ACWI and MSCI World
  factsheets as of 2026-10-30 (ACWI: US 64.63%, Japan 5.08%;
  emerging share 11.19% implied by the two factsheets).
- `updateRegionWeights` (monthly batch) refreshes the CSV
  from the official MSCI ACWI and MSCI World factsheet PDFs.
  (The first version fetched the iShares MSCI ACWI ETF
  holdings CSV, but iShares retired that endpoint in a site
  redesign, so the source moved to the factsheets — the same
  publications the seed was derived from.) A factsheet only
  lists the top country weights, so the buckets are derived:
  the ACWI sheet gives the US and Japan weights directly,
  the developed share is the ratio of the two sheets' Japan
  weights (World is developed only), the emerging share is
  the remainder, and the `developed` set drops Japan and the
  emerging share from the ACWI set and renormalizes the rest
  to 100. The `acwi_ex_japan` set (for all-country funds that
  exclude Japan) drops only Japan from the ACWI set and
  renormalizes the rest to 100. PDF text is extracted through the Drive
  conversion (upload with a Google Docs target mime type via
  the Drive REST API, export as text, trash the temporary
  file). Everything is validated before anything is
  written: the two sheets must share an "as of" date, every
  value and derived share must land in its plausible range,
  a factsheet older than the weights on file never
  overwrites them, and each stored set is normalized to sum
  to exactly 100. On any failure the current CSV is kept
  untouched and the run reports
  `{ updated: false, reason: ... }`.
- One-time setup per project, from the Apps Script editor:
  run `ensureRegionWeightsFile()` to create the CSV from the
  seed, and `installRegionWeightsTrigger()` to install the
  monthly trigger (2nd of each month, 07:00-08:00 JST).
  Merges and CI deploys create neither the file nor the
  trigger.
- Because the aggregated cache stores the raw CSV rows, a
  weights refresh becomes visible after the next cache
  warm-up (`warm_cache`, daily) or cache TTL expiry.

## 21. StatusBoard summary endpoint

- Endpoint: `GET /exec?action=statusboard_summary&token=<redacted>`
- Returns a read-only headline for the StatusBoard widget:
  `{ ok: true, netAssets, delta, deltaPercent, asOf }`.
  `netAssets` is the current net worth (the `breakdown`
  total minus the `total-liability` figure, the same value
  the dashboard shows). There is no daily net-assets
  history in the data, so `delta` is the day-over-day move
  the stock and fund holdings rows themselves carry (the
  same aggregation as the dashboard's asset-movement block;
  cash, pension and liability moves are not included), and
  `deltaPercent` uses the same definition as the /asset
  balance sheet's 前日比合計 rate: the move as a percentage
  of the previous day's risk-asset valuation total (the
  current stocks + funds + pensions valuation plus crypto
  balances, minus the move), rounded to two decimals. When no holding row carries a
  same-day move, `delta` and `deltaPercent` are `null`.
  `asOf` is the time the summary was computed, as ISO 8601
  with a `+09:00` offset.
- The data comes from this project's own data folder only,
  via the aggregated CSV cache when warm and live Drive
  reads otherwise (the same source as `action=treemap_url`).
- It is token-gated by the `STATUSBOARD_TOKEN` script
  property and fails closed, in the same style as the
  dashboard RSS gate: while the property is unset, or the
  token is missing or mismatches, every request returns
  `{ ok: false }` and nothing else. Session and share
  tokens are not accepted. The token must be set on each
  project (staging and production) as a script property;
  its value is never written to this repository.

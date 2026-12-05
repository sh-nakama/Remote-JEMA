# Gotchas — read before touching these areas

Running list of traps in this codebase. Each entry is a rule to follow or a sharp edge to
respect, distilled from the 2026-07 full review (`docs/review/2026-07-16-codebase-review.md`)
and subsequent fix work. **Add new entries as you find them; delete entries that stop being
true.** Items tagged `(open — P2/P3/P4)` are known debt from the review's action plan, not yet
fixed.

## Time & dates

- **Data is JST; CI runs in UTC.** The daily cron fires at 20:30 UTC = 05:30 JST *next day*, so
  `date.today()` is guaranteed to lag the JST calendar date during every run. Use
  `repower.timeutil.today_jst()/yesterday_jst()` for anything that decides "current"
  month/year/fiscal-year or filters future-vs-past. The only remaining `date.today()` is
  `scrapers/fuels_futures.py`, deliberately: yfinance's `end` is exclusive, and the JST date
  would pull in the unfinished US session.
- **Japanese fiscal year starts in April** — EPRX files are per-JFY (`_current_jfy()`); a JFY
  boundary crossed near the UTC/JST gap delays picking up the new year's ZIP by one run.
- `NewsItem.published_at` (DateTime column) is compared against ISO **strings** in
  `analysis/features.py` — it only works because SQLite stores datetimes as ISO text. Don't
  change the stored datetime format without fixing that filter.

## Data model & queries

- **`demand_supply_30m` holds all 9 TSO areas.** Every query against it MUST filter
  `DemandSupply30m.area == …` (or aggregate across areas deliberately). This was missed once
  (`analysis/features.py`, fixed in `608901b`) and the daily digest silently mixed areas for
  weeks. `dashboard/read.py` shows the correct pattern.
- **EPRX data lives in Parquet, not SQLite** (`eprx_balancing.parquet` / `eprx_tieline.parquet`,
  merge-dedup last-write-wins). It syncs to HF alongside the DB — a workflow that pushes the DB
  but not the parquets desyncs them. `_merge_parquet` writes a temp file and `os.replace`s it in;
  keep it that way — an in-place write that dies midway truncates the only copy, and push-hf
  uploads the wreck. Each merge reads, de-duplicates and rewrites the **whole** file, so the
  scrapers merge once per ZIP, never per CSV (per-CSV cost ~10 min a refresh). Don't batch
  wider than a ZIP either: its validators are stored when it downloads, so rows held back
  past a crash are lost until the file changes upstream.
- `db.py::_migrate_add_area_column` rebuilds the table from a **hardcoded `old_cols` list** —
  adding a column to `DemandSupply30m` requires updating that list or pre-`area` DBs silently
  drop it on migration.
- `hf_sync` keeps stable repo filenames (`repower.db`, the Parquets); a pull moves each download
  to its configured local path, so a custom `REPOWER_DB_PATH` filename round-trips.

## Scraping & HTTP

- **The TSO CSV `{V}` suffix is the OCCTO area number** (`_01` Hokkaido … `_09` Kyushu), so
  `AREA_CODE` is tried first and the descending `_12…_01` probe is the fallback for the
  **current month only** (where a renamed scheme would first show; a past month missing at its
  area code is just not hosted live — Chubu keeps two months). 404s are not cached and
  same-host requests are paced 2 s apart: probing from `_12` cost ~20 s per month per area.
- **Upserts are one `executemany` per table**, never a statement per row: JEPX's daily-changing
  year file (~10k rows into two tables) took 35 s row-by-row, 1.2 s batched.
- **An unreachable host trips the circuit breaker like a block does.** Network errors used to
  bypass it, so a TSO whose hostname stopped resolving (Tohoku's `setsuden.` subdomain, 2026-10)
  cost every probe URL its timeout, 48 URLs per refresh.
- **A 200 can be an HTML page.** During its 2026-10-21/22 maintenance Kyuden answered every CSV
  URL with a 200 お知らせ page, and the daily run cached that page's ETag as the month's;
  `fetch_csv` now rejects and `invalidate()`s any body starting with `<`. Separately, Chubu
  serves only the current and previous month live (older ones are in its yearly ZIP), so a
  `--full` re-fetch can only re-validate what upstream still serves; our DB is the history.
- **All fetches go through `scrapers/http_cache.conditional_get`** (ETag/Last-Modified persisted
  in the synced DB). If a cached 200 body turns out unparseable, you MUST call `invalidate()` —
  otherwise the bad body 304-skips forever. Existing scrapers do this; keep the pattern.
- **meti.go.jp is behind a WAF** (403/202 challenges for plain Python TLS). The
  httpx→curl_cffi Chrome-impersonation fallback is the workaround; it's duplicated in ~4 places
  (`http_cache`, `policy/pipeline._download_pdf`, `policy/scraper`, `policy/energy_board`,
  `policy/catalog`) — change all of them or centralize.
- **OCCTO discovery reads a JSON, not the index — and not the number probe.** OCCTO's committee
  index is rendered client-side (its raw HTML contains no meeting data at all, which is why
  discovery used to probe `{n}.html` one number at a time). The page's own JavaScript reads
  `/_include/json/committees-list_<slug>.json`, where `<slug>` is the last path segment of the
  committee URL; all 27 tracked committees have one. It lists every meeting with its
  `meeting_date`, so detection persists dates for free instead of leaving them to
  `backfill_dates`. Measured: ~240s → ~90s over 27 committees, 81 requests → 27, and it revived
  `margin_kentoukai` and `unyouyouryou`, which number by **fiscal year** (`26001.html` = FY2026's
  first) and so could never be found by an upward probe from 1 — both had reported `not_found`
  indefinitely. Three traps if you touch this:
  - **The endpoint is keyed by category, not committee.** `chousei_sagyoukai`'s JSON lists
    `jukyuchousei` URLs. `parse_occto_list_json` keeps only items under the committee's own path;
    anything else would invent meeting numbers its pages never had.
  - **It can under-report.** `chousei_sagyoukai` tops out at 72 under its own path while pages
    through 80 exist. `_discover_occto_json` therefore returns `None` (→ probe) whenever the JSON
    reports less than `known_latest`. This is also why the JSON is fetched with `force=True`
    rather than conditionally: a 304 carries no body, the guard could not run, and an
    under-reporting committee would report `unchanged` forever without probing — the one failure
    here that loses meetings silently. Both paths are bound by the 2s pacing floor anyway (84s vs
    52s over 27 committees), so the body is cheap insurance.
  - `probe_occto_latest` is still the fallback for all of those cases, and for OCCTO
    restructuring its site. Don't delete it — a missing JSON must cost speed, not correctness.
- Scrapers **fail soft by design**: per-URL/per-region errors are caught broadly and produce
  0 rows, not exceptions. A systematic outage looks like "0 rows upserted", not a red run —
  which is why `daily.yml` ends with `repower check-freshness` (per-source lag limits in
  `freshness.py`; exits 1 so the failure webhook fires). Kyushu/Chugoku URL patterns are
  reverse-engineered with hardcoded version suffixes and may silently go stale — the per-area
  75-day limit is what catches that. A new data source needs a row in `freshness.py` too.
- **Tohoku publishes a whole month at once, and not always within the next month.** Usually
  around the 25th, but October 2026 appeared on 2 December. Until then the URL is a plain 404,
  which logs nothing, so it reads as "0 rows" and looks like a block. With `--months-back 1` the
  daily run had stopped asking for October by the time it existed, and the then 60-day limit
  failed five daily runs. Keep the daily window at 2 or more and the per-area limit above ~65 days.
- Upserts are idempotent everywhere (`on_conflict_do_update/nothing` on the real unique
  constraints; Parquet merge-dedup for EPRX). Keep new writers idempotent — the crons re-run.
- **`allow_curl_fallback` now defaults to `True`.** It is a no-op unless the plain request
  returns 403/202 or raises, so leaving it on is free; leaving it *off* is how JEPX and EPRX
  ended up with no fallback at all. Opt out explicitly (with a comment) only if you genuinely
  want fast, unambiguous failure.
- **Cache-layer failures are typed** — `HttpCacheError` and its subclasses (`BlockedError`,
  `ChallengeNotClearedError`, `CircuitOpenError`, `UnexpectedStatusError`,
  `DeadlineExceededError`). Classify with `except`, never by string-matching a message.
  Genuine server faults (5xx surviving retry) still raise `httpx.HTTPStatusError`, which
  `jepx_spot` relies on — don't "unify" that away without checking its callers.
- **A host that blocks us repeatedly trips a per-host circuit breaker** (3 strikes, 5-minute
  cooldown). Subsequent calls raise `CircuitOpenError` *without* issuing a request. If a scrape
  reports far fewer requests than expected, check for an open circuit before suspecting the
  parser. One success closes it immediately.
- **METI's WAF is stateful, not rate-based — going slower makes it worse.** This is the single
  most counter-intuitive thing in the codebase, and it was measured, twice: at 1s spacing 4 of 43
  committees got through; after a 5-minute cooldown at 6s spacing, 1 of 12 did. Once the edge
  flags the client, waiting does not un-flag it; it clears on its own schedule. (Both those
  measurements were taken *tokenless*, so the pass rates say nothing about spacing — which is
  the point: the variable that mattered was never the interval. With a token, 16/16 at 2s.) So:
  - `_MIN_HOST_INTERVAL` (2.0s) is a **politeness** choice only. Do not "tune" it hoping to
    appease a WAF, and do not lower it below 1s (there is a test pinning that).
  - The right response to a hostile host is to **stop asking**, not to ask more gently. Hence
    `_challenge_exhausted`: the 2+50s challenge ladder is walked at most once per host per
    healthy period, not once per URL. A sweep used to burn ~165s on three committees to learn
    one fact; it now spends ~55s once and every later URL on that host gets a single
    unbacked-off attempt (which still succeeds the moment the WAF relents).
  - Any success — including a plain 200 that never touched the fallback — clears the flag via
    `_circuit_record_success`.
- **`ChallengeNotClearedError.attempts` must reflect the ladder actually walked**, not
  `len(_CHALLENGE_RETRY_DELAYS) + 1`. It is snapshotted *before* the fallback runs, because the
  fallback marks the host exhausted on its way out — asking afterwards reports 1 for everyone.
  This number is surfaced in `last_error_detail` and `policy doctor`, so a constant here makes
  the diagnostics lie.
- **`circuit_open` is collateral, not a diagnosis.** One hostile host produces one root failure
  plus ~35 short-circuited committees. `policy doctor` groups those per host and excludes them
  from the "needs attention" count (`_COLLATERAL_KINDS`) — otherwise the two committees that are
  genuinely broken are invisible among the fallout. Keep that distinction when adding kinds.
- **Detection sweeps committees in rotation** (`tracked_committees(order="rotate")`), least
  recently *succeeded* first. Fixed registry order meant the small pre-WAF budget was always
  spent on the same alphabetically-early committees, permanently starving the rest. The
  tiebreak on `last_fetch_at` matters: every committee is stamped on every pass (including
  circuit_open collateral), so without it a permanently-failing committee would hold first place
  forever and merely relocate the starvation.
- **`_pace_host` claims its slot at the *intended send time* (`now + wait`), not `now`.** That
  is what makes concurrent callers queue rather than all read the same stale timestamp and fire
  together. Preserve this if you touch the pacer — the bug it prevents is invisible in
  single-threaded tests, and `web_api` runs catch-up on a background thread.
- **Anything issuing its own requests outside `conditional_get` must still call `pace_host`.**
  The OCCTO `_exists` probes do; they run in tight loops against the most bot-sensitive hosts.
- **Fetching a *file* by hand loses the WAF clearance the index fetch just earned.** The
  curl_cffi session is cached per host precisely so a cookie bought once is replayed; a
  hand-rolled `httpx`/`curl_cffi` call opens a fresh connection and re-earns it from zero — and
  gets no challenge ladder, no pacing and no circuit breaker either. Policy PDF downloads used
  to do this, so a 202 on a PDF was a one-shot give-up while the index page beside it patiently
  retried (~half of a catch-up round's meetings lost on a bad METI day). `_download_pdf` now
  goes through `conditional_get` with `force=True` — forced because we keep no persistent copy
  of the bytes, so a 304 would leave nothing to ingest.
- **A faked `time.sleep` in tests must also advance `time.monotonic`.** Otherwise the pacer sees
  no time pass between retries and piles up waits that don't exist in production — an artefact
  of the fake, not a real regression. `_fake_curl_cffi` installs a coherent clock; reuse it.
- **The `http_cache` table is pruned by the daily run** (`repower cache prune --days 90`), since
  it is synced to HF and otherwise grows forever. Eviction is safe — a missing entry costs one
  unconditional re-fetch — and anything still being requested is re-touched every run.
  `repower cache status` reports per-host entries/last-success/failures.
- **METI's block is an AWS WAF *challenge*: no HTTP client can *solve* one, but any client can
  carry the answer.** A 202 carries `x-amzn-waf-action: challenge` and a page whose
  `challenge.js` runs a JavaScript proof-of-work to mint an `aws-waf-token` cookie. curl_cffi
  impersonates Chrome's TLS/HTTP2 fingerprint — which beats *fingerprint* rules — but has no JS
  engine, so waiting is not a strategy: `_curl_get(js_challenge=True)` makes one attempt and
  stops instead of walking the 5s+15s+30s ladder for a cookie that will never arrive.
  **The token is portable, and that is the whole game.** Measured: plain httpx carrying a
  browser-minted `aws-waf-token` fetched 20 consecutive PDFs (~40MB) at 200. So the token goes
  on the host's httpx client *before* its first request (`_expects_waf_challenge` →
  `_apply_clearance` in `_do_get`), not in response to a 202. It used to reach only the curl
  fallback's session, which meant the plain transport was refused every single time and each URL
  paid a 202 plus a fallback round trip — invisible in the logs as "METI is blocking us".
  `browser_clearance.fetch` (runs `fetch()` *inside* the page, returns base64) stays as the last
  resort for when even a fresh token is challenged.
- **A headless User-Agent gets you *blocked*, not challenged — and a block cannot be cleared.**
  Headless Chromium advertises `HeadlessChrome/<version>`; against the live host that navigation
  returns 403 with *no* `x-amzn-waf-action`, so `challenge.js` never runs and
  `browser_clearance` could never mint a token — the module silently did nothing for every
  caller. De-headlessing the UA turns the same navigation into a 202 `challenge` and the token
  appears. `_hide_headless_ua` does this over CDP (`Emulation.setUserAgentOverride`), taking the
  version from the browser's own UA so it can't drift, and setting `navigator.userAgent` as well
  as the header so the page and its requests agree. Note
  `--disable-blink-features=AutomationControlled` does **not** cover this — that hides
  `navigator.webdriver`, a different signal.
- **METI's remaining ceiling shows up as `405 Not Allowed`, and it is transient.**
  Seen twice under sustained load — on the 21st URL of a fast burst, and on directory-style index
  URLs during a full `detect` — then 200 for the same URL spaced a few seconds later, with or
  without a token. nginx's "Not Allowed" phrasing suggests a layer below CloudFront. `_do_get`
  retries a 405 like a 429/5xx, but **only for `_TRANSIENT_405_HOSTS`** (the two METI hosts),
  and `classify` reports one that outlives the retries as `server_error`, so `pipeline` treats it
  as the host's condition rather than charging the meeting's retry budget. A genuine 405 is not
  transient, so never add a host there without having watched it recover.
- **The policy workflows need `playwright install chromium`, not just the pip extra.** `pip
  install -e ".[browser]"` (and `notebooklm-py[browser]`) bring the *Python package*; the browser
  binary it drives is a separate download. Without it `browser_clearance.available()` is True but
  every launch fails, clearance degrades to `{}` — non-fatal by design — and `policy detect` /
  `policy crosscheck` see a wall of 202s that looks like METI blocking us. Both `policy.yml` and
  `policy-crosscheck.yml` now run it explicitly; any new workflow that touches meti.go.jp must
  too.
- **Minting a token must *navigate*; "already on the origin" is not "somewhere useful".**
  `_page` skipped its `goto` whenever the thread's page was already on the host's origin — and a
  page parked on a WAF **block** page satisfies that check. So one bad navigation wedged the
  thread permanently: every later `_mint` re-read cookies off the dead page, returned `{}`, and
  the process could never recover. This was invisible from the CLI (a fresh process navigates
  once and succeeds) and fatal in `web_api`'s long-lived catch-up, which is exactly where the
  symptom showed up. `_mint` now passes `revisit=True`; `fetch` deliberately does not, since it
  makes its own in-page request anyway. **When a clearance change seems not to work, check
  whether you are testing a fresh process or a server that has been up since before it.**
- **Headless browsers are per thread, and `atexit` only closes the main thread's.** A long-lived
  process that fetches on worker threads must call `browser_clearance.close()` when each thread's
  work ends — `web_api` does it after every request and every catch-up job. Otherwise each job
  orphans a Chromium + Playwright driver for the life of the server, and a later thread that
  inherits the recycled thread ident finds its profile dir (`t<ident>`) still locked.
- **METI's 403 wears METI's own "page not found" page.** The 5045-byte body titled
  「指定されたページまたはファイルは存在しません」, served from S3/CloudFront with no WAF header, is
  what a refused client gets — for URLs that exist perfectly well. Don't read that body (or a
  bare 403) as a dead link, and don't conclude "not found" from it.
- **The 202 body is empty unless you ask for HTML.** AWS WAF only serves the challenge
  interstitial to a request whose `Accept` admits `text/html`; with httpx's default `*/*` you
  get a 0-byte 202 and cannot see what you are being asked to do. `_BROWSER_HEADERS` fixes this
  — don't trim it back to a lone User-Agent.
- **The WAF escalates, and escalation outlives the burst.** Normal → challenge (202) → block
  (403), keyed on the client rather than the URL: at the 403 stage even real Chrome is refused.
  A tight burst of cache-busting requests reaches 403 in seconds and takes ~15 minutes to decay.
  Diagnose with single spaced requests, never a loop.
- **Once escalated to 403 the block is IP-wide and no client shape escapes it** — browser
  navigation, in-page `fetch()` and Playwright's request context all return the same 403. The browser
  helps at the *challenge* stage only; past that the remedy is time. But **do not read a 403 as
  proof that the address is burned**: the same address that was 403ing served 16/16 PDFs a few
  minutes later. The state flips on a scale of minutes — verify with a single spaced request
  before concluding anything.
- **"~5 requests then blocked" was an artefact of being tokenless.** That figure — which sized
  the original `_HOST_BUDGET` of 4 — was measured while nothing carried an `aws-waf-token`, the
  one condition under which METI refuses nearly everything. With the token on the httpx client,
  25 URLs at 1s spacing gave 20 × 200 and ~40MB in 29s before the 21st returned 405 (never
  identified; it may be a rate rule, in which case the ceiling moves with spacing). `_HOST_BUDGET`
  is now 16 per 5 minutes for meti.go.jp and egc.meti.go.jp — a wide margin under that observed
  cliff. Unlisted hosts are unlimited, so OCCTO and the TSO/JEPX/EPRX scrapers are untouched.
  It stays **advisory**: `budget_exhausted(url)` is consulted only by work that can be resumed —
  `detect` and the two backfills, which report the remainder as `deferred` rather than as
  failures. Indivisible work ignores it on purpose: stopping halfway through one meeting's PDFs
  would be worse than being blocked. **Note one URL used to spend two budget units**, since
  `_consume_budget` is called by both `_do_get` and `_curl_get` and the fallback ran every time —
  so a budget of 4 was really 2 URLs per window. That count is correct (both issue a real
  request); it stopped hurting because the fallback is now rare.
- **Every plain request used to open a fresh client.** `_do_get` called module-level
  `httpx.get`, so each request paid a new TLS handshake and — worse — dropped its cookie jar,
  making any clearance cookie unusable by design. `_http_client(url)` now memoises one client
  per host; keep it that way.

## The HF dataset sync (shared mutable state)

- The whole pipeline is **pull-HF → mutate → push-HF with last-write-wins and no locking**.
  The only guard is the shared GitHub Actions concurrency group — any new workflow that touches
  the dataset MUST declare `concurrency: {group: hf-dataset, cancel-in-progress: false, queue: max}`.
- **A failed pull + a successful push = dataset history clobbered with a fresh DB.** So only an
  explicit bootstrap may start from an empty DB: every HF-mutating workflow has a `bootstrap`
  boolean dispatch input (default false), its pull step uses
  `continue-on-error: ${{ inputs.bootstrap == true }}` (scheduled runs have no inputs, so they
  fail hard), and a push under `always()` must also require
  `steps.pull.outcome == 'success' || inputs.bootstrap == true` (see `policy.yml`). Don't go
  back to treating every manual dispatch as a bootstrap — that let a re-run during an HF outage
  overwrite the dataset. (`web-deploy.yml` still falls back on push/dispatch; it only affects
  the Pages build, never the dataset.)
- **`pull-hf` skips a Parquet only when the repo listing lacks it; every other download failure
  raises.** A scrape into a missing Parquet rebuilds it from the current fiscal year alone, the
  earlier years' ZIPs 304 against the ETags in the (successfully pulled) DB, and push-hf then
  uploads that fragment over the full history — permanently. Don't widen the skip back into a
  blanket `except`.
- **`push-hf` uploads a checked snapshot, never the live file, and everything in one commit.**
  SQLite's backup API copies committed pages only (safe beside a writer; opening the source also
  rolls back a hot journal left by a killed run), `PRAGMA quick_check` refuses a damaged DB before
  anything reaches the Hub, and one `create_commit` keeps the DB — which holds the ETags — from
  landing without the Parquet rows they vouch for. Don't go back to per-file `upload_file`.
- **A Parquet left out of a push is only safe on the revision it was compared with.** `push-hf`
  omits a Parquet whose sha256 matches the Hub's, and an omitted file stays in the commit's tree
  as whatever the *parent* holds. So when it omits one it pins `parent_commit` to the compared
  revision; a plain push the Hub then refuses (412: someone pushed during the upload) uploads
  every Parquet unpinned, keeping its last-write-wins, while `sync --push` just fails. Never omit
  without the pin: that pairs this DB with another run's Parquet. An unreadable Hub uploads
  everything. `huggingface_hub` also drops files matching the branch head from its commits, unpinned,
  which is why old commit titles list Parquets those commits never touched: read a file's
  `last_commit`, not the title.
- **Every push of a changed `repower.db` adds its full size to the dataset's storage.**
  `usedStorage` was exactly the sum of all 556 LFS objects in history (27.65 GB on 2026-11-02),
  so history counts in full and no chunk-level saving is credited. Identical content adds
  nothing, so skipping unchanged Parquets saves transfer, not storage. The free tier allows 100 GB of
  private storage; adding a scheduled push costs about 117 MB a run, and only
  `super_squash_history` gets it back (irreversible, and it removes the history a clobbered
  dataset would be restored from).
- **A pull replaces the DB under whoever has it open.** `db.get_engine` pools connections per
  path; on Linux they keep reading the replaced file's old inode, and on Windows
  `hf_hub_download` falls back to overwriting the file in place. `pull_db_from_hf` therefore
  calls `db.dispose_engines()` before and after downloading. That only covers this process —
  stop `web-api` (or anything else holding the DB) before a local `pull-hf`.
  `dispose_engines()` also empties `db._INITIALIZED`, so the next `init_db` re-runs `create_all`
  and the migrations on the new file. A Hub copy can predate a column the code reads
  (`policy_meeting.index_note` did), and until this every query then raised "no such column"
  until a restart. The Space calls `init_db()` right after its pull, because its cached
  `_db_session` runs it only once per process; jobs that replace the DB under `web-api`
  (`pull-hf`, `refresh-web`) are listed in `web_api._REPLACES_DB`.
- **`repower sync` (run by `web-api` on start) is the merge-aware pull; `pull-hf` stays a blind
  replace.** It reads the Hub commit + per-file LFS sha256 in one `dataset_info` call and compares
  them with `data/.hf_sync.json` (written by `pull-hf`, `push-hf` and `sync`; no stamp = hash the
  local files). A newer DB is downloaded to a temp dir, the local **user-owned** policy fields are
  re-applied (`repower/sync_merge.py`: committee `enabled`/`priority`/`archived` local-wins, local-only
  committees copied whole, raised `gen_requested`/`resummarise_requested` unless the Hub summarised
  that meeting since, `manual` tags), then it is written *into* the live DB via SQLite's backup API.
  Rules to keep:
  - **Never swap the DB by rename on Windows.** A running `web-api` holds the file open and
    `os.replace` fails; the backup API goes through SQLite's locking and open connections see the
    new pages at their next read.
  - **Only *raised* request flags travel.** The daily `detect` sets `resummarise_requested` itself,
    so a local `False` is not an edit. A new user-owned column needs adding to `sync_merge` or a
    pull silently reverts it.
  - **Local summaries the Hub lacks stop the pull (`SyncConflict`).** Merging them would also need
    the committee's synthesis state reconciled; `--discard-local` overrides (old DB kept as
    `*.presync.db`).
  - `sync --push` passes `parent_commit`, so the Hub rejects it if a cron pushed in between; plain
    `push-hf` still does not.
  - The snapshots' `manifest.json` records `data_rev` (the stamp's `data_commit`); `web-api` rebuilds
    them when it differs. A push keeps `data_commit`, so pushing alone never forces a rebuild.
- The Space pulls once per **process** (`st.cache_resource`, re-checked hourly), not once per
  visitor — it used to key the pull on `st.session_state`, so every new browser session
  re-downloaded the dataset under the sessions already reading it.

- **The Commands pane's pull/push warnings are only as good as `command_log`.** `pull-hf` and
  `push-hf` each replace a whole database, so the pane confirms them and quotes what the server
  recorded (`command_log.guards`): the successful local writes since the last pull/push (what a
  pull would discard) and how old the last pull is (what a stale push would overwrite). It only
  sees commands run *from the app* — anything typed in a terminal leaves no trace — and the 12 h
  freshness window is a heuristic, so these are warnings, not locks. Two traps:
  - **A pull launched from `web-api` replaces the DB under `web-api` itself.** The job runner
    calls `dispose_engines()` before and after a `pull-hf` subprocess; without it the server's
    pooled connections keep the old file open (Windows then overwrites in place, Linux keeps
    reading the old inode). Any new command that replaces the DB file needs the same.
  - **The command registry is checked against the real CLI, not trusted.** `repower/commands.py`
    feeds the allowlist, the pane and the guide; `tests/test_commands.py` parses every generated
    argv with Click. Typer vendors its own Click, so don't `isinstance`-check `click.Group`
    against it — walk `.commands` by duck-typing, as the test does.
  - `policy login` wraps `notebooklm login` (no terminal input; waits up to 5 min) and holds the
    single-flight job slot while it waits, so every other command 409s until it finishes. It
    refreshes the *local* session only — the cron mints its own from the
    `NOTEBOOKLM_MASTER_TOKEN_JSON` secret — and `notebooklm` refuses to log in while
    `NOTEBOOKLM_AUTH_JSON` is set.

## GitHub Actions semantics (learned the hard way)

- `steps.<id>.outcome` = result **before** `continue-on-error` masking; `conclusion` = after.
  A skipped step reports `skipped` for both. `policy.yml`'s push condition repeats its pull
  step's `inputs.bootstrap == true` test — keep the two in sync.
- A step `if:` that doesn't call a status function gets an **implicit `success()`** prepended.
  `if: failure()` fires only on real (unmasked) failures — and NOT on cancelled runs, so a
  concurrency eviction is invisible to the alert steps.
- **GitHub starts cron runs late — hours late.** `daily.yml`'s 20:30 UTC slot started between
  22:20 and 23:25 UTC throughout September 2026. Never chain workflows by clock offset:
  `web-deploy.yml` rebuilds on `workflow_run` completion of the dataset-writing workflows, and
  `policy.yml` starts it directly (its cron is only a backstop for pushes made outside Actions).
  Its `workflow_run` list
  matches workflow **names** — renaming one of them silently stops the deploy.
- Default concurrency keeps **one pending run per group** and silently cancels the rest;
  `queue: max` (up to 100, FIFO) fixes that but is invalid combined with
  `cancel-in-progress: true`.
- Failure alerting convention: last step, `if: failure()`, `::error::` + curl POST
  `{"content": …}` to `$WEBHOOK_URL` guarded by `[ -n "$WEBHOOK_URL" ]`. Every cron has one —
  new workflows should too.
- **The webhook URL is a secret: its path is the token.** Never log it. That rules out
  `str(e)` from httpx (status errors quote the full URL) and httpx's own INFO request line,
  which `cli.py` turns off. Log the status code or the exception class instead, as
  `notify/webhook.py` and `policy/digest.py` do. Actions masks the secret in CI, but local
  runs don't.
- **Never splice `workflow_dispatch` inputs into a `run:` script** — `${{ inputs.x }}` is pasted
  in before the shell parses it, so a crafted value runs as shell, and `policy.yml`'s job holds
  the NotebookLM session. Pass them through `env:` and quote the variables, as `backfill.yml`
  and `policy.yml` do.

## Exported JSON & the web frontend

- **Snapshot JSON must be strict JSON.** Browsers' `res.json()` rejects literal `NaN`/`Infinity`
  — pandas NaN leaked into the wholesale exports once and silently broke live mode for the
  affected area. `export_web._write_json` sanitizes NaN/Inf→null (`allow_nan=False` backstop);
  route any new export through it, never through a bare `json.dumps`.
- **Scraped links must be http(s) at every layer.** `urljoin` returns a `javascript:` or `data:`
  href unchanged, and material URLs end up in `window.open`. The scraper keeps only absolute
  http(s) links (`_is_web_url`), the exporter blanks anything else already in a synced DB
  (`_web_url`), and the Deep Dive's `openUrl` refuses it. Apply the same rule to any new
  scraped link that gets rendered.
- **Every screen falls back to built-in sample data (fixtures), which looks real.** When the
  export manifest can't load, `App.tsx`'s `DataUnavailable` notice says the figures are sample
  data. Below that, each fixture-backed hook (`useSystemLive`, `usePolicyMeetings`,
  `useBalancingLive`, `useTielineLive`, `useDriversLive`, `useCapacityLive`) reports `failed`
  once loading ends without usable data, and every panel it feeds appends `<SampleTag
  failed={...} />` (`lib/freshness.tsx`, the same "no data — sample shown" wording as a failed
  Market Data area); the tag renders nothing while data is live. The Policy Deep Dive has no
  fixtures, so `usePolicyLive`'s `failed` shows a notice over its empty panes instead. Wire any
  new fixture-backed panel the same way: never let a fixture render without a label.
- **No figure is design copy any more** (was an open P3). The hi-fi ports hard-coded KPI deltas,
  the shortfall card, interconnector prices and spreads, four fixture-only lines, the LTDA cards
  and the Capacity "Policy Thread" rows. Each now comes from a snapshot (`balancing_summary.json`,
  the tieline lines' `from`/`to` and reserved/limit arrays, `system.json`'s area prices,
  `drivers.json`, `ltda.json`'s `rounds`, `policy/meetings.json`) or is gone. A figure with no
  source should be removed, not approximated: a sample value only stands in while its snapshot
  loads, or under a `SampleTag` when it fails.
- **The tieline data is reserved balancing capacity, not flow.** EPRX publishes, per line and
  slot, the ΔkW *reserved* on it for cross-area balancing procurement (`reserved_fwd/rev`)
  against the *limit* on such reservations (`upper_limit_fwd/rev`). Nothing in the dataset is a
  physical flow or a TTC, so don't label it "flow", "TTC" or "congested". Two shapes to expect:
  since 2026-03-14 the Chubu/Hokuriku/Kansai lines are published as **combined zones**
  (`Chubu → Hokuriku-Kansai`, `Chubu-Hokuriku → Kansai`, `Chubu-Kansai → Hokuriku`), which
  `export_web._pair_areas` splits into the `from`/`to` area lists; and `Kansai → Shikoku` has a
  zero limit and zero reservation in every slot — a real "none reserved", not missing data.
- **Balancing figures are one EPRX day, nationally.** `balancing_summary.json` holds the latest
  day and the day before (for the day-on-day chips), as averages over the day's slots of the
  *national* per-slot totals, with prices weighted by contracted MW. A slot is "short" when
  national contracted MW trails the requirement by more than `_SHORT_TOLERANCE_MW`. Per-area
  achievement (procured ÷ offered) can exceed 100%: procurement is nationwide, so an area can
  clear more than its own offers. The Streamlit dashboard's 30-day `balancing_period_stats` is
  a different aggregation; the web no longer reads (or exports) its `balancing_stats/` files.
- **The drivers are the real series now; the old keys were proxies.** `drivers.json` used to
  put Henry Hub (`NG=F`) under a "JKM" label and Brent (`BZ=F`) under "Newcastle coal $/t".
  `lng` is JKM (`JKM=F`) and `brent` is Brent; yfinance has no Newcastle coal series at all.
  A series with no closes (JKM until its first back-fill) renders as "— / no closes yet" and is
  left off the chart; `useDriversLive().has` carries that, so don't coerce it to zeros. The
  export is bounded to `DRIVERS_WINDOW_DAYS` (the web's longest range is 1Y) and the correlation
  is over the trailing `DRIVERS_CORR_DAYS`, because the web labels it "90d corr" — change the
  label and the constant together.
- **The web build and the snapshots must come from the same commit.** Renaming a snapshot key
  (e.g. `jkm`→`lng`) breaks an older build reading newer snapshots — its screen crashes rather
  than falling back. The Pages deploy always pairs them, but a data change that must ship ahead
  of its web change has to be additive, and a before/after DOM comparison against `main` needs
  `main`'s copy of the snapshots patched back to the keys it expects.
- **Fuel tickers back-fill themselves.** `tickers_to_backfill` asks for `BACKFILL_DAYS` of
  history for any ticker whose stored history starts later than that window (a new ticker, or
  the table's May 2026 start), so adding one to `TICKERS` needs no manual backfill. A ticker
  whose market genuinely started inside the window is re-fetched in full on every run; that is
  one larger request, not a fault.
- **The capacity figures are curated, so each needs its source.** OCCTO publishes no structured
  feed. `capacity_data.LTDA_TECH` is summed per technology from each round's 落札電源一覧
  appendix (per-plant listing) and checked by a test against the headline totals in the round's
  results PDF. The previous LTDA figures came from a design mockup and were wrong (14.1 GW
  cumulative against the real 23.4 GW). OCCTO's PDFs are AES-encrypted: pypdf needs
  `cryptography` to read them.
- The fixtures' frozen dates (2026-07-01/02) survive only as **loading fallbacks** for MarketData's
  caption dates (`wsToday`, `balDate`, `icDate`, `drCloseDate`); each is
  replaced by the snapshot's own date once it loads. Don't use them as a fallback in new
  live-wired UI.
- ***.live.ts arrays are newest-first** (index 0 = latest, via `rev()`); `windowLive`/
  `windowSupply` flip back to oldest-first for plotting. Check direction before indexing.
- **The tail of a supply export is padded with all-null rows.** The datetime grid runs to the
  end of the export window, but the TSO feed lags, so the newest rows have `area_demand_mw` and
  every fuel `null`. Two traps followed from that (both fixed, don't reintroduce):
  *(a)* the ingest helper `g()` coerces missing values to `0`, which drew a demand line flat
  along the axis — i.e. "demand fell to 0 MW for five days". `supDemand` is therefore read with
  `nn()` (NaN-preserving) and `windowSupply` drops rows with a non-finite demand. *(b)* anchoring
  the plotted window on `supDt[0]` anchored it on padding, pushing the real series off the right
  edge; use `latestT`/`latestPriceT`/`latestSupplyT`, which walk to the newest row that actually
  carries a value.
- **Never derive a chart's x-domain from the union of the selected series' extents.** Per-area
  coverage differs by weeks in the real export (one TSO's supply can lag a month), so a single
  stale area stretched the shared domain and squeezed *every* chart's line into a ~16% sliver —
  the bug in #22, which looked like "the range chip is ignored". The domain is now
  `[anchor − effectiveRangeDays, anchor]`: a 7D chip always draws exactly 7 days, and a short
  series stops early leaving honest whitespace plus a `Nd behind` badge.
- **A range chip is not always plottable at the selected granularity.** `Native` is capped by
  `LEVEL_WINDOW_DAYS["Native"] = 90` in `export_web.py` (mirrored client-side as
  `NATIVE_EXPORT_DAYS`), and `Weekly`/`Monthly` need a floor (28/120 d) or a `7D` window holds
  ≤1 aggregated bucket and every chart renders blank. `effectiveRangeDays` applies both; keep
  `rangeClampNote` in sync so the UI says why the window differs from the chip.
- **Draw series as gap-aware segments, not one polyline.** A single `<polyline>`/`<polygon>`
  bridges a multi-week hole with a straight run that reads as genuine flat data. Use
  `gapSegments()` (splits at >2.5× the median cadence, so it adapts to downsampling) with
  `segPoints`/`bandPoints` from `lib/chart.tsx`.
- **Guard every chart divisor.** Price scales use `span = hi - lo || 1`; recomputing
  `(v - lo) / (hi - lo)` inline in JSX bypassed that guard and emitted `cy="NaN"` whenever a
  window held only identical prices (easy to hit now that drag-zoom exists — JEPX prints ¥0.00
  in high-solar periods). Expose the scale from the section object instead; `ChartFrame` also
  suppresses a non-finite `dotY` as a backstop.
- **`ChartFrame` charts use `preserveAspectRatio="none"` with `width:100%;height:auto`**, so the
  on-screen height is `viewBoxHeight / 480 × renderedWidth` — the 480×320 expanded chart came
  out ~812 px tall at full width. Pass `cssHeight` to constrain it; the geometry is unaffected.
- **Screen chrome and small helpers live in `lib/`, once.** `lib/chrome.tsx` holds the sidebar
  (with Policy's `IconRail`), `TopBar`, `PageHeader`, `ExportButton` and `useReload`; screens
  pass only what differs (active screen, unread count, the notifications popover as children,
  header subtitle and actions). `lib/chartkit.ts` has `chip`/`makeChip` (0.5% flat threshold,
  per the design spec), `segBase`, `filterChipBase`, `slotLabel`, a 0-indexed `MONTHS` and
  `orgColor`; `lib/fixtures.ts` the synthetic curve behind the sample data. The copies had
  drifted before they were merged, so add new shared bits there rather than to a screen. The
  merge was checked by snapshotting the rendered DOM of 11 views before and after (identical).
- **CI gates `web/`** (the `web` job in `ci.yml`): `npm run lint` (only the React hook rules —
  `exhaustive-deps` is what keeps data hooks listing `useDataNonce()`), `npm run build`, and
  `npm test` (vitest, run under both `TZ=UTC` and `TZ=Asia/Tokyo`). Tests live next to the code
  as `*.test.ts`. Run the same three locally before calling a web change done.
- **Parse dates only through `lib/time.ts`**: `parseDbTs` (naive DB timestamps are UTC),
  `parseDay` (a day is UTC midnight; an offset-less timestamp is UTC, never local) and
  `parseWallClock` (market datetimes keep their JST digits). A bare `Date.parse` of a string
  without an offset reads it as the viewer's local time — 9 hours out in Tokyo.
- **`s()` returns cached, frozen style objects** (one per CSS string). Derive a variant by
  spreading (`{ ...s(x), color }`); assigning to a property of an `s()` result throws. Build its
  argument from a small set of values (states, theme variables) — never from data or mouse
  positions, or the cache grows without bound.
- **Vite prefers `vite.config.js` over `vite.config.ts`.** `tsc -b` used to emit that `.js`
  (gitignored), so `npm run dev` ran whichever branch last compiled it, including a LAN binding
  with no `/api` guard. The tsconfigs are now `noEmit` (build info in `node_modules/.tmp`) and
  every npm script passes `--config vite.config.ts`. Launch Vite through those scripts; a bare
  `npx vite` still picks up a leftover `.js`.
- **Every clickable element is keyboard-operable.** The exports' clickable spans/divs stay spans/divs
  (swapping in `<button>` would shift layout); `Hoverable`, or `{...press(fn, pressed?)}` from
  `lib/style.tsx` on a plain element, adds `role="button"`, `tabIndex` and Enter/Space, and
  `pressed` sets `aria-pressed` for toggles and pill groups. Only dropdown backdrops and
  `stopPropagation` guards are left click-only. Give any new clickable element the same, or use a
  real `<button>`.
- `web_api.py` is a **localhost dev helper only**: DB-mutating + subprocess-launching
  endpoints, time-capped jobs. **CORS does not protect it** — a foreign page's no-cors POST
  still executes, it just can't read the answer. So without `REPOWER_API_TOKEN` it refuses
  non-loopback peers, a non-loopback `Host` (DNS rebinding) and a cross-site `Origin` /
  `Sec-Fetch-Site`; any loopback origin is allowed, since Vite changes port when 5173 is taken.
  Keep new routes behind `_check_access` (GETs too — `/api/policy/crosscheck` writes). With the
  token set, the token replaces those checks. Never bind beyond 127.0.0.1 without one, or reuse
  it as a "real" backend.
- **Answering before reading the request body can lose the answer.** If the connection closes
  with body bytes unread, the OS resets it, and the reset can arrive before the client has read
  the response. A refused POST then shows up as `ConnectionAbortedError` or a browser network
  error instead of a 403 (about 1 in 10 on Windows). `_refuse` drains up to
  `_REFUSED_BODY_MAX` first; any new early-exit path on a POST must do the same.
- **Through the Vite proxy, every request reaches `web-api` from 127.0.0.1**, so web-api's own
  loopback check can't tell a LAN visitor from you. The dev server therefore binds `localhost`,
  and `apiLoopbackOnly` in `vite.config.ts` refuses `/api` to non-loopback peers —
  `npm run dev -- --host` shares the app on the LAN but never the API. In token mode the proxy
  adds `X-API-Token` from `REPOWER_API_TOKEN`, so the browser never holds it.
- **A second `repower web-api` on the same port starts "successfully" and serves nothing.**
  `ThreadingHTTPServer` inherits `allow_reuse_address = 1`, and on Windows SO_REUSEADDR lets a
  second process bind a port that is already bound — it logs `listening on http://127.0.0.1:8787`
  while the *first* process keeps taking every connection. The symptom is a backend edit that
  appears to have no effect (a new route 404s, a new field is missing from `/api/policy/catalog`)
  even though the code is right there. Before debugging the code, check who actually owns the
  port — `Get-NetTCPConnection -LocalPort 8787 -State Listen` — and kill *all* the stale
  `repower web-api` processes, not just the newest.
- **Citation deep-links are *derived*, not given.** NotebookLM's `references[]` carry `source_id`,
  `cited_text` and character offsets — never a page. `policy/citations.py` finds the page by
  locating the passage in the PDF's own text (PyMuPDF; NFKC + whitespace-stripped, 10-char
  shingles weighted by 1/pages-containing-them, head and tail voted separately so a chunk
  across a page break becomes `pp.6–7`). Stored in `policy_meeting.citations_json`, exported as
  `cites`; the link is a bare `url#page=N`. Traps:
  - **Never guess a page.** Below the confidence floor, or for a fragment under 8 characters, a
    citation gets *no* page. A one-character citation (`"4"`) once matched a one-page agenda
    "uniquely" — a single page trivially holds anything once — so uniqueness alone proves nothing.
  - **`source_id` only exists for digests summarised after `nblm_source_id` began being written**
    (60 of 170 at the time). Older ones resolve by *text alone* across the meeting's PDFs, which
    means re-downloading them. Hence resolve-at-ingest (the PDFs are already on disk, free) plus
    the on-demand/`resolve-citations` path for the back-catalogue, both paced like the pipeline.
  - **Write citations with `set_meeting_citations`, not `update_meeting`.** The latter bumps
    `updated_at`, which the UI reads as "newly summarised", so a backfill would make every old
    meeting look fresh.
  - **`citations_json` NULL = never attempted; non-NULL with no items = attempted.** A permanently
    missing PDF resolves against the ones that did download rather than pinning the meeting to the
    front of the sweep. Transient host refusals store nothing (retry later).
  - **The page is a physical PDF page** (what `#page=` counts), not the printed page label.
  - **The click opens its tab before the fetch.** Resolving can take a minute, and a `window.open`
    after that wait is popup-blocked; the tab is detached (`opener = null`) before it is pointed at
    the PDF. PyMuPDF is AGPL — it is in the `pdf` extra and the policy workflow only, never the
    Space image or the Pages build.
- **Policy exports are three files, not two.** `policy/status.json` (per-meeting pipeline state
  for the Manage → Status table) is written alongside `committees.json` / `meetings.json`. It is
  the only one of the three that carries the raw lifecycle state (`downloading`/`ingesting`/
  `generating`) and the per-meeting failure message; `meetings.json` collapses those into
  `pending`. A read-only deployment shows stale meeting status until `repower export-web` reruns.
- **NotebookLM ends some digests with an offer, not a summary.** About one digest in five opens
  straight on `### Key decisions` (no lead paragraph) and closes with "💡 Would you like a
  breakdown…" or "📊 I can compile…". The preview (`prevEn`) used to take the first non-bullet
  line, so those meetings previewed as the offer — on the Overview radar and the Capacity
  "Policy Thread". `parse_digest_answer` now drops such lines (`_NOTEBOOK_OFFER`) and falls back
  to the first bullet. The Japanese briefings carry no such offers.
- **The static export never carries raw failure text.** `last_error` can quote the `notebooklm`
  command line (local temp paths, the user name) and stderr, and the Pages site is public, so
  `export_policy` passes `error` / `lastUpdateError` through `_public_error` (flag wins, else a
  neutral line); the live API keeps the raw text. Route any new free-text failure field the same way.
- **Capacity-market figures are curated by hand from OCCTO PDFs** (`dashboard/capacity_data.py`)
  — there is no machine-readable feed, so a new auction means re-reading the press release.
  `pdfplumber` is broken in this venv (`cryptography` `_rust` DLL); use PyMuPDF (`fitz`).
  Two traps in those PDFs: (a) the auction clears **per OCCTO area** and splits wherever an
  interconnector binds, so the number of distinct prices changes every year (1 in FY2024, 6 in
  FY2027) — never model it as a fixed Hokkaido/Kyushu pair; (b) `natl` is the **総平均単価 =
  約定総額（経過措置控除後）÷ 約定総容量**, *not* a clearing price, so it always sits below the
  zonal prices. Sanity-check any new year by confirming the per-area 約定容量 sum equals the
  published 約定総容量.
- **`screens/*.html` are frozen pre-implementation design exports, not a spec and not data.**
  The four top-level files are hi-fi Claude Design frames (inlined `dc-runtime`, `DCLogic`
  fixture blocks) that the React screens were ported from — nothing imports or builds them.
  Their numbers are *illustrative placeholders* and several are simply wrong:
  `capacity-auctions.html` invents Hokkaido/Kyushu clearing prices, dates every auction "Jul",
  scrambles real figures across the wrong years (`¥5,242` is FY2025 Hokkaido, `¥9,555` is
  FY2027 Tokyo), and asserts "Hokkaido & Kyushu cleared as separate zones since FY2027" when
  FY2027 actually split six ways. Treat divergence between a shipped screen and its `.html`
  ancestor as **expected**; never resync a screen to match one, and never copy a figure out of
  one. (They're also generated artifacts — hand-editing means patching a minified bundle.)

## Policy observer

- **A meeting's PDFs are paced wider than a detection sweep's pages.** The 2s
  `_MIN_HOST_INTERVAL` floor is sized for one-page-per-host sweeps. A meeting is a dozen
  files from the *same* host, and METI's edge treats that as a burst: measured
  2026-08-18, it served six PDFs at 2s spacing and challenged the seventh ~12s in.
  `pipeline._batch_interval(n)` widens the gap with the batch size (≤4 files → 2s, 6 → 4s,
  12 → 10s, capped at 12s) via the `http_cache.host_pace()` context manager, which is
  thread-local and can only ever *slow* requests down. Note this is about **avoidance**
  (staying under the burst allowance); it does not contradict the recovery finding above —
  once flagged, waiting still does not un-flag you.
- **Every path that hands a meeting back to a later run must keep its staged PDFs.**
  There are three: `blocked` (host refused), `generating` (left for `resume`), and the
  `_HALTING` reset (rate limit / auth lapse / NotebookLM timeout, which sets the row back
  to `detected`). The halting one bit hardest — the downloads had all *succeeded*, and
  wiping them meant the retry re-ran the full burst against a WAF that tolerates a handful
  of requests, to re-fetch bytes already on disk. If you add another "come back to this
  later" return, set `keep_scratch = True` with it.
- **`downloaded` is a claim about disk, and the resume check reads the disk.** When staging
  is discarded, `store.forget_staged_materials` resets those rows to `detected` so the
  status table stops reporting documents that are gone. `ingested` rows are left — that
  did happen, and it stays true after the ephemeral notebook is deleted.
- **The ingested denominator is `docsPlanned`, not `docs`.** `docs` counts every PDF on the
  page; only `pipeline.INGESTABLE_KINDS` are ever ingested, so a complete meeting that also
  lists a 委員名簿 (`kind='other'`) would read as `12/13` and look broken. Report against
  what the pipeline *meant* to ingest.
- **Downloaded PDFs survive a blocked meeting; don't "clean up" that scratch dir.**
  `summarize_meeting` keeps `_scratch()/<key>/<num>/` when it returns `blocked`, and skips
  any file already on disk on the next attempt. Without it, all-or-nothing staging made a
  large meeting *unable to ever complete*: each attempt re-requested all 12 files, burned
  the same ~6-request allowance on bytes it already had, and failed at the same place. The
  dir is removed on `done` and on the permanent-error path. A meeting that stays blocked
  forever keeps its partial set (bounded by pending meetings × ~12 PDFs, in the OS temp dir).
- **Stop requesting at the first hostile response.** `_HOSTILE_FETCH_KINDS`
  (`challenge_unresolved` / `blocked_403` / `circuit_open`) abandons the rest of the batch.
  Those requests cannot succeed *and* each one is a strike towards the 3-strike breaker —
  in the observed failure, running the batch to the end took three strikes and opened the
  breaker for 300s, taking every other committee on that host down with it. Abandoning at
  the first takes one.
- **Source staging is all-or-nothing, deliberately.** It used to proceed whenever *at
  least one* document downloaded, and the observed result was a meeting where 11 of 12
  PDFs were blocked mid-download, the one that landed was `配布資料一覧` (the *list* of
  documents), and NotebookLM produced a fluent summary of a table of contents that was
  then marked `done` and folded into the committee synthesis. A partial briefing is
  worse than none because it reads complete. Any download or `add_source` shortfall now
  aborts the meeting: transient kinds → `blocked` (no retry burned, stays pending),
  anything else → `error` + a retry, so a permanently-404 handout still leaves the
  worklist after `MAX_RETRIES` instead of blocking its meeting forever.
- **`policy_material.status` / `nblm_source_id` are the record of what the briefing
  actually saw.** They were declared from the start and never written, so every document
  read `detected` forever and "did this summary see all the papers?" was unanswerable
  except by reading the summary's own prose. The pipeline writes
  `downloaded`/`error`/`ingested` per document; the Manage status table shows the
  `ingested/total` ratio. A `done` meeting showing `0/13` is a briefing to re-run.
- **The circuit breaker is per-process and in-memory** (`http_cache._circuit_open_until`).
  `policy run` is a subprocess, so every run starts with a closed breaker — the skip in
  `run()` only prevents *within-run* thrash, which is the case that hurt: the breaker
  opened on the third meeting and the rest of the backlog then failed instantly, one
  meeting per ~15 ms, marking everything blocked. Use the read-only `circuit_cooldown()`
  for checks; `_circuit_retry_after()` consumes the one probe allowed after a cooldown.
- `pipeline.summarize_meeting` creates a fresh NotebookLM notebook per attempt, and first
  deletes the one a previous attempt recorded for the meeting (`stale_notebook_id`), so a
  timeout→resume cycle doesn't leak notebooks against the shared account quota. Keep that
  delete-before-create order.
- **A `create_notebook` timeout does not mean no notebook was created.** NotebookLM answers
  the RPC and makes one while the client gives up waiting, so a bare `raise` leaks an
  untracked notebook — the 2026-08-16 crash took the account from 13 to 14 notebooks with
  nothing in the DB pointing at the extra one, and `policy resume` found nothing to
  reconcile because the row was never written. `notebook.create_notebook` now looks the
  notebook up by title on timeout and adopts it. It adopts **only an empty match**: a create
  can only time out *before* any source is added, so a populated same-titled notebook belongs
  to some earlier attempt (typically one whose own `delete_notebook` also timed out) and
  reusing it would duplicate its sources. Any lookup failure — including the expired session
  that probably caused the timeout — means don't adopt, so the timeout stands.
  - Adoption only reclaims a notebook the *same* create retries into. Anything already leaked
    stays leaked, so `repower policy notebooks` diffs the account against the DB. It is
    **read-only by design**: an untracked notebook is usually a leak, but the shared account
    also holds notebooks a human made by hand, so nothing here may auto-delete.
  - **A rollover archive is untracked on purpose and must not be deleted.** The rollover keeps
    the full notebook and stores only `archive_watermark_meeting` — the archive's *id* is
    written nowhere, so it is indistinguishable from a leak by id alone. `policy notebooks`
    flags `<key> synthesis…` for any committee with a watermark set; those hold meetings below
    the watermark that the synthesis narrative no longer covers. (`chousei_jukyu` rolled over
    at 第120回 on 2026-08-17 and its 07-03 notebook is exactly this case.)
- **`require_auth` gates only the *start* of a run.** The browser cookie can lapse an hour in,
  and the CLI reports that as an ordinary exit-1 failure, not as an auth error — so
  `notebook._AUTH_MARKERS` sniffs stderr and raises `NotebookLMAuthError`. Without it every
  remaining meeting is charged a `retry_count` for what is really one dead session.
- **Rate limit, lapsed session and timeout are one category (`pipeline._HALTING`), not three.**
  All are properties of the *account*, so the next meeting would fail identically; `run` stops
  the round and names the cause in the summary's `stopped_early`
  (`rate_limited` | `auth_expired` | `timed_out`), and `summarize_meeting` resets the row to
  `detected` without burning a retry. Before this, a mid-run `NotebookLMTimeout` out of
  `_rollover_synthesis`'s `create_notebook` was uncaught and killed the process with a
  traceback (exit 1), losing the round's summary. `rate_limited` is kept in the summary dict
  purely for callers that predate `stopped_early` — new code should read `stopped_early`, and
  **any new NotebookLM error class that is account-wide belongs in `_HALTING`**, or it will
  quietly burn the whole worklist's retry budget one meeting at a time.
- **A `--json` command reports its failure on stdout, not stderr.** The CLI prints
  `{"error": true, "code": "RATE_LIMITED", ...}` to stdout and exits 1, with stderr holding only
  what got logged on the way. An RPC logs its failure, so a rate-limited `generate report` was
  recognised, but `ask` logs nothing, so its rate limit and a session lapsing during it looked
  like plain exit 1s, and so did every `--json` command's error text. `notebook._run` now reads the
  envelope (`_cli_error`) as well as stderr; check both when classifying anything new.
- **Best-effort stops at the meeting's own failures.** The English digest, the topic tags and the
  Japanese digest are asked after the briefing, and a meeting-specific failure of any of them
  still saves the meeting. An `_HALTING` error must not: saving marks it `done`, replaces the old
  digest with NULL, clears `gen_requested`/`resummarise_requested`, and the notebook that could
  answer is deleted, so nothing would ever retry it (`industrial_restructuring` 第39回, 2026-11).
  So each question re-raises `_HALTING`, and the meeting goes back whole, its old briefing and
  digest untouched. The tags halt too, though the rules can stand in for them: the translation is
  next and would hit the same limit. An auth lapse goes back the same way but keeps `notebook_id`,
  since deleting takes the dead session; the next attempt deletes it first. The price is that a
  limit reached here discards a report already generated. Chat and report quotas may run out
  separately, so a spent chat quota could cost one report per run until it recovers. And
  `NotebookLMTimeout` spends no retry, so a meeting whose questions always outlast `ask`'s 180s
  would halt every run at that meeting. If `stopped_early` keeps saying `timed_out` on the same
  meeting, look there first.
- **A failed question must not erase the answer already on file.** `digest_en_json`,
  `digest_ja_json` and `citations_json` are one set: the translation lines up bullet for bullet
  and the citations are numbered within the digest. On a re-run, a new English answer replaces all
  three even if the translation failed, because the weekly email's bullet-count check cannot catch
  an old translation of different bullets with the same count. With no new English answer all
  three stay beside the new briefing, flagged `digest_stale`, and nothing retries it until the
  meeting is next re-run. So a digest can be older than its briefing, by design. A committee's
  `running_digest_en_md` works the same way, but with no flag: a failed overview question keeps
  the old one until the committee's next meeting. An account-wide error there saves the report,
  which is already paid for, and only then stops the run.
- **A full synthesis notebook rolls over to a new one, it does not compact.** At
  `NOTEBOOKLM_SOURCE_CAP` the committee's synthesis continues in a fresh notebook titled
  `<key> synthesis (第N回〜)`; the full one is left intact and `archive_watermark_meeting` records
  the last meeting it covers. So the NotebookLM-generated *synthesis narrative* only spans
  meetings above the watermark — the running document is regenerated from the DB's briefings and
  stays complete, so don't "fix" a narrower narrative by re-adding old sources.
- **The live notebook's size is the larger of the `synth_done` meetings above the watermark and
  the notebook's real source list** (`pipeline._notebook_source_count`), never `source_count` —
  that column is a cached mirror an interrupted run can leave NULL or stale, and after a
  rollover the raw `synth_done` set spans every notebook the committee ever used. The DB-derived
  figure alone is **not enough**: breadth-first backfill folds meetings *below* the watermark
  into the live notebook (and interrupted retries leave duplicate sources), none of which the
  derived count sees. `chousei_jukyu` sat at 50/50 while the DB said 2, so 15 meetings'
  `synthesis add_source` failed with `RPCError rpc_code=3` instead of rolling over (2026-10-24).
  Rollover assumes nothing about meeting order; ask NotebookLM how full the notebook is.
- **Only *permanent* download failures burn a meeting's retry budget.** When no source PDF can
  be staged, `summarize_meeting` splits the verdict by `FETCH_KINDS`: a host-hostility kind
  (`_TRANSIENT_FETCH_KINDS` — circuit_open, challenge_unresolved, blocked_403, …) sets
  `quality_flag='download_blocked'` and leaves `retry_count` alone, so the meeting is retried on
  a calm day; anything else sets `'download_failed'` and bumps `retry_count`, so a genuinely
  dead meeting leaves the worklist after `MAX_RETRIES`. A *mixed* outcome counts as blocked —
  one transient kind is enough to make "these documents are gone" the wrong conclusion.
- **`--max-per-run` counts NotebookLM attempts, not meetings tried** — an attempt is one that got
  as far as creating a notebook (`done`, `generating`, or an `error` from NotebookLM itself).
  `summarize_meeting` has three other outcomes, and `run` charges none of them: `'deferred'` (not
  ready), `'blocked'` (DB state `error`: the host stopped it before anything reached NotebookLM —
  the committee page could not be read, or the downloads were refused; otherwise a bad METI day
  silently halves the round) and `'unsent'` (DB state `error`: it failed on its own account before
  NotebookLM — `no_sources`, or a permanent `download_failed`, which still spends its retry). `unsent`
  used to be `'error'`, so a meeting whose page listed nothing took a slot every day, on every
  source, ahead of ready work that never ran. A round stops after `_MAX_BLOCKED_ATTEMPTS` (50)
  blocked meetings so a host-wide outage can't walk the whole backlog, and after
  `_MAX_UNSENT_ATTEMPTS` (10) unsent ones — much tighter, because an unsent meeting can be a whole
  download burst (up to 12 paced requests at a WAF-guarded host) where a blocked one fails on its
  first request; each bound is logged when hit. In the returned summary `processed` still counts
  every attempt that was not deferred (`charged + blocked + unsent`), `errored` includes the unsent
  ones, and `unsent` says how many of those never reached NotebookLM (`policy run` prints it).
- OCCTO meeting discovery reads the committee's list JSON first (one request, cacheable; see the
  OCCTO section above). Only when that fails does it fall back to the **linear number probe**
  (one request per meeting number, 1 s apart), which on a cold cache means ~`max_meeting`
  sequential requests.
- **A copied cookie snapshot does not work for CI.** Another active client on the same account
  supersedes it within minutes (notebooklm-py's docs say about 10), so a `storage_state.json` in a
  secret can be dead before the run starts: one copied from a 3-hour-old file failed its first
  check, while the local session it came from still passed. `policy.yml` therefore mints from the
  `NOTEBOOKLM_MASTER_TOKEN_JSON` secret, and `NOTEBOOKLM_AUTH_JSON` must stay unset in the job
  because inline auth bypasses the re-mint. It still alerts when the check fails and must never
  fabricate summaries.
- **The master token is a full-account credential.** It survives a password change, so a leak is
  only contained by removing the device (Google Account → Security → Your devices). Use a dedicated
  account, and keep the account name and token out of the public run logs.
- **Summarising runs share one account's quota and session.** Anything else summarising on that
  account (such as a local round) spends the same NotebookLM quota and drains the same queue, and
  its `push-hf` can overwrite a run that finished after its pull. Run one summariser per account.
- **"NotebookLM is not logged in" can really mean "the `notebooklm` program wasn't found".** It
  used to be looked up by bare name on PATH, so `repower web-api` started without its virtualenv
  activated (e.g. running `.venv/Scripts/repower.exe` directly) couldn't find it — and
  `auth_ok()` turned that into "auth is missing/stale", sending people to `notebooklm login`,
  which couldn't work either. `notebook.find_binary()` now tries `NOTEBOOKLM_BIN`, then PATH, then
  the folder beside the running Python (where pip puts console scripts), and `binary_problem()`
  gives the accurate message. A missing program and a stale login need opposite fixes; keep them
  separate in any new check. (`web-api` is long-running: restart it after upgrading.)
- `energy_board.py`'s module-level feed cache (`_feed_cache`/`_feed_ts`) is unlocked — fine
  under today's single-flight usage, unsafe if you add threads.
- **energy-board's council label is not a committee name.** It can be a parent body
  (`distributed_energy_wg`, really 分散型エネルギー推進戦略WG, was stored as 省エネルギー小委員会) or
  truncated (`plastic_wg` as 戦略ワーキンググループ). `cross_check` now names a newly found committee
  from its page's `<h1>` and uses the label only when the page can't be fetched. When that fallback
  stores a wrong name, add the page's real one to `committees.CATALOG_NAMES_JA`, which
  `sync_committees` applies to every run (editing the row alone is undone by the next HF pull).
- **A stale NotebookLM login must end `policy.yml` red.** The run used to stay green, so its only
  signal was a webhook alert that was silently failing, and about four weeks of skipped summaries
  went unseen. The last step now fails the run, after the push, so detection's results still land.
  `web-deploy` triggers whatever the conclusion. Alerts use `curl -fs`: `-f` makes an HTTP error a
  failure, and keep `-s` so curl never prints the webhook URL, whose path is the secret.
- **The weekly email does not wait for summaries.** Nothing links the two workflows, and policy
  runs start whenever the gate allows, so one may still be going at 12:00 JST on a Monday. The
  email cannot see what that run has not pushed yet.
- **A run started with `GITHUB_TOKEN` fires no `workflow_run`.** `workflow_dispatch` is the exception
  to GitHub's no-chaining rule, so the gate can start `policy.yml`, but `web-deploy.yml` then never
  heard it finish and the site stayed stale. `policy.yml` now dispatches the deploy after its push,
  with `automated=true`: a plain dispatch always rebuilds and tolerates a failed pull, which would
  replace the live site with the curated data.
- **The chat limit has more than one wording.** `ask` can fail with "Chat request was rate limited or
  rejected by the API", in the JSON message under a generic code. Missed, it left a meeting saved with
  no digest and no retry. `ask` now retries it, then halts the run. The wording is ambiguous: if one
  meeting's question were really being rejected, every run would halt on it, so look for the same
  meeting stopping run after run. The separate "rejected by the server (status 3)" means an over-long
  question and stays per-meeting: the Japanese digest puts the whole English digest in its question,
  so the longest digests get no translation and the email uses a briefing extract.
- **NotebookLM's 5-hour limit is enforced by `policy-gate.yml`, not by a schedule.** GitHub starts
  crons hours late and a run's length varies, and the limit is measured from a run's end, so a
  6-hour slot after a 1.5-hour run would land inside it. The gate ticks hourly, and `policy.yml`
  has no cron of its own and checks the same rule (`policy/run_gate.py`), so a manual run skips
  summarising too. The rule reads GitHub's run list, so **a local `policy run` on the same account
  is invisible to it**. `DAILY_RUN_CAP` is the cap per run, despite its name. Each run repeats
  `policy detect` and `resolve-citations` against the WAF-guarded METI hosts, so watch for blocks.
- **The Japanese digest can only be made at summary time.** `digest_ja_json` is NotebookLM's
  translation of `digest_en_json`, asked in the meeting's notebook, and that notebook is deleted
  when the meeting is done. So meetings summarised earlier have none until they are summarised
  again, and the weekly email falls back to an extract of the briefing and labels it
  ブリーフィングより抜粋. That fallback also applies when the translation's bullet count differs from
  the English, since the two lists would no longer line up. It costs one more question per meeting.
- **Committee English names are resolved at read time.** Discovered committees store `name_en`
  as `''`; `committees.english_name()` supplies the curated name (`COMMITTEES`, then
  `CATALOG_NAMES_EN`). Read `name_en` through it, never raw; a new discovered committee needs a
  `CATALOG_NAMES_EN` entry or it falls back to a humanised key on the site and its Japanese name
  in the weekly email.
- EGC index tables list **non-public meetings** (`※非公開開催` / `※書面開催`) with an *empty
  materials column* — the main-commission page (`index_emsc.html`) is full of them. `parse_egc_index`
  keeps a row when it has materials **or** a parseable date, so these still register and don't leave a
  hole in the meeting-number frontier (a dropped `第613回` would make `known_latest` stall at 612 and
  hide the next public meeting). Archive-navigation rows list meeting *ranges* (`第1回～第25回`) and are
  skipped by the `第\d+回\s*[〜～~]` guard — don't relax it or those become phantom "meeting 1" rows.
- METI index pages carry footer/nav links like `/main/31.html` that match the `NNN.html`
  meeting-subpage shape. `parse_meti_meeting_urls`/`parse_meti_meeting_dates` only keep links whose
  path is under `/shingikai/`, or a stray `/main/31.html` registers as phantom **meeting 31** and
  hijacks `known_latest` (all real committee pages, incl. cross-dir joint meetings under a sibling
  `/shingikai/.../` committee, stay under `/shingikai/`). Meeting numbers use the *URL* file number,
  so a joint `第15回` linking to `.../suiso_seisaku/014.html` is recorded as 14 — expected, not a bug.
- **A meeting with no `meeting_date` renders as `検出 YYYY-MM-DD`** (the detection timestamp), not
  as the date it was held — `build_policy_snapshot` falls back to the JST day of `detected_at`
  (not `updated_at`, which every retry or materials backfill bumps, and which made healed old
  meetings look brand new) and
  sets `dateReal: false`, which `PolicyDeepDive.tsx` labels `検出` / `detected`. So a "wrong date"
  report is really a *missing date*, never a display bug: check
  `SELECT meeting_num, meeting_date FROM policy_meeting WHERE committee_key=…` first.
- Meeting dates are recorded by **`detect`**, off the same index body it parses for meeting URLs
  (`Discovery.dates`) — METI/EGC indexes print the date right next to the link, so it costs
  nothing. `backfill_dates` is only the *repair* pass (OCCTO subpages, plus METI/EGC indexes that
  304'd or were WAF-blocked during detection). It has to stay that way: meti.go.jp answers a
  **202 WAF challenge** whose retry backoff (5→15→30 s) can cost minutes *per committee*, so a
  second full crawl over ~85 committees frequently doesn't finish in one run — which is how
  原子力小委員会 and ~15 other committees sat with **zero** dated meetings for weeks
  (fixed 2026-08-05). For the same reason `backfill_dates(only_missing=True)` must **skip a
  committee whose meetings are all dated before fetching anything** — it used to fetch first and
  filter after, spending the WAF budget on settled committees and starving the ones that needed it.
- **A 304 index used to make dateless committees permanently un-repairable.** Dates live in the
  index body, so once an index settles and reliably 304s, `detect` never sees a body again.
  `detect` now re-requests the index with `force=True` when — and only when — that committee still
  has dateless meetings, so the cost is bounded by the shrinking set that actually needs repair
  rather than by the committee count. Don't "optimise" that forced re-fetch away.
- **`enabled` (tracked) does not gate detection — only summarisation.** Untracking a committee
  leaves it in the detect/backfill crawl by design, so a newly-discovered committee's meetings get
  recorded before anyone tracks it (`_select_committees` passes `include_disabled=True`). To stop
  *fetching* a concluded committee, mark it **`archived`** (`repower policy archive <key>`, or the
  archive-box toggle in the Manage modal). Archived committees are skipped by all three passes —
  detect, `backfill_dates`, `backfill_materials` — which is the only way to stop a dead committee
  burning the daily WAF budget on every run. `denryoku_jukyu` / `denryoku_kaikaku` are the
  motivating cases: closed, all-dateless, and re-crawled forever for nothing.
  - `archived` is deliberately **orthogonal to `enabled`**: a committee can stay tracked (so its
    already-detected meetings still summarise) while archived (so nothing new is fetched). Don't
    collapse the two flags, and don't infer archiving from meeting dates — the motivating
    committees have *no* dates, and `emsc_system` is dormant yet legitimately enabled.
  - Naming a committee explicitly (`--committee <key>`) **overrides the skip**, so a one-off
    re-crawl works without un-archiving.
  - Archiving only stops *fetching*: rows, meetings and materials are kept and still render in the
    Deep Dive. It is also a **DB-only change**, so it reaches CI via the HF dataset push, not git.
- **A failed fetch used to leave no trace anywhere** — `http_cache._store()` is only reached on
  200/304, so 403 / uncleared-202 / circuit-open / deadline all raise past it and never write a
  row. The only evidence was the console, and `web-api`'s in-process catch-up narrates straight
  to a terminal nobody keeps. Every failure path now records: `http_cache` gets
  `last_error_kind/at/detail`, `policy_committee` gets `last_fetch_*` + `consecutive_failures` +
  `last_ok_at`, and `policy_fetch_event` keeps the last 20 attempts per committee.
  `repower policy doctor` groups them by cause and prints the remedy.
  - `_store_error()` must **never** touch `etag`/`last_modified` (writing NULL on a 403 forces a
    full re-download of every PDF on the next success) or `last_checked` (`prune_cache` keys on
    it, so error writes would keep permanently dead URLs alive forever in an HF-synced table).
  - `set_committee_fetch_result` is called on **every** path including failures. Previously
    `set_committee_checked` was skipped on error, so a blocked committee's `last_checked` merely
    went stale — indistinguishable from "never scheduled".
- **`_exists()` is tri-state (`True`/`False`/`None`) and must stay that way.** It used to
  `return r.status_code == 200`, so a blocked probe was indistinguishable from a real 404.
  `probe_occto_latest` counted that toward `PROBE_GAP_TOLERANCE`, stopped early, and returned a
  **silently truncated** meeting list that `detect()` recorded as `status="ok"`. That is data
  loss, not just lost observability: a reported error gets retried, a missing meeting never does.
  An indeterminate probe now aborts the scan and returns `(None, "blocked_403")`.
- Committee `fetchStatus` in the web payload is **not** the same as the `error` rollup next to it:
  `error` counts meetings whose *summarisation* failed, `fetchStatus` says whether the
  committee's own pages could be reached. Both `build_policy_catalog` and `build_policy_snapshot`
  have their own SELECTs — adding a column to one silently omits it from the other.
- **Topic tags: committee tags and meeting tags are different things, and they must not inherit.**
  A committee's tags are its *standing mandate* (curated in `committees.py` where unambiguous,
  else name rules + the topics its meetings give enough *coverage*); a meeting's tags are what
  *it* discussed.
  Copying committee tags down to meetings looks like free recall and makes the Topic filter
  useless: a broad committee's offshore-wind-only meeting would surface under every topic the
  committee ever covered. Coverage only goes *up* (see below), so the two never feed each other. `policy/tags.py` is the single
  definition; the vocabulary reaches the web as `tagVocab`, never as a second TS copy.
- **Topic coverage is graded, shrunk, and aged from the committee's *own* newest meeting.**
  `tags.coverage` = `Σ w·hit / (Σ w + COVERAGE_PRIOR)`, `w = ½^(age/365d)`. Three choices that look
  like quirks are deliberate: *(a)* the prior (2 imaginary topic-less meetings) means 1 of 1 reads
  ~33%, so **small or new committees score low** — don't "fix" it by dropping the prior, it is what
  stops a single passing agenda item from claiming a whole committee; *(b)* age is counted back
  from the committee's newest *dated* meeting, not from today — measured from today a concluded
  committee decays to ~0 and drops out of the topic view entirely (its `last` date is what shows
  it is dormant); *(c)* meetings with no documents and not summarised are skipped
  (`tags.has_evidence`), because a just-detected backlog would otherwise dilute every score. A
  dateless meeting uses its detection day, so a backfill of dateless history can look "recent".
- **Coverage is computed in `build_committees_payload`, from the *meeting rows it is handed*.**
  Both the static export and the live catalog route through it, so both meeting SELECTs carry
  `tags`, `detected_at` and `has_materials`; a caller whose SELECT lacks them silently exports an
  empty `tagCoverage` (columns are read tolerantly), not an error. `retag` and
  `tagging.committee_coverage` use the same `has_evidence` rule, so the standing tags written by
  the daily run and the coverage displayed cannot disagree. Raw `text()` SELECTs return dates as
  strings — `_coverage_day` parses them.
- **`tags_source` is a precedence, not a label.** `manual` > `config`/`llm` > `rule`; a write
  lands only if its source ranks at least as high as the stored one (`tagging._write`). That is
  what lets the daily rule pass re-run freely — material titles grow and briefings arrive after
  the first pass — without ever undoing a NotebookLM classification or a person's `tag-set`.
  `NULL` = never tagged, `"[]"` = tagged with nothing; a manual `[]` is a real pin. If you add a
  writer, go through `_write`.
- **The NotebookLM classification can only happen inside `summarize_meeting`.** The per-meeting
  notebook is deleted as soon as the briefing is saved, so a meeting summarised before tags
  existed can only get rule tags (from its briefing) until it is re-run
  (`policy run --committee K --meeting N`). An *unusable* answer (`parse_classification` → `None`)
  must stay distinct from a valid empty list — the first keeps the rule tags, the second is
  accepted. Unknown keys from the model are dropped; never trust it to stay in the vocabulary.
- **Tag keyword traps.** `送配電` contains `配電`, and is in nearly every grid document — the
  distribution tag therefore matches by regex with a `(?<!送)` lookbehind, not by substring.
  ASCII keywords (`DR`, `FIT`, `VPP`) match on word boundaries so `ADR` doesn't fire. Generic
  words (太陽光, 風力) are *weak* keywords that only count when no more specific sibling tag
  matched, or an offshore-wind meeting is also filed as onshore. A single hit in a material
  *title* is enough for a meeting; the *body* needs three mentions (`tags.TAG_THRESHOLD`).
- **A meeting's 5-tag cap must rank title evidence ahead of body evidence, not by raw
  score.** Found auditing real data (`policy coverage --committee <key> --meetings`,
  which shows the titles and tags behind every meeting): `saisei_kano` 第78回 had three
  agenda items — a long, multi-subsection network-design item, a one-document offshore
  wind item, and a one-document local-siting item. NotebookLM's own briefing spends a
  page on the first and a paragraph on the second, so scoring the whole body by raw
  keyword count gave `grid_connection` a body score of 34 against `wind_offshore`'s
  title score of 3 — and a length-only sort dropped a meeting's actual offshore-wind
  agenda item from its own tags. `tags_for_meeting` now ranks every tag that cleared
  `TAG_THRESHOLD` from *title* text alone ahead of every tag that only cleared it with
  body text, and fills the remaining cap slots from the body-only group; within each
  group, total score still breaks ties. Never go back to one combined sort by total
  score — that is exactly what silently dropped a real agenda item, and it would again.
- **Adding a column read by an export needs both SELECTs.** `tags` was added to
  `build_policy_catalog` *and* `build_policy_snapshot` (and the meeting SELECT); the
  committee payload is shared, so missing one silently exports `tags: []` for that path. The
  retag step is wrapped (`cli._retag_policy`) so a tagging bug can never fail the scrape or the
  HF push — keep it that way, it is derived data.
- **A briefing can be written from an agenda alone, twice over.** `chousei_jukyu` 第119–122回
  were each "summarised" from their 議事次第 only, and read as complete (出席者：資料に記載なし).
  Two independent causes, both fixed, either of which reproduces it:
  - *The document list went stale.* `detect` lists a meeting's documents once, when the meeting is
    first seen (the agenda is up before the meeting; handouts and 議事録 come later), and
    `summarize_meeting` trusts that list. `detect` now re-reads the list of every known meeting
    held in the last 7 days (`--refresh-days`, newest 5 per committee, METI via one index fetch)
    and `store.add_late_materials` adds what is new. A `done` meeting that gains a
    minutes/brief/compilation/handout/agenda paper gets `resummarise_requested` (see the
    next bullet); a late appendix alone does not — it is only ingested when the budget has
    room.
  - *The classifier dropped the papers.* `classify_material` used to default to `other`, which
    `_select_materials` never ingests, so OCCTO's numbered papers (`chousei_122_01.pdf`, linked as
    just their topic) were typed `other` and skipped even when listed. The default is now
    `handout`; `other` is only recognised boilerplate (`is_junk_material`: 名簿, 定義集, 配布資料一覧,
    …非公開について, 議事の取り扱い/公表, the venue map). Keep those patterns specific — a bare
    `非公開` or `取扱い` matches real papers ("非公開情報の…", "…の取扱いについて").
- **Where an update sits in the daily order: after every committee's newest pending meeting,
  before anyone's second-newest** (`store.UPDATE_DEPTH = 0.5`, a backlog depth between 0 and 1;
  moved-to-front still outranks it). It was *behind every never-summarised meeting* and measured at
  rank 291 of 291 — ~37 daily runs — behind a historical backlog (some of it from 2017), so a meeting
  that had just published its minutes waited weeks to be refreshed. Two limits on the rule: it
  applies to **breadth-first only** (the daily run, `--committee all`); a depth-first
  single-committee run — a backfill draining history — keeps updates after every pending meeting.
  And it is a single sort key (`_tier` in `pending_meetings`), so the Queue view, the run and the
  tests all agree; don't add a second ordering rule beside it.
- **The daily run does the trailing-12-months window before any older backlog** (breadth-first
  only; `store.RECENT_WINDOW_MONTHS`, `_age_tier` in `pending_meetings`). Backlog depth used to
  be per committee over *all* history, so a high-priority committee whose recent meetings were
  done (`chousei_jukyu`: 19 left, newest from 2017) took slot 1 every day with its oldest
  leftovers while priority-100 committees' current meetings (`kouikikeitouseibi` had ~20 from
  2025–26) waited. Now depth is measured *within* a recency tier, recent first, so every
  committee's current meetings go before anyone's old ones, then the old backlog drains in the
  same priority order. It is a tier, **not a cut-off** — nothing is excluded, so a committee
  with only old meetings still runs, just after recent work. Undated meetings count as old;
  moved-to-front still outranks the tier; a single-committee run ignores it. This is the one
  outer sort key above `_tier` — it composes with the update slot rather than being a rival rule.
- **A meeting is summarised only once it has been held and has a paper to read** —
  `store.meeting_readiness` → `ready` / `upcoming` / `awaiting` / `no_papers`, **derived** from the
  date, the document kinds on file, `materials_checked_at` and `index_note`, never stored (so it
  corrects itself and no row can stick). Committee pages post the agenda and handouts days
  *ahead*, so before this the daily run summarised papers for meetings that had not happened
  (`chousei_jukyu` 第123回, six days early) and then spent a second quota slot rewriting them
  when the late-paper requeue fired. Rules that are easy to break:
  - `upcoming` is `meeting_date >= today` (JST), not `>`: a run can precede a same-day meeting.
  - Only `CONTENT_KINDS` (minutes / brief / compilation / handout) make a meeting readable. An
    agenda lists what *will* be discussed and an appendix is a data sheet, so neither counts.
  - `no_papers` (EGC only) is the index's "nothing to read"; papers on file outrank it. See the EGC entry.
  - **"No documents on file" means *unknown*, not *none*.** Detection lists only the newest few
    meetings' documents; the other ~530 backlog meetings had no rows at all. Treating that as
    `awaiting` made the whole backlog unreachable (measured on the live DB: 532 of 643). So a
    meeting that has never been looked at (`materials_checked_at` NULL) or whose "nothing yet"
    look is older than `RELIST_DAYS` stays `ready`; `summarize_meeting` re-reads the page,
    summarises if something is there, and otherwise returns `deferred` and stamps the look —
    after which it is `awaiting` for a week. Which empty listing earns that stamp is the next bullet.
  - **An empty listing is a look only when the page was *read*; otherwise the row is
    `listing_blocked`.** `scraper.list_materials_ex` returns a `Listing` (the materials, `read`, and
    `error_kind`/`error_detail`/`error_url` when not read); `list_materials` is the thin wrapper that
    returns just the materials, for `detect`, the late-paper refresh and `backfill_materials`, which
    read `[]` as "found nothing". A meeting is **read** only when the pages that should hold its
    documents were fetched *and the meeting was found there*: EGC — the index or log page whose row is
    this meeting, plus the 配布資料 subpage when the row links one; METI — the index that links the
    meeting plus the meeting page (the energy-board backup returning its documents also counts as
    found); OCCTO — its `{num}.html`. **Read, nothing posted** (the row or page loaded and links no
    document) → `summarize_meeting` records the look (`mark_materials_checked`) and the gate defers
    the meeting for free until `RELIST_DAYS` have passed. **Not read** is everything else: any fetch
    failure (**a 404 included** — a page that is not there says nothing about the meeting's
    documents), an EGC row that no configured page carries, a METI meeting the index does not link
    when the backup has nothing either. A not-read listing records **no look** and spends **no
    retry**: the row gets `quality_flag='listing_blocked'` ("Could not read the committee page for
    第N回 (kind: detail) — will be retried"), `summarize_meeting` returns `'blocked'`, and, like
    `download_blocked`, it takes no slot, leaves a queued `gen_requested` in place and counts toward
    `_MAX_BLOCKED_ATTEMPTS`. It stays `ready`, so every run asks again. **Any recorded look clears
    the flag**, because a meeting the look then leaves `awaiting` would otherwise stay red for a week:
    that is a store rule, `store._record_look`, which both stampers go through —
    `mark_materials_checked` (the pipeline) and `add_late_materials` (`detect`'s late-paper refresh,
    so an agenda-only refresh clears it too). `error` goes back to `detected`, a `done` row keeps its
    state and its `updated_at`, `retry_count` is untouched, and another failure's flag is left alone;
    a new place that stamps `materials_checked_at` must use it. Things to keep in mind:
    (1) Before the split an empty list was ambiguous, so the meeting stayed `ready`, failed
    `no_sources` (the one charged failure that never bumps `retry_count`, so it never aged out) and took
    a `--max-per-run` slot every day — an EGC row with no ※ and no links yet (第621回), a METI
    `saisei_kano` page with no papers, a blocked OCCTO page all did, with ready meetings queued behind
    them never running. `no_sources` now needs a request (`gen_requested` / `--meeting`) to bypass
    the gate, and ends `'unsent'`. (2) A **partial** listing — an EGC row's own PDFs when its 配布資料
    page failed to load — is *not read*, and `summarize_meeting` records none of it: a paper on file
    would make the next run skip the read and summarise from a partial set. (3) Known cost of the
    404 rule: a meeting whose page never exists (a gap in OCCTO numbering, an EGC row no configured
    page carries) is `blocked` on every run, for ever; more than `_MAX_BLOCKED_ATTEMPTS` of them
    ahead of ready meetings in the worklist would end each round before it reached them.
    (4) `detect` and the materials backfill still read `[]` as "found nothing" and never stamp an
    empty one, so only `summarize_meeting` turns an empty page into an `awaiting` meeting.
  - `deferred` is free: no error, no retry spent, no notebook, no `--max-per-run` slot.
    `gen_requested` and an explicit `--meeting N` (`force=True`) override the gate; a `done`
    meeting is never re-gated (a late paper is a deliberate upgrade).
  - `reset_unready_summaries` runs in every `detect` pass: a `done` meeting dated today-or-later
    goes back to `detected` with its briefing/digest cleared (it describes the wrong thing), and
    a `no_sources` error for a not-ready meeting is cleared. It is idempotent and it is what
    carries the fix through the HF round trip; a date that arrives *after* the summary is how a
    summary can turn out to predate its meeting.
  - The Deep Dive shows `upcoming` / `awaiting` / `no_papers` statuses; a calendar (`policy_upcoming`) entry
    for a meeting the committee page already lists ahead is dropped so it is not two cards.
- **A late paper flags a meeting; it does not un-summarise it.** `resummarise_requested` is a
  separate column, not a state change: the meeting stays `done` and its briefing stays on the
  page while the re-run waits for quota (a minutes upgrade makes a *valid* briefing better, so
  hiding it for days would be a regression). `pending_meetings` leaves flagged meetings out by
  default — "pending" is also a count meaning *no briefing yet* — and `run` asks for them with
  `include_resummarise=True`, slotting them in by the rule in the next bullet and not counting them
  as breadth-first backlog depth. They share the `MAX_RETRIES` cap, so an upgrade
  that keeps failing cannot burn quota daily. Things that must stay true:
  - The run restores `done` after a failed/blocked/rate-limited re-run
    (`_keep_briefing_visible`) because the pipeline's failure paths set `error`/`detected`;
    a new failure path that skips this takes a good briefing off the page.
  - Success clears the flag **and** `synth_done`, so the committee synthesis re-reads the new
    briefing. `clear_generation_request` deliberately does not clear the flag (the pipeline
    calls it after failed attempts too); only a person un-queuing does (`withdraw_resummarise`).
  - `request_generation` ("queue to front") on a `done` meeting sets the flag too — a bare
    `gen_requested` on a done meeting is outside the worklist and would never be read.
- **Minutes land weeks late; a second, slower tier re-reads for them.** The 7-day window above
  has closed by then. `detect` also re-reads summarised, tracked meetings with **neither minutes
  nor a brief** (`store.watch_meeting_nums`): once at any age (lists were frozen at first sight,
  so an old meeting may already have minutes), then about weekly until 90 days after the meeting
  (`--watch-days`, 0 = off; 5 per committee per pass, after the recent tier). A committee that
  never publishes minutes therefore costs ~13 fetches per meeting, once, not a daily poll.
  `materials_checked_at` stamps every successful listing (found-nothing included) and
  `policy_material.first_seen_at` records when each document appeared, so publication lag per
  committee can be measured rather than guessed — rows recorded before the column are NULL.
- **A document is typed once, when first seen.** `record_meeting` skips a `pdf_id` it already has,
  so changing `classify_material` never changes stored rows. `policy reclassify` reports (and with
  `--apply` writes) what would change, and lists the summarised meetings that would gain a paper;
  it queues nothing unless `--queue` is given (that is a quota decision). It is also a
  Commands-pane entry (`reclassify`, backflow step 5, Apply and Queue both **off** by default): the
  first click is the report, the second is the write. Its log breaks the changes down by committee
  and names the meetings that would gain a paper (list capped at 60, alphabetical — so read the
  per-committee line, not the list, to see how far a run reached).
  - **`--queue` only acts on the run that re-types the documents.** The old kinds are gone after
    an apply, so a later run has nothing to diff and would queue nothing. Tick Apply and Queue
    together; if you applied without it, queue meetings one at a time (`policy queue`, which now
    works on a `done` meeting). `--queue` without `--apply` is refused (also in the pane's argv
    builder), and it flags tracked committees only — an untracked one's flag would light the
    "update queued" chip for work no run ever starts.
- **The Queue view is `pending_meetings`, not a second opinion.** `store.queue_snapshot` calls the
  very function `policy run --committee all` uses (tracked, breadth-first, upgrades included), so the
  order cannot drift from the run; a test pins that. Things that must stay true:
  - `DAILY_RUN_CAP` (12) mirrors the `policy.yml` default; `test_daily_run_cap_matches_the_workflow_default`
    fails if either changes alone. The real limiter is usually the NotebookLM daily quota, so the view
    says "first 12", never "will run".
  - `items` is the first 100 by rank **plus every update/retry/moved-to-front meeting wherever it
    ranks**. A plain cap hid the one `Update` meeting — it ranked 291 of 291 then — so the chip said 1
    and the filtered list said nothing (found in the running app, not by a test).
    Ranks are therefore non-contiguous; `withGaps` renders the "… N more …" marker.
  - "Drained" reads `summarised_at` / `resummarised_at`, stamped only on a *successful* summarise
    (`updated_at` is touched by other writes). Rows finished before the columns existed fall back to
    "done, touched recently, has a generation time" and carry `kind: null` (shown `SUMMARISED`).
  - A meeting is an *update* (not new) when it already had a briefing when the run started.
- **Backflow step numbers live in three places.** `commands.py` `order`, the numbered table in
  `docs/USER-GUIDE.md`, and the "steps 5, 6, 7, 9, 10, 12 and 13 are optional" sentence under it.
  Only the *presence* of each command in the guide is tested, so inserting a step (as
  `reclassify` did at 5) silently leaves the table numbering wrong unless you renumber it.
- **The Status table's "Update queued" chip needs the flagged meeting to be in the list it
  expands to.** `build_policy_status` therefore pins `resummarise_requested` meetings like errored
  ones (the 20-per-committee cap would trim an old flagged meeting first), and the chip's count
  comes from `updateQueued`, computed over every row — not from the capped `meetings` list.
- **The Commands pane draws its Backflow section from the selected *flow's steps*, not from the
  command group.** A `BACKFLOW` command that no `RECIPES` entry names exists in the API and the
  CLI but is never rendered — `reclassify` was merged that way and looked "missing" from the pane.
  `test_every_backflow_command_is_a_step_of_some_flow` guards it; a maintenance command that
  should not be in the guided order goes in the full flow's `optional=`.
- **`position:sticky` inside the padded, scrolling Commands pane offsets from the content box,
  not the pane's top edge.** With the pane's 22px top padding, `top:0` parks a sticky header 22px
  down at scrollTop 0, over the line below it. The header cancels the padding with a negative
  margin and uses `top:-22px`; change the pane's padding and both numbers move together.
- **`policy_upcoming` is no longer only the future.** `replace_upcoming` rewrites rows dated
  today-or-later (the calendar snapshot) but *keeps* past rows for `UPCOMING_HISTORY_DAYS`
  (90): they are the only record of untracked METI meetings that were held, and the weekly
  email reads them via `calendar_entries`. Every "upcoming" reader must filter
  `meeting_date >= today_jst()` — `list_upcoming` and the `export_web` SELECT do. A new
  reader that does `SELECT … FROM policy_upcoming` unfiltered will show held meetings as
  scheduled.
- **"Summarised this week" means `summarised_at`, never `updated_at`.** `summarised_at` is
  stamped only when `pipeline.summarize_meeting` sets `state="done"`. The migration does *not*
  backfill it, so meetings summarised before the column existed carry NULL and never appear
  under "Summaries now available" — they are only visible to the Queue view's fallback. Any new
  done-writer must set it too, or that meeting never shows up as newly summarised.
- **The weekly email is keyed on `meeting_date`.** Undated meetings never appear (the footer
  counts them instead), so meeting-date coverage (`policy dates`, OCCTO JSON, energy-board)
  is what decides what the email can show. The window is the 7 complete days ending
  *yesterday* (JST), so the Monday 12:00 JST run covers Monday–Sunday and never counts that
  day's meetings as held; a manual run mid-week covers the 7 days before it. A skipped
  Monday run is not caught up: windows are relative to the run date, not "since the last email".
- **`smtplib.SMTPException` is an `OSError`.** In `notify/mail.py` the server-reply branch
  (`SMTPResponseException`: bad credentials, rejected recipient — never retried) must come
  *before* the generic `(SMTPException, OSError)` branch (no reply: disconnect, DNS, timeout —
  retried), or an auth failure is retried three times. The error names the stage
  (connect/login/send) because a bare `SMTPServerDisconnected` otherwise says nothing about
  where the connection died; credentials are redacted from the server text.
- **Never use `smtp.login()` against Gmail.** It tries each advertised AUTH mechanism in
  turn and swallows every rejection but the last. Gmail rejects AUTH PLAIN (e.g. `535 5.7.8
  BadCredentials`) and then hangs up, so the AUTH LOGIN fallback raises
  `SMTPServerDisconnected` at login and the reply saying *why* is lost. The first weekly-email
  runs failed exactly like that on both 465 and 587, and port/TLS changes could not fix it.
  `mail._authenticate` sends one mechanism through `smtp.auth()`, so the reply comes through
  (with a Gmail hint per code). Also: SMTP from the office network is intercepted (no AUTH or
  STARTTLS advertised), so test sending from Actions, not locally.

- **An EGC index row can say "nothing to read" (`policy_meeting.index_note`).** A row is
  date | 第N回 | 議事要旨 | 議事録 | 配布資料 | 動画, and the `※` remarks sit in the **last (動画 =
  video) cell**: `※書面開催` / `※非公開開催` (written or closed meeting) and `※削除` / `※削除済み`
  all explain why there is *no video*. `削除済み` means the **recording** was taken down, never the
  papers: the rate-review page's 第35回 is `※削除済み` and still links its 議事要旨, 議事録 and
  配布資料. A written meeting with no links used to fail `no_sources` on every run (emsc_emsc
  第619回, with no retry ever spent, so it took a slot each day). `parse_egc_index` now reads the
  remark, `detect` stores it, and `meeting_readiness` returns `no_papers`, so such a meeting
  leaves the worklist and the queue (the export labels it, and `reset_unready_summaries` clears
  errors already on file). Things to keep in mind: (1) the remark is judged on the **row**, not
  the label: any of the three is `no_papers` only when the row links no document at all, and a row
  that links papers gets no note (`※書面開催` with a 議事要旨 PDF or 配布資料 page, 第617回, is
  summarised). `no_papers` is the **only** note. PR #102 first read `削除` as "documents removed"
  whatever the row linked, which dropped 35 of 39 rate-review meetings whose papers were all still
  there, so don't add a note that outranks links. A stored `index_note='removed'` from that
  version may linger in old databases and means nothing: compare with `NO_PAPERS`, never
  `index_note is not None`. Only the next full read of the main index rewrites it (see (3) and
  (4)), so it can linger for up to `INDEX_NOTES_REFRESH_DAYS`; it is ignored meanwhile.
  (2) **Documents on file outrank the note** in `meeting_readiness`
  (order: upcoming, papers on file → ready, `no_papers`, awaiting). A meeting already mid-pipeline,
  or errored while owning a notebook, stays in the worklist for `resume` / retry, and
  `reset_unready_summaries` leaves real errors on a noted meeting that has papers alone. For the
  same reason `summarize_meeting` has no shortcut on the note: a requested meeting bypasses the
  gate, so with nothing readable on file it must read the page rather than trust a note that is
  only as fresh as the last full read of the index. (3) The ※ remarks are only in the page
  **body**, which a 304 does not send, so a conditional check reads none. `detect` stays
  conditional (any change to the page — a new meeting, a remark added or dropped — breaks the 304
  and is read then) and forces a full read of an EGC index only when
  `policy_committee.index_notes_at` is NULL (first pass after the column appeared, or a new
  committee: this is the backfill) or older than `store.INDEX_NOTES_REFRESH_DAYS` (30; a safety
  net against a stale validator, not how changes are found). A 200 that arrives on its own also
  restarts the clock; a 304 or a failed fetch does not. Each read is a request against the EGC
  host's allowance (16 per 5 minutes), so keep it rare. (4) Notes are re-derived only from the
  committee's **main index** (`committee.url`), which on EGC lists just the current fiscal year,
  and only when that index is read in full, so the next full read (not "the next `detect`") is
  what rewrites or clears one. A changed page breaks the 304 and is read the same day, which is
  how a document posted later clears its note and returns the meeting; a stale value on a page
  that has not changed (the retired `removed`, or a change a stale validator hides) waits for the
  `INDEX_NOTES_REFRESH_DAYS` read. A row that has moved to a log page is never read for notes
  again and **keeps its last one** (which is why (2) matters). (5) Whatever counts or re-lists
  meetings has to honour the note too. The committee rollup (`build_committees_payload`,
  given `material_kinds` by *both* `build_policy_catalog` and `build_policy_snapshot`, whose
  SELECTs therefore carry `materials_checked_at` and `index_note`) leaves a `no_papers` meeting
  out of `pending` and `error`, as its card does; `meetings_missing_materials` and
  `recent_meeting_nums` skip an unsummarised one, because `detect`'s listing that finds nothing is
  never stamped, so every catch-up would repeat it as a forced index fetch. A `done` meeting is never
  judged by its note, and the watch tier reads only `done` ones. All three readiness derivations
  in `export_web` go through `_row_readiness`: don't add a fourth. EGC only: METI and OCCTO
  indexes may carry similar notes, which nothing reads yet.

## Streamlit dashboard

- **The HF Space runs the same `app_main` as local, so its writes must be switched off by hand.**
  The Space's DB is a throwaway copy that is never pushed back, and its fetches come from
  HF's network. `_hosted()` (true when HF sets `SPACE_ID`) hides the committee manager and the
  Generate buttons; any new write control must check it too. Add-by-URL's `probe_url` fetches
  only METI / OCCTO hosts (`_PROBE_DOMAINS`) — it runs on pasted input, so don't widen it.
- The `_cache_buster` args are **underscore-prefixed, so Streamlit excludes them from cache
  keys** — the inline comments claiming they key the cache are wrong. Refresh works only
  because the sidebar button calls `st.cache_data.clear()`; don't remove that explicit clear.
- The Drivers/Analyses loaders (`_jepx_area`, `_fuels`, `_analyses`) live in `read.py` beside the
  one `@st.cache_resource` `_db_session`; `legacy.py` used to hold a second cached session. The
  `met_*` keys in `i18n.py` look unreferenced but are built as `T(f"met_{key}")` by
  `metric_labels()`; `tests/test_i18n.py` checks both those and every literal `T("...")` key,
  since `T()` silently falls back to printing the key.
- Chart components load D3 + Google Fonts from CDNs inside iframes — offline/dev-container runs
  render empty charts. D3 is pinned with an SRI hash (`components/_util.D3_SCRIPT`), so bumping
  its version without recomputing the hash blanks every chart. Every value templated into that
  iframe HTML goes through `html.escape` (titles) or `js_json` (payloads), and
  `tests/test_components.py` feeds all four charts hostile input — route anything new the same
  way.
- `capacity_data.py` is hand-curated — new OCCTO auction results require a code edit; tests
  check shape, not freshness.

## Tests & CI

- **CI green ≠ safe for the crons**, so `tests/test_cli.py` runs every `python -m repower.cli`
  line found in the workflows with its real arguments (and all I/O stubbed), renders `--help`
  for every command, and checks every import inside `cli.py` resolves (commands import what
  they use when they run, so a rename breaks only that command). A new workflow command whose
  implementation isn't stubbed in its `stubs` fixture fails there on its first network call;
  add the stub rather than weakening the guard.
- The brand gates (`tests/test_brand.py` and CI's "No brand trace" step) scan every tracked
  path and file, with only `CLAUDE.md` allowed. They build the word at runtime so they carry no
  trace themselves; keep it that way in any new check. A docs leak happened once before the
  gates covered docs (2026-07-03).
- `tests/conftest.py`'s `policy_db` fixture is a fresh DB with the committee catalog synced; start
  new policy tests from it. Tests that must patch something before the sync still build their own.
  Tests are hermetic by monkeypatching the lowest-level I/O boundary (`http_cache._do_get`,
  `subprocess.run`) — keep new tests network-free the same way.
- **Patch the lowest primitive, not a convenience wrapper.** `scraper._fetch` is now a thin
  wrapper over `_fetch_ex`; a test still monkeypatching `_fetch` silently does **real network
  I/O** and passes on a live 304 instead of failing loudly. Patch `_fetch_ex` — it covers both
  seams. The same hazard appears whenever a patched hot path grows a new inner function.
- The CLI reconfigures `stdout`/`stderr` to UTF-8 at import (`cli.py`). Without it the `═`
  banners, Japanese committee names and em dashes raise `UnicodeEncodeError` on a Japanese
  Windows console (cp932) *mid-command*, which reads as a crash in the scrape rather than in
  the printing.
- `ruff` runs E, F, I, B and UP (`pyproject.toml`), and CI runs `mypy` over every module in
  `src/repower` with `check_untyped_defs`, `strict_equality`, `warn_unused_ignores` and
  `no_implicit_reexport`; keep both clean. So import names from their defining module
  (`matplotlib.ticker.MaxNLocator`, not `plt.MaxNLocator`), and delete a `# type: ignore` once
  it stops suppressing anything. mypy checks 3.12 syntax because numpy's stubs need it; the
  runtime floor is 3.11. Read a BeautifulSoup link with `scraper.href_of(a)`, not `a["href"]`,
  which bs4 types as possibly multi-valued.
- **Declare model columns as `Mapped[...] = mapped_column(...)`, never bare `Column()`.**
  SQLAlchemy 2.1 types a bare `Column` comparison as `bool`, which fails mypy wherever it is
  used. Mind nullability: `mapped_column` makes a non-Optional annotation `NOT NULL`, while
  bare `Column` defaults to nullable — annotate `| None` unless the column is a primary key or
  says `nullable=False`, or `create_all` builds a different schema. Column annotations use
  `dt.date`/`dt.datetime` because several models have a column named `date`.
- Local dev: use `.venv` (Python 3.12) — the PATH `python` is 3.9 without deps.

## Docker & deployment

- **The Dockerfile serves two build contexts.** The final `space` stage COPYs an `app.py` that
  exists only in the deploy dir `sync-space.yml` assembles, so local builds must stop at
  `--target base` (`docker-compose.yml` does). Dependencies install before `src/` is copied, and
  the image runs as the non-root `repower` user; keep both.
- `sync-space.yml` mirrors its deploy dir onto the Space (`delete_patterns=["*"]`): any file on
  the Space that the deploy dir doesn't contain is deleted on the next sync (`.gitattributes`
  excepted). Add Space-only files to `space/`, never through the Hub UI. The sync
  (`.github/scripts/sync_space.py`) then waits for Hugging Face to rebuild and start the app, and
  fails the run on a build or runtime error — the upload alone succeeds before the build begins.
- `web-deploy.yml` fingerprints the pulled DB to skip identical automated (`workflow_run` /
  `schedule`) rebuilds, and those automated runs fail hard on a failed pull; a missing DB gets
  a per-run-unique `nodb-*` fingerprint (only reachable via push/dispatch bootstrap now).
- Actions are pinned to commit SHAs (`@<sha> # vN`); Dependabot's `github-actions` updates keep
  the SHA and comment in step, so edit pins through it or by hand in that same format. Every
  workflow declares `permissions:` (`contents: read`, plus Pages for `web-deploy.yml`) — give a
  new workflow the same.
- **Every install is pinned by `constraints.txt`** (`pip install ... -c constraints.txt` in each
  workflow and the Dockerfile; the Space sync ships it). It is resolved for what CI and the image
  run — CPython 3.11 on x86-64 Linux — so regenerate it with the command in its header, never by
  hand. `pyproject.toml` keeps ranges; the lock picks versions. Floating installs are how
  SQLAlchemy 2.1 reached CI and the crons untested. Dependabot bumps the pins weekly.
- **Dependabot bumps one pin at a time without re-resolving.** A major that another package caps
  (streamlit's `websockets<17`, notebooklm-py's `filelock<4`) just makes the lock
  unsatisfiable, so close it and add a Dependabot `ignore` rule naming the cap. CI installs only
  `[dev]`, so its "Constraints resolve for every extra" step dry-runs the lock against all
  extras; without that step, the filelock bump passed CI and would have broken the policy
  cron's install. When pip's `ResolutionImpossible` lists requirements that don't actually clash
  (`yfinance` needs `platformdirs>=2.0.0`, the lock pins `==4.11.15`) and the pinned release is
  only hours old, the runner saw a stale PyPI index: re-run the job before debugging.
- **Three places describe the workflows; a test keeps them honest.** The "What runs automatically"
  table in `docs/USER-GUIDE.md`, `AUTOMATED_RUNS` in `web/src/lib/guideContent.ts` (the in-app
  guide) and the README's "CI workflows" list all restate `.github/workflows/`. Nothing generates
  them, so `tests/test_workflow_docs.py` compares each to the workflow files: every workflow needs
  a row, its cron and JST time must match, and every `repower` command it runs must be named in
  its row. Merging a workflow change (a new step, a new cron) without touching the three fails
  CI by design — that is the reminder, not a flaky test.

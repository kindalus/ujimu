# Ujimu operations runbook

This runbook captures the MVP operational checks required before production use. Keep secrets in environment variables or a secret manager; never commit `.env` files.

Launch roadmap note: live payments are not part of the first launch scope. The first deployment runs anonymously when no OTP delivery channel is configured; account login becomes available per channel when SendGrid email and/or Twilio SMS configuration is complete.

## Health and readiness

- Public liveness: `GET /healthz`
  - Returns only `{ "ok": true, "service": "ujimu" }`.
  - Use it for load balancer or process liveness checks.
- Admin readiness: `GET /api/admin/ops/readyz`
  - Requires an authenticated admin session.
  - Returns safe booleans and numeric counts only.
  - Does not expose filesystem paths, secret values, cookies, JWTs, OTPs, or provider credentials.

Readiness checks include database access, data-directory write access, operational-log write access, applied migration count, and secrets required by enabled features. Billing secrets are not required while subscriptions are disabled; the OTP pepper is not required while no OTP channel is configured.

## Public SEO identity

- Set `NUXT_PUBLIC_SITE_URL` to the canonical HTTPS origin; production uses `https://ujimu.com`.
- Verify `/robots.txt`, `/sitemap.xml`, `/favicon.svg`, `/site.webmanifest`, and `/ujimu-social.png` after every public deployment.
- Fetch `/` with a non-browser crawler user agent and confirm that title, description, canonical, Open Graph, and Twitter Card tags are present in the initial HTML.
- Private and operational pages plus `/api/**` must return `X-Robots-Tag: noindex, nofollow`.
- The social image is a 1200 × 630 PNG. Social platforms may cache older previews after a deployment even when the origin HTML is correct.

## Operational logs

Operational logs are written as JSON Lines files under:

```text
<UJIMU_DATA_DIR>/logs/operational/operational-YYYY-MM-DD.jsonl
```

Each line is one sanitized JSON object. Logs may include event category, event name, severity, specialist ID, safe outcomes, counts, provider names, and error codes. Logs must not include raw questions, answers, OTP codes, session cookies, JWTs, webhook secrets, document contents, or full email/phone contact values.

## Required and recommended secrets

Configure these outside source control:

- `UJIMU_SESSION_SECRET` — required for readiness. Signs session cookies and the anonymous quota cookie, and keeps both valid across restarts.
- `UJIMU_OTP_PEPPER` — required for readiness. Keeps OTP verification working across restarts.
- `UJIMU_OTP_PROVIDER` — global OTP provider: `direct`, `twilio-verify`, or `disabled`; omission means `direct`, while unknown values fail closed.
- `UJIMU_SENDGRID_API_KEY` and `UJIMU_SENDGRID_FROM_EMAIL` — together enable email OTP delivery in `direct` mode; `UJIMU_SENDGRID_FROM_NAME` defaults to `Ujimu`.
- `UJIMU_TWILIO_ACCOUNT_SID`, `UJIMU_TWILIO_AUTH_TOKEN`, and `UJIMU_TWILIO_FROM_PHONE` — together enable Twilio Messaging SMS OTP delivery in `direct` mode.
- `UJIMU_TWILIO_VERIFY_SERVICE_SID` — required with Account SID and Auth Token in `twilio-verify` mode; it must identify an existing Verify Service and start with `VA`.
- `UJIMU_SUBSCRIPTIONS_ENABLED` — defaults to `false`; set to `true` only when individual subscription pages, APIs, quota upgrades, and billing are ready for launch.
- `UJIMU_COMPANIES_ENABLED` — defaults to `false`; set to `true` only when company pages, APIs, quota, and private-specialist access are ready for launch.
- `UJIMU_BILLING_WEBHOOK_SECRET` — required for readiness only when `UJIMU_SUBSCRIPTIONS_ENABLED=true`; live Appy Pay and Stripe/VISA integrations are post-launch.
- `UJIMU_ADMIN_CONTACTS` — required to grant the single `admin` role.
- `UJIMU_PASSKEYS_ENABLED` — set to `true` to expose passkey registration and login.
- `UJIMU_PASSKEY_RP_ID` — WebAuthn relying-party ID; required in production when passkeys are enabled.
- `UJIMU_PASSKEY_RP_NAME` — user-visible relying-party name; required in production when passkeys are enabled.
- `UJIMU_PASSKEY_ORIGIN` — exact origin used for WebAuthn verification; required in production when passkeys are enabled.
- `UJIMU_DATA_DIR` — storage root for SQLite, specialties, trash, and logs.
- `UJIMU_DB_PATH` — optional SQLite override; defaults under `UJIMU_DATA_DIR`.
- `UJIMU_CONFIG_DIR` — mutable application configuration directory; defaults to `~/.config/ujimu` and stores Pi `auth.json`, `models.json`, and `settings.json`.
- `UJIMU_PI_BUNDLE_DIR` — optional override for bundled Pi resources; defaults to `config/pi` and stores product skills, tools, extensions, and seed config files.
- `UJIMU_PI_CONVERSION_ENABLED` — legacy/manual conversion endpoint flag; the normal ingestion worker no longer depends on this flag.
- `UJIMU_PI_INGESTION_ENABLED` — set to `true` only where admins may let the ingestion agent convert `raw/` into `converted/` and ingest into specialist wikis.
- `UJIMU_PI_INGESTION_PROVIDER` and `UJIMU_PI_INGESTION_MODEL` — optional model override shared by ingestion, administrative derivation, answer-alignment judgement, attribution, and derived-page repair jobs. The independent control answer and repaired-candidate answer continue to use the default chat model.
- `UJIMU_PI_INGESTION_THINKING_LEVEL` — optional reasoning override for ingestion, answer judgement, attribution, and derived repair; accepts `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. Missing or empty input preserves `defaultThinkingLevel` from `<UJIMU_CONFIG_DIR>/settings.json`; invalid input aborts session creation. The Pi SDK may clamp a valid level to the selected model's capabilities.
- `UJIMU_PI_CHAT_ENABLED` — set to `true` only where user consultations may call the Pi chat runner.
- `UJIMU_SEMANTIC_RETRIEVAL_ENABLED` — defaults to `false`; set to `true` only after the verified E5 model cache has been provisioned under `<UJIMU_DATA_DIR>/models/transformers`.
- `UJIMU_WIKI_INDEX_ENABLED` — defaults to `false`; `true` queues a wiki reindex after every job that writes the wiki, at startup and on admin request (see [Automatic wiki indexing](#automatic-wiki-indexing)).
- `UJIMU_WIKI_INDEX_PYTHON` — Python of the pre-installed venv; the image sets it to `/opt/llm-wiki-index/bin/python`.
- `UJIMU_WIKI_INDEX_TIMEOUT_MS` — indexing timeout; defaults to `1800000` (30 minutes). Invalid values fall back to the default.
- `UJIMU_WIKI_INDEX_MAX_RSS_MB` — RSS limit watched by Node, which kills the indexer's process group above it; defaults to `1000`.
- `UJIMU_WIKI_INDEX_BATCH_SIZE` — embedding batch size passed to the indexer as `LLM_WIKI_BATCH_SIZE`, from 1 to 256; defaults to `4`. Always keep it explicit in the env file.
- `UJIMU_ANSWER_COMPONENTS_ENABLED` — defaults to `false`; `true` adds clarification options and deadline lists to chat answers. Components are validated on the server and stored with the answer in `message_components`; stored components keep showing in history when the flag is turned off.
- `UJIMU_PI_CONVERSION_MAX_MARKDOWN_BYTES` — legacy/manual conversion endpoint maximum validated Markdown size; defaults to `1048576`.
- `UJIMU_PI_PIPELINE_STALE_PROCESSING_MINUTES` — retry age for stale conversion/ingestion processing records; defaults to `30`.

## Local semantic retrieval

`UJIMU_SEMANTIC_RETRIEVAL_ENABLED=true` adds a local semantic fallback after exact fingerprint and trigram Dice matching. It uses `Xenova/multilingual-e5-small` with INT8 weights, a score threshold of `0.92`, and a top-two margin of `0.003`. The runtime never downloads a model and never calls an external embedding service. If startup loading or inference fails, chat continues with lexical retrieval and admin readiness reports `semanticRetrievalReady: false`. Startup warm-up is bounded to 30 seconds and each semantic lookup to 5 seconds.

Before enabling the flag, copy the public model cache into this exact shape:

```text
<UJIMU_DATA_DIR>/models/transformers/
  Xenova/multilingual-e5-small/
    config.json
    tokenizer.json
    tokenizer_config.json
    onnx/model_int8.onnx
```

Verify `model_int8.onnx` before restart:

```text
SHA-256  4d24e2bc01a447951524466ef533e52944bf48509e6552810bcee1a2711cb02c
```

Candidate embeddings remain in a bounded in-memory cache without question text. Current-question embeddings are discarded after lookup. Semantic matching considers at most 500 recent grouped candidates in the selected specialist and filters quarantined wiki paths before ranking.

### Wiki excerpts

With the same flag, each question first searches `<specialist>/db/wiki-index.sqlite`, the index written by the llm-wiki `wiki_index.py` script, and the prompt receives the six best sections outside `sources/` and `laws/` instead of the retrieval hints. The search is bounded to 5 seconds and reads the index read-only. It returns nothing, and the hints run as before, when the index is absent, has other settings, has malformed vectors, is locked by a writer, the model fails, or any `wiki/**/*.md` page (other than `index.md` and `log.md`) differs from it. Only failures log, with the code `WIKI_EXCERPTS_FAILED`; an absent or out-of-sync index logs nothing.

Without `UJIMU_WIKI_INDEX_ENABLED=true`, any ingestion, derivation or derived-page repair puts the index out of sync and turns excerpts off for that specialty until `wiki_index.py index` is run again. With it, the server keeps the index in sync (next section). Excerpts are only read with `UJIMU_SEMANTIC_RETRIEVAL_ENABLED=true`, so automatic indexing is useless without it.

### Automatic wiki indexing

With `UJIMU_WIKI_INDEX_ENABLED=true` the server queues a reindex after every final state of an ingestion or derivation job, after an accepted derived-page repair, once per eligible specialty at startup (after the model warm-up) and on the admin button «Reindexar wiki» (a full rebuild, same-origin admin only). One run at a time, offline, with `nice -n 10`, `oom_score_adj=1000` (Linux), a Node watchdog on the child's RSS and a process-group kill on timeout, RSS limit, deletion or hard reset. A failed indexing never fails the main job; the result is stored in `<specialist>/ingest/wiki-index.json` and shown on the specialist page with a hint and whether the index is in sync.

Runbook (container):

- Before the first image of this feature, keep the current one: `podman tag localhost/ujimu:latest localhost/ujimu:previous`. Build off the lab host by default and move the image with `podman save` and `podman load`.
- First deploy and any change of the flag, without a rebuild: `podman stop ujimu-prod`, `podman rm ujimu-prod`, `UJIMU_ALLOW_RECREATE=true scripts/container/create.sh prod`, `podman start ujimu-prod`. `deploy.sh` only restarts, and the env file and `--restart=on-failure` are fixed at create time; `redeploy.sh` always rebuilds. The restart policy only applies to containers created after this feature.
- Rollback: `UJIMU_IMAGE=localhost/ujimu:previous` with the same recreation.
- Activation: set `UJIMU_WIKI_INDEX_ENABLED=true` and, always explicit, `UJIMU_WIKI_INDEX_BATCH_SIZE=4` in `prod.env`, then recreate. Before activating: semantic retrieval must be on; run `ls -ln specialties/*/db` and remove, or give to `ujimu`, indexes created by hand; the S20 and S22 measurements must be green and recorded here.
- Emergency stop: set `UJIMU_WIKI_INDEX_ENABLED=false` and recreate. To kill a run now, get the Python pid with `podman top ujimu-prod pid args` and run `podman exec ujimu-prod sh -c 'kill -9 -<pid>'`; the result is `WIKI_INDEX_KILLED`.
- After a `rss_limit` kill: set `UJIMU_WIKI_INDEX_BATCH_SIZE=2` in `prod.env` and recreate.
- Manual runs always pass the batch size, because the skill defaults to 32: `podman exec ujimu-prod env LLM_WIKI_BATCH_SIZE=4 LLM_WIKI_OFFLINE=1 /opt/llm-wiki-index/bin/python -I /app/config/pi/skills/llm-wiki/scripts/wiki_index.py index --root <root> --model-dir <modelDir>`.
- A kill during the final commit (timeout, `rss_limit`, cancel or emergency stop) can leave a hot rollback journal (`wiki-index.sqlite-journal`) that the read-only readers cannot clear. Excerpts then fail and the admin card shows the index as out of date until the next run, which recovers it: use «Reindexar wiki».
- Smoke test of a built image, without network: `scripts/container/smoke-wiki-index.sh <image> <model-dir>`. The model folder is copied first, so pass a copy or the live folder; the live volume is never relabelled.

The image installs the venv in a separate build stage from `config/llm-wiki-index/requirements.txt` (hashes, `onnxruntime==1.24.3`, Python 3.13); `uv` exists only in that stage. The skill is pinned by the full commit SHA in `config/pi/llm-wiki.ref`, and `scripts/check-llm-wiki-index.mjs` fails the build when the skill's index constants or batch handling no longer match what the server reads.

The user accepted two high-severity dependency advisories until a compatible safe release exists:

- https://github.com/advisories/GHSA-f88m-g3jw-g9cj
- https://github.com/advisories/GHSA-xcpc-8h2w-3j85

`npm run audit:high` permits only those two advisory chains and rejects every other high or critical finding. It also fails when either accepted advisory disappears, forcing removal of the stale exception during the safe dependency upgrade.

## OTP delivery configuration

`UJIMU_OTP_PROVIDER` selects one global mode:

- `direct` preserves the existing independent SendGrid email and Twilio Messaging SMS channels. It is also the default when the selector is absent.
- `twilio-verify` exposes SMS only and requires a valid Account SID (`AC…`), Auth Token, and Verify Service SID (`VA…`). Create and configure that Verify Service in Twilio before deployment. Ujimu references it in `/v2/Services/{ServiceSid}/Verifications` and `/VerificationCheck`; it does not use `UJIMU_TWILIO_FROM_PHONE` in this mode.
- `disabled` exposes no OTP channel. Unknown selector values also fail closed.

Incomplete provider configuration leaves OTP unavailable. Ujimu then exposes anonymous consultation only and hides new-login controls; already valid sessions remain accepted. Provider failures and malformed responses return generic errors without exposing Twilio response bodies or credentials. Local contact/IP request limits and verification-attempt limits remain active alongside Twilio Verify protections.

Official provider references:

- https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send
- https://www.twilio.com/docs/messaging/api/message-resource#create-a-message-resource
- https://www.twilio.com/docs/verify/sms
- https://www.twilio.com/docs/verify/api/verification
- https://www.twilio.com/docs/verify/api/verification-check

## Launch feature flags

`UJIMU_SUBSCRIPTIONS_ENABLED` and `UJIMU_COMPANIES_ENABLED` are strict opt-in flags. Omitted values are treated as `false`. Disabled page and API routes return `404`, their links and controls are hidden, and existing billing/company records remain dormant. Enabling a flag restores the existing code path without migrating or deleting data.

## Passkey configuration

Passkeys are disabled unless `UJIMU_PASSKEYS_ENABLED=true`. In development, passkey configuration may default to `localhost`, `Ujimu`, and `http://localhost:3000`. In production, configure the RP ID, RP name, and origin explicitly; passkey endpoints fail safely when enabled but not configured.

Passkeys require the correct browser origin and HTTPS in production. OTP continues to be the fallback and recovery path after passkeys are added or removed.

The admin readiness endpoint reports only passkey booleans such as enabled/configured status. It must not expose RP IDs, origins, challenges, public keys, credential IDs, or WebAuthn payloads.

## Ujimu configuration and bundled Pi resources

Mutable Ujimu Pi configuration lives under `<UJIMU_CONFIG_DIR>`, defaulting to `~/.config/ujimu/`. On startup, Ujimu creates this directory when it is missing and seeds only missing files from the bundled Pi directory:

```text
<UJIMU_CONFIG_DIR>/
  auth.json      # seeded from config/pi/auth.json.sample
  models.json    # seeded from config/pi/models.json
  settings.json  # seeded from config/pi/settings.json
```

Versioned Ujimu Pi resources live under `config/pi/`: product skills, extensions, tools, and the seed copies of the three mutable config files. Do not move product skills, extensions, or tools back under the repository `.pi/` directory: Pi CLI reserves `.pi/` for project-local developer runtime configuration and will auto-discover resources there during development.

Keep real `auth.json` files out of Git. If a local environment previously used `.pi/auth.json`, copy the credentials to `<UJIMU_CONFIG_DIR>/auth.json`. Pi `auth.json` environment references must use explicit `$ENV_VAR` interpolation, for example `"key": "$OPENROUTER_API_KEY"`; a bare uppercase value is treated as a literal key by current Pi releases.

Ujimu exposes a closed bundle of three product skills from `config/pi/skills/`:

- `llm-wiki` builds and maintains the auditable OKF-backed specialist wiki across the `raw/`, `converted/`, and `wiki/` layers.
- `unslop` removes generic AI-writing patterns and keeps generated prose direct and natural. Specialist initialization requires each generated `AGENTS.md` to invoke it before the final consultation answer without changing grounded facts, legal meaning, citations, or output structure.
- `research` defines a primary-source-first research workflow that records cited findings in a repository Markdown file. Loading this skill does not add a background-agent executor to Ujimu; that capability remains outside the current runtime.

The Pi resource loader disables implicit skill discovery and then loads this directory explicitly. Global or user-installed skills are therefore not available to Ujimu sessions and cannot override a bundled skill through a name collision.

The bundled `llm-wiki` skill is an external, generated copy under `config/pi/skills/llm-wiki/` and is intentionally ignored by Git. `npm run dev`, `npm test`, `npm run typecheck`, and `npm run build` run `npm run skills:sync` first, copying the skill only when it is missing. Refresh the local copy explicitly with:

```bash
npm run skills:update
```

By default the updater clones `https://github.com/kindalus/skills.git` and copies `skills/llm-wiki`. Use `UJIMU_LLM_WIKI_SOURCE_DIR` for a local checkout, or pin a branch, tag, or commit with `UJIMU_LLM_WIKI_REF` for reproducible builds.

The `unslop` and `research` snapshots are versioned because their confirmed official source is the local global skill installation and no remote distribution source exists. To refresh them, review the upstream changes and copy the complete directories, including auxiliary files:

```bash
rm -rf config/pi/skills/unslop config/pi/skills/research
cp -R ~/.agents/skills/unslop config/pi/skills/unslop
cp -R ~/.agents/skills/research config/pi/skills/research
```

### Pi agent workspace and tools

Ujimu now uses the Pi agent directly instead of wrapping file tools with a virtual `/data` mount or per-task allowlist. Each Pi session runs with its real current working directory set to the selected specialist root directory. Prompts and manifests refer to real relative paths such as `raw/`, `converted/`, `wiki/`, `AGENTS.md`, and `ingest/state.json`.

Pi tools are scoped by task. Ingestion has file tools (`read`, `edit`, `write`, `grep`, `find`, `ls`) without `bash`, plus the restricted `copy_raw_to_converted` passthrough tool, the read-only `sha256_file` tool, and the `prepare_pdf_ocr`, `render_pdf_ocr_page`, `confirm_pdf_ocr_page`, and `publish_pdf_ocr_markdown` tools. Its path policy keeps `raw/` immutable, blocks direct PDF writes to `converted/`, and blocks wiki publication until visual coverage passes. The manual conversion task retains only the local DOCX converter plus normal file tools for supported non-PDF formats. Ujimu loads its explicit skill bundle from `config/pi/skills`, bundled extensions from `config/pi/extensions`, and mutable configuration from `<UJIMU_CONFIG_DIR>`; it does not discover skills from global agent directories.

If production needs a stronger isolation boundary, provide it outside the Pi harness, for example by running the application or tool execution in a container, VM, or equivalent runtime with the intended specialist directory mounted as the workspace.

### Persistent consultation sessions

Consultation context is stored separately from the canonical SQLite history under:

```text
<UJIMU_DATA_DIR>/pi/chat-sessions/
  anonymous/<specialist-id>/<session-id>/
  registered/<specialist-id>/<conversation-id>/
```

Each conversation directory is private to the application user and contains the active Pi JSONL, non-content metadata, and a temporary recovery journal only while a turn is pending. Treat the whole tree as sensitive because JSONL files contain user questions, generated answers, and tool context. Never expose this directory through Nginx or include its paths in API responses or logs.

Anonymous sessions become inaccessible after 24 hours without a committed turn. Registered sessions become inaccessible after 30 days; their visible SQLite history remains and is used to reconstruct a less rich Pi session when the conversation resumes. Startup reconciliation handles interrupted turns, and an hourly in-process cleanup removes expired directories. Explicit conversation deletion removes its registered JSONL before deleting SQLite history. Specialist deletion removes all anonymous and registered session directories for that specialist.

SQLite remains sufficient for product-history recovery. Backing up the Pi session tree is optional: omitting it loses native tool and compaction context but not registered conversation history. If it is backed up, apply the same access controls as the SQLite backup.

### Derived-answer quality verification

After a completed answer consults one or more `wiki/derived/*.md` pages, Ujimu schedules a private quality check for the first observed revision and for a deterministic 10% sample of later eligible answers. Scheduling and all model work happen after the client stream completes.

The default chat model produces an independent control answer under a code-enforced policy that blocks `wiki/derived/`. The ingestion model then assigns one of five alignment levels. `FIEL` and `MUITO_ALINHADO` end the check. `ALINHADO`, `POUCO_ALINHADO`, and `NAO_ALINHADO` trigger a separate attribution pass; a derived path is quarantined only when that pass identifies a negative contribution and the path belonged to the original read set.

Quarantined paths are removed from retrieval hints and blocked by the normal chat file policy. Repair runs in `.ujimu/verification/<verification-id>/`, which contains copies of `AGENTS.md`, `wiki/`, and `converted/` but no `raw/`. The ingestion model may recreate the affected derived pages and add new non-derived wiki Markdown pages backed by existing converted material. It cannot edit other existing wiki pages or write converted/raw content.

A repaired candidate is answered by the default model and judged again by the ingestion model. Only `FIEL` or `MUITO_ALINHADO` promotes the staged files and releases quarantine. Missing official evidence records `needs_admin_source`; failed or rejected repair keeps the previous page quarantined. Verification jobs retry at most three times. Full answers and conversation context are transient SQLite job data and are cleared at every terminal outcome; retained records contain only status, alignment, sanitised reasons, page paths, and revision hashes.

No public or admin API exposes verification payloads. Inspect aggregate status directly in SQLite only during controlled operations, and never copy questions or answers into operational logs.

### Agent-owned conversion during ingestion

The normal source-processing path is now owned by the `llm-wiki` skill inside the ingestion agent session. The agent converts each pending source from `raw/` to `converted/<raw relative path>.md`, then ingests only from `converted/` into the OKF-compliant `wiki/`. Ujimu validates the resulting manifest, converted file paths/hashes, wiki page paths, and citation shape before updating `ingest/state.json`; it does not validate conversion fidelity or source content.

The legacy non-PDF conversion utilities and `/conversion/run` endpoint remain for transitional/manual use, but the background ingestion worker does not call them.

## Manual PDF conversion

PDFs are not converted through `/conversion/run`. A pending PDF records `PDF_CONVERSION_REQUIRES_INGESTION` without creating Markdown. Run normal ingestion instead so every PDF page passes local OCR, visual confirmation, coverage validation, and atomic publication.

## Pi conversion, ingestion, and consultation smoke test

Run this smoke path only in a configured non-production environment with `<UJIMU_CONFIG_DIR>/auth.json` present outside source control or credentials provided through environment variables, and with the Pi enable flags set deliberately. Before production, run it with the exact provider/model configuration intended for production; a successful smoke with a temporary model proves the pipeline shape, not the final production model choice.

1. Upload a small official source through the admin console.
2. Click `Executar ingestão` and confirm that the ingestion agent creates or updates `converted/<original filename>.md`, then updates `wiki/`.
3. Confirm that the wiki source pages trace to both the original uploaded file and the converted file, while chat citations still reference the original uploaded file.
4. Ask a scoped chat question and confirm that the response streams. If the agent emits well-formed citations, confirm that the UI shows them; if citations are missing or malformed, confirm that the answer still renders without citation entries.
5. Review admin audit events and specialist-local agent logs; do not log source contents, prompts, answers, or secrets outside the intended agent-session log.

## Source excerpts

Clicking an article in the "Fontes" card calls `GET /api/specialists/:id/source-excerpt?sourceFile=raw/<file>&articleRef=<text>`. The endpoint reads only `converted/<raw_path>.md` of a usable source in the specialist ingestion state, follows the same access rules as the chat, spends no quota and writes nothing to the database. Every failure after the request shape is checked is the same 404; the reason stays internal.

Access logs: the reverse proxy (Nginx) and the container runtime (Podman) record the full request line, so the query string, with `raw/<file>` and the article reference, appears in their access logs. Treat those logs as sensitive and keep their retention aligned with the rest of the request logs. Application logs carry only `{ code }` under the message `[ujimu] source excerpt unavailable`, with the codes `SOURCE_EXCERPT_PATH_OUTSIDE` and `SOURCE_EXCERPT_TOO_LARGE` (warnings) and `SOURCE_EXCERPT_ACCESS_FAILED`, `SOURCE_EXCERPT_STATE_FAILED` and `SOURCE_EXCERPT_READ_FAILED` (errors); never a file name, reference or content.

Rollback: the feature has no flag. Redeploy the previous image, whose tag is recorded at deploy time in this document's deployment notes; if slice 81 shipped in the same deploy, that rollback also removes it. Without that, remove the article buttons from `pages/index.vue` and rebuild.

Coupling with slice 81: the article structure that decides the Law and Code parts comes from the converted Markdown that the `llm-wiki` skill produces. After any change to `config/pi/llm-wiki.ref` or the skill, repeat this structure probe (title lines only, no source text) and compare the markers and article counts with the previous run:

```sh
grep -nE '^ {0,3}#{1,6}[[:space:]]' "$UJIMU_DATA_DIR"/specialties/*/converted/*.md | grep -iE 'artigo|republica|aprova'
```

Do not include company specialties in the probe unless explicitly authorised.

## SQLite backup

The default SQLite database is `<UJIMU_DATA_DIR>/db/ujimu.sqlite`. Prefer the `sqlite3` shell backup command so the backup is consistent while the app may be running:

```bash
sqlite3 "$UJIMU_DATA_DIR/db/ujimu.sqlite" ".backup '$UJIMU_DATA_DIR/backups/ujimu-$(date -u +%Y-%m-%dT%H-%M-%SZ).sqlite'"
```

Store backups outside the application host when possible. Protect backups as sensitive data because they may contain contacts, subscriptions, chat history, analytics, and audit records.

## SQLite restore

Stop the application before restoring. Restore to a new file first, then move it into place after validation:

```bash
sqlite3 "$UJIMU_DATA_DIR/db/ujimu-restored.sqlite" ".restore '$UJIMU_DATA_DIR/backups/ujimu-backup.sqlite'"
sqlite3 "$UJIMU_DATA_DIR/db/ujimu-restored.sqlite" "PRAGMA integrity_check;"
```

If the integrity check returns `ok`, replace the active database while the app is stopped:

```bash
mv "$UJIMU_DATA_DIR/db/ujimu.sqlite" "$UJIMU_DATA_DIR/db/ujimu.sqlite.before-restore"
mv "$UJIMU_DATA_DIR/db/ujimu-restored.sqlite" "$UJIMU_DATA_DIR/db/ujimu.sqlite"
```

Restart the app and check `/healthz` plus `/api/admin/ops/readyz`.

## Production reverse proxy

The public `https://ujimu.com` deployment terminates TLS in Nginx and proxies to the Podman container on `127.0.0.1:3010`. Keep the upstream bound to loopback, preserve streaming with `proxy_buffering off` on `/api/chat`, enable Gzip for text assets, and enable HTTP/2 in the TLS server with `http2 on;`. Validate every change with `nginx -t` before reloading Nginx.

## Podman container deployment

Ujimu provides a single Podman-compatible image with production and test profiles. The same image is configured at runtime by env files and host volume mappings.

Build the default local image:

```bash
scripts/container/build.sh
```

Default image tag: `localhost/ujimu:latest`. The image also carries the wiki-indexing venv at `/opt/llm-wiki-index` (about 170 MB). Override with `UJIMU_IMAGE` when needed. The Podman build excludes the local generated `config/pi/skills/llm-wiki/` copy from the build context and lets `npm run build` sync it inside the build stage. Pass `UJIMU_LLM_WIKI_REF`, `UJIMU_LLM_WIKI_REPO`, or `UJIMU_LLM_WIKI_SUBDIR` to `scripts/container/build.sh` to pin the external skill source used by the image.

Profile defaults:

| Profile | Container | Host port | Ujimu config host dir | Ujimu data host dir |
| --- | --- | --- | --- | --- |
| `prod` | `ujimu-prod` | `3000` | `/srv/ujimu/prod/pi` | `/srv/ujimu/prod/data` |
| `test` | `ujimu-test` | `3001` | `/srv/ujimu/test/pi` | `/srv/ujimu/test/data` |

Inside the container both profiles use:

```text
/home/ujimu/.config/ujimu
/home/ujimu/.local/share/ujimu
```

The image creates and runs as internal user/group `ujimu:ujimu`, listens on internal port `3000`, defaults `TZ=Africa/Luanda`, sets `UJIMU_DATA_DIR=/home/ujimu/.local/share/ujimu`, sets `UJIMU_CONFIG_DIR=/home/ujimu/.config/ujimu`, and keeps bundled Pi resources under `/app/config/pi`. It includes OCRmyPDF, Poppler, qpdf, Tesseract, and Portuguese/English language data for the local PDF OCR foundation; no separate external PDF converter is installed. It exposes a `/healthz` Dockerfile healthcheck.

Create real env files from the examples, keeping secrets out of Git:

```bash
cp config/container/prod.env.example config/container/prod.env
cp config/container/test.env.example config/container/test.env
```

Alternatively point scripts at an external env file:

```bash
UJIMU_ENV_FILE=/secure/path/prod.env scripts/container/deploy.sh prod
```

Lifecycle scripts:

```bash
scripts/container/create.sh prod|test    # create network, dirs, and stopped container; fails if container exists
scripts/container/deploy.sh prod|test    # create if missing, otherwise restart
scripts/container/redeploy.sh prod|test  # build, replace container, start; preserves host data
scripts/container/remove.sh prod|test    # remove only the target container
```

The scripts create missing profile host directories with `mkdir -p`, but never delete Ujimu config or data directories, images, networks, env files, or secrets. Reverse proxy, TLS, DNS, certificates, and CI/CD automation are intentionally outside this deployment slice.

The test profile enables existing fake/no-op auth delivery and mock billing paths while keeping Pi conversion, ingestion, and chat enabled for validation. Do not put real external auth, payment, or communication provider secrets in `test.env`.

For first launch, do not require live Appy Pay, Stripe/VISA, or SendGrid configuration. Those provider integrations are planned for post-launch work.

## Deployment quality gate

Every change should pass:

```bash
npm ci
npm test
npm run typecheck
npm run build
npm audit --audit-level=high
```

The GitHub Actions workflow mirrors this quality gate.

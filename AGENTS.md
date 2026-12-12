# Instazap: notes for coding agents

Zero-dependency Node 22 (ESM), `node:sqlite`, vanilla ES-module frontend, no build step. Start with `node --disable-warning=ExperimentalWarning server/index.js [--mock-meta] [--no-open]`. Tests: `npm test`.

## Map

- `server/index.js` entry, single-instance via port bind. `app.js` wires everything, admin-server security (Host, cookie, CSRF header, Origin, CSP).
- `routes.js` all `/api/*` routes. `http.js` router, static serving confined to `web/`.
- `publisher.js` the state machine: draft, scheduled, validating, converting, uploading, processing, ready_to_publish, publishing, published, failed, canceled. Steps: `stageCreate`, `stagePoll`, `stagePublish`, `stageReconcile`.
- `meta.js` Graph client. `buildContainerRequest` is the only place that decides trial vs regular.
- `public.js` the only server exposed through the tunnel. `tunnel.js` cloudflared, ngrok, manual.
- `media.js` ffprobe validation and ffmpeg convert (NVENC first). `assets.js` library.
- `secrets.js` DPAPI store. `redact.js` secret scrubbing for all logs and stored API traces.
- `autoreply.js` optional module, off by default. `insights.js` analytics. `tz.js` timezone math. `db.js` schema, versioning and settings. `profiles.js` data folder and account profiles. `igsync.js` imports existing Instagram posts. `cli.js` automation front end (writes drafts/schedules; the running app publishes).
- `preflight.js` the checks (credentials, quota, Trial cap, tunnel, content, video, storage, scheduler, duplicate), run at schedule time and before create/publish; also learns the Trial Reel cap. `experiments.js` A/B experiments: `analyze` is pure, `collect` takes the 1/6/24/48 h snapshots.
- `mock-meta.js` fake Graph API for tests and `--mock-meta`.
- `web/js/pages/*.js` one module per sidebar page; `web/js/lib.js` shared UI helpers.

## Invariants (do not break)

- Never fall back from Trial to regular Reel. A trial request always carries `trial_params`; a regular one never does.
- Call `media_publish` only for a persisted container that Meta reports `FINISHED`. Create a second container only if the first is `EXPIRED` or `ERROR`. A polling timeout is not a failure.
- Ambiguous publish errors go to reconcile, never to a blind retry.
- The first live publish needs the typed confirmation (`live_confirmed_at`).
- Tokens never leave `secrets.js` except into the Meta client; register any new secret with `redact`.
- Auto-reply uses the publishing token only when no separate `reply_token` is saved; a saved one always wins and stays independent. Auto-reply never touches Meta subscriptions.
- Data lives outside the program folder (`profiles.js`). Schema changes bump `SCHEMA_VERSION` in `db.js` and add a `MIGRATIONS` step; an older database is backed up first and a newer one is refused. Never rewrite data in place without a migration.
- Each account profile is its own data folder; the server restarts onto it (`index.js`). Imported Instagram posts (`ig_media`) are read-only and are never mixed into `posts`.
- The public server serves only `/healthz`, `/v/<token>`, and `/webhook` when auto-reply is on.
- Editing content (video, caption, kind, graduation, cover) clears the stored container and prepared file; after `publish_started_at` is set content can no longer change.
- `findPublished` never adopts a media id another post already owns, and never matches on an empty caption.
- Use the live quota from Meta, not a constant.
- Preflight runs before a container is created and before `media_publish`; a post waits (status `scheduled` with `next_check_at`) only when the scheduler started it (`autoRuns`) and Meta or preflight reported a limit, never for a hand-started publish. Never add a path that publishes without the `duplicate` check.
- Experiment snapshots are never back-filled: a checkpoint that was not taken near its due time is stored `missed`. Unavailable metrics stay null, never 0.
- The CLI never reads secrets (`getMeta` is null), so it only runs local preflight checks; the running app does the rest.
- New tables are additive (`CREATE TABLE IF NOT EXISTS`, `SCHEMA_VERSION` not bumped) so a rollback still opens the database. A column change to an existing table still needs a migration.
- Rendering and conversion use the GPU (NVENC) when available; fall back to CPU only when it is not, and say so.

## Conventions

- Keep the change small; no new dependencies. Add a test next to non-trivial logic (`test/*.test.js`, helpers in `test/helpers.js`).
- Frontend: tokens in `web/styles.css`, 4px grid, weights 400/500, one accent, no gradients or glows, inline SVG icons from `lib.js`.

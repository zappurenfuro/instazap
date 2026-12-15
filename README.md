# Instazap

[![CI](https://github.com/zappurenfuro/instazap/actions/workflows/ci.yml/badge.svg)](https://github.com/zappurenfuro/instazap/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 22.13+](https://img.shields.io/badge/node-%E2%89%A522.13-339933)
![Dependencies: none](https://img.shields.io/badge/dependencies-none-brightgreen)
![Windows](https://img.shields.io/badge/platform-Windows-0078D6)

**A self-hosted Instagram Reel publisher for one creator.** Upload a video, write a caption, choose **Trial Reel** or regular Reel, then publish now or schedule it. It uses only Meta's official Graph API, runs on your own PC, binds to `127.0.0.1` and needs no npm packages.

![Publisher with the Reel preview](docs/publisher.png)

## Features

- **Trial Reels and regular Reels** through the official API, with `MANUAL` or `SS_PERFORMANCE` graduation. A rejected Trial Reel is never silently published as a regular one.
- **Local uploads**: drag and drop, several videos at once, ffprobe checks against Instagram's specs, and conversion only when a file needs it (NVENC on NVIDIA GPUs, CPU otherwise).
- **Planner and scheduler**: calendar and queue views, drag-to-reschedule, drafts, bulk scheduling across days, a time zone you choose (default Asia/Jakarta) and a persistent scheduler with a missed-schedule policy.
- **Safe publishing**: every step is saved, so a restart resumes where it stopped. An ambiguous publish is checked against your recent Instagram posts before anything is retried, so a Reel is never posted twice.
- **A/B experiments**: post two to six variations of a Reel with a shared caption, cover and start time (Trial or regular), read each one's Instagram insights at 1, 6, 24 and 48 hours, and see which is ahead and why, with the real numbers.
- **Preflight checks** when you schedule and again right before publishing: token, quota, Trial Reel limit, tunnel, video, disk space, scheduler and duplicates. Temporary problems are retried or waited out; a Reel is never posted twice.
- **Live quota meter, publishing history and analytics** (Instagram insights, with a clear explanation when the permission is missing).
- **Optional auto-reply and auto-DM** for comments. It uses the account you connected (or a separate token if you prefer) and only asks for your app secret. Off by default; switching it on or off never touches your Meta subscriptions.
- **Your whole account, not just new posts**: existing Instagram posts are imported (read-only) into History, Analytics and the Auto-Reply target list. A custom cover is shown everywhere in the app.
- **Several accounts**: add another account from the sidebar for a completely fresh setup and switch between them.
- **In-app Help** with a step-by-step guide to creating the Meta app, connecting it, publishing and updating.
- **GUI-only setup**: paste a token in Settings, test it, pick the account. Credentials are encrypted with Windows DPAPI and never reach the browser, logs or errors.
- **Windows launcher** with a desktop shortcut and no terminal window.
- **Temporary media hosting** behind a free tunnel (Cloudflare quick tunnel, ngrok, or your own URL) that serves only random, expiring links.

| Planner | History |
| --- | --- |
| ![Planner](docs/planner.png) | ![Publishing history](docs/history.png) |

![Overview](docs/overview.png)

## Start

Download the latest zip from [Releases](https://github.com/zappurenfuro/instazap/releases) and unzip it anywhere, or clone this repository.

Requirements: Windows, Node.js 22.13 or newer, ffmpeg and ffprobe (Settings can install them with winget). An NVIDIA GPU is used for conversions when present (NVENC), otherwise the CPU.

1. Run `launch\Create-Shortcut.ps1` once to put an **Instazap** shortcut on your Desktop.
2. Double-click it. The dashboard opens at <http://127.0.0.1:4787>. `launch\Stop-Instazap.cmd` stops it.
3. Open **Settings**, paste your Meta access token, press **Test connection**, pick the account, press **Save**.

The shortcut opens the dashboard with a one-time launch key (`launch.key` in the data folder); opening the bare address in a browser shows a 403 on purpose. Everything is configured in the GUI. Credentials are stored encrypted with Windows DPAPI (current user only) in `secrets.json` in the data folder and are never sent to the browser, logs or error messages.

Scheduled posts publish only while Instazap is running. If the app was closed at the scheduled time, Settings > Schedule decides whether it publishes late or is marked failed once it is more than the grace period overdue.

### Where your data lives, and updating

Everything (token, database, uploaded videos, every account) is kept in `%LOCALAPPDATA%\Instazap`, outside the program folder. To update, unzip the new release anywhere, start it, and it picks your data up and upgrades it in place; nothing needs to be filled in again. Before a database upgrade a copy is saved to `backups\` in that folder, and a release never edits data written by a newer one. Releases before 1.1 kept data in `<program folder>\data`; it is copied across once on the first start and the old folder is left untouched. Set `INSTAZAP_DATA` to use another folder.

## Publishing a Trial Reel

Publisher > upload > caption > keep **Trial Reel** on > choose graduation (**Manual** keeps it a trial until you share it in the Instagram app; **Automatic** uses `SS_PERFORMANCE`) > **Publish** or **Schedule**.

- The first live publish asks you to type `PUBLISH`. Nothing real is sent before that.
- If Meta rejects a Trial Reel, the post fails with Meta's reason. It is **never** retried as a regular Reel.
- Meta exposes no field that says whether a Reel is currently a trial, so History shows "requested" and says "cannot be verified" for trials. Check the Trial reels tab in the Instagram app.
- Meta gives no separate Trial Reel quota. The quota meter shows the live API publishing limit.
- **Verify with Meta** creates a container and waits for processing but never publishes, so you can test a file before scheduling it.

## How videos reach Instagram

Trial Reels require Meta to download the video from a public `video_url`. Instazap starts a small second server (port 4788) that serves only random, expiring links such as `/v/<43 characters>.mp4`, then exposes it through a free tunnel (Cloudflare quick tunnel, ngrok, or a URL you provide). The admin dashboard is never exposed. Before giving Meta a link, Instazap checks that the tunnel answers. Links expire after 6 hours and are revoked after processing.

**A permanent address on your own domain** (Cloudflare DNS): run `cloudflared tunnel login`, `cloudflared tunnel create instazap` and `cloudflared tunnel route dns instazap instazap.example.com`, then in Settings > Public tunnel choose **My own https URL**, enter `https://instazap.example.com` and the tunnel name `instazap`. Instazap runs that tunnel itself; the webhook callback is `https://instazap.example.com/webhook`.

Install `cloudflared` (or ngrok) yourself; Instazap does not touch an existing tunnel for another app, since it uses its own port.

## Auto-reply and auto-DM (optional)

Off by default. When off, `/webhook` does not exist and nothing is changed on Meta's side, so your other host keeps working. Turn it on in **Auto-Reply**, add your Meta app secret (the account and token come from Settings; you can save a separate reply token if you want the two kept independent), and point the Meta webhook `comments` field at the callback URL shown there. Campaigns match keywords and send a public reply and a private-reply DM (one per comment, within 7 days).

- A Cloudflare quick-tunnel URL changes on every launch, so Meta would need updating each time. Use ngrok with a static domain or your own domain for a stable callback.
- Meta's documentation says nothing about comments, webhooks or private replies for Trial Reels, but comment campaigns on Trial Reels have been seen working in practice, so they show as Active like any other. Still send yourself a test comment after changing the setup.
- Instazap cannot see what Meta has saved, so after you enter the callback URL there press **I updated it in Meta**. When the live URL later differs (a new quick tunnel address after a restart), Auto-Reply shows a warning and the sidebar item gets a dot until you update Meta and confirm again.
- **Templates**: in New campaign choose **Save as template**; later start a campaign from it (or from the Templates list) instead of retyping the keywords and replies. `--like` in the command line also accepts a template name.
- Only one callback URL per Meta app object exists, so switching between hosts means changing it in the Meta dashboard. Instazap never edits your subscriptions.

## Automation (command line)

`launch\instazap-cli.cmd` (or `npm run cli --`) lets scripts and agents such as Claude Code queue posts without the dashboard login key. It writes into your data folder and the running app does the publishing, so Instazap must be open at the time.

```powershell
# save a draft only
launch\instazap-cli.cmd post --video clip.mp4 --caption "text"
# publish as soon as the app picks it up (~1 minute), as a regular Reel, and wait for the result
launch\instazap-cli.cmd post --video clip.mp4 --caption-file caption.txt --regular --now --wait
# schedule (app time zone), as a Trial Reel with automatic graduation
launch\instazap-cli.cmd post --video clip.mp4 --caption "text" --trial --graduation SS_PERFORMANCE --at 2026-12-20T18:00
# attach an auto-reply campaign copied from an existing one
launch\instazap-cli.cmd post --video clip.mp4 --caption "text" --now --keywords BLENDER --like "Blender Master"
launch\instazap-cli.cmd campaign --keywords BLENDER --like "Blender Master" --post <post id>
launch\instazap-cli.cmd status <post id>
```

Running `post` with `--now` or `--at` counts as the one-time live-publish confirmation, so no word has to be typed. Without them it only saves a draft. Other options: `--cover image.jpg`, `--feed`, `--reply`, `--dm`, `--exact`.

### Managing posts

```powershell
launch\instazap-cli.cmd list                              # scheduled posts, soonest first (--status draft|scheduled|published|failed|canceled|all, --limit N)
launch\instazap-cli.cmd show <id>                         # one post with its timeline
launch\instazap-cli.cmd edit <id> --caption "new" --cover new.jpg --trial --graduation SS_PERFORMANCE
launch\instazap-cli.cmd edit <id> --regular --feed --no-cover --video other.mp4
launch\instazap-cli.cmd reschedule <id> --at 2026-12-21T09:30     # or --shift +90m / -2h / +1d, or --now
launch\instazap-cli.cmd duplicate <id> --caption "variant" --at 2026-12-22T18:00
launch\instazap-cli.cmd cancel <id> [<id> ...]
launch\instazap-cli.cmd preflight [<id>]                  # the checks that need no account token; the app runs the rest
```

Ids may be shortened to any unique start of 6 or more characters. `edit` takes the same time options as `reschedule`; a draft given a time becomes scheduled.

### Bulk changes

```powershell
launch\instazap-cli.cmd bulk edit --status scheduled --from 2026-12-20T00:00 --to 2026-12-27T23:59 --caption-file new.txt --trial
launch\instazap-cli.cmd bulk reschedule --ids a1b2c3d4,e5f6a7b8 --shift +1d
launch\instazap-cli.cmd bulk reschedule --status scheduled --at 2026-12-20T18:00 --every 6h   # re-space them in order
launch\instazap-cli.cmd bulk duplicate --ids a1b2c3d4 --caption "second take"
launch\instazap-cli.cmd bulk cancel --status scheduled --dry-run                              # preview, change nothing
```

Select posts with `--ids` or `--status` plus an optional `--from/--to` window. Each post gets its own result, so one refusal does not stop the rest.

### JSON for agents

Add `--json` to any command. Stdout is exactly one document: `{"ok": true, "command": "list", "result": ..., "messages": [...]}` with the post, posts or per-id `results`. On failure it is `{"ok": false, "error": {"message": "...", "kind": "usage|user|..."}}` and the exit code is 1. `ok` is also false when a post is `failed` or `canceled`, or any per-id result failed. Times are shown in the app time zone as `scheduledLocal` and as UTC epoch milliseconds in `scheduledAt`.

### Experiments

```powershell
launch\instazap-cli.cmd experiment create --name "Hook test" --variant a.mp4 --variant b.mp4 --caption "shared" --trial --stagger 10 --primary views --at 2026-12-20T18:00
launch\instazap-cli.cmd experiment list
launch\instazap-cli.cmd experiment show <id>        # (alias: compare) checkpoints, result and the reasons
launch\instazap-cli.cmd experiment edit <id> --caption "new" --primary reach
launch\instazap-cli.cmd experiment cancel <id>
```

`--variant` is repeatable (2 to 6); `--variant-caption` gives a variation its own caption. The numbers are collected by the running app, never by the command line.

## A/B experiments

Variations are ordinary Reels that share a caption, cover and start time (`--stagger` minutes apart), so they use the normal publishing path, preflight checks and quota. Readings are taken at 1, 6, 24 and 48 hours after each Reel was published, only while Instazap is open and within a window of that age; a reading that was missed is recorded as missed and never back-filled, because a later number is not comparable. The result uses the latest checkpoint at which every published variation has a reading, ranks on the metric you picked (views, reach, interactions, shares or saves per 100 views, average watch time, skip rate) and lists the numbers behind the call, the other metrics that point the other way, and whether the lead held across checkpoints. A lead of at least 15% with 100+ views is "clear", 5% with 30+ views "small", anything else a tie. These thresholds are rules of thumb, not a significance test. Trial Reel insights are not documented by Meta: whatever Instagram returns is shown, and a missing number is a dash, never zero.

## Preflight checks

Run when you schedule (a problem Instazap can wait out is a warning; one that will not fix itself blocks) and again before each publish. Checks: Instagram account and token, publishing quota, Trial Reel limit, tunnel, caption and settings, video compatibility, free disk space, scheduler health and duplicates. Recoveries that are safe are automatic: the tunnel is started, a transient Meta error is retried, and a full quota or Trial Reel limit puts a scheduler-started post back to waiting with the time it will try again (up to 6 hours, or 36 when the slot time is known). Meta does not publish the Trial Reel cap; Instazap learns it from the first refusal and shows it on Overview. A post that already has an Instagram id is never published again, nor is an identical Reel (same video, type and caption) that went out in the last three days. Hand-started posts fail at once instead of waiting.

## Analytics

Covers Reels published here and Reels that already existed on the account. It shows when the numbers were last fetched. Refresh from Instagram runs on the server one Reel at a time, so each Reel's numbers appear as they arrive and it carries on if you leave the page; Settings > Analytics can limit it to the newest N Reels (off by default). Click a Reel for a popup with all its numbers and a refresh for just that Reel. Click a column heading (Views, Reach, Reposts, ...) to sort by it; Reels without that number always stay at the bottom. **Export CSV** saves the table as shown, in the current sort order, with more than the numbers: local weekday and hour posted, hashtags, trial graduation, scheduled time, video length, resolution and size, engagement rate and other ratios, watch completion, views rank, and what the auto-reply campaign for that Reel did (comments matched, replies and DMs sent, failures). Fields that depend on the video file or the scheduler are blank for Reels posted outside Instazap.

**Skip rate** (share of views that left in the first 3 seconds; Meta calls it estimated) is fetched for Reels. **Followers**: Meta offers no follower count per Reel, so Instazap reads your account's follower count every 6 hours (and on each refresh) and shows the change around each Reel's posting (when posted, after 24 hours, after 7 days). It is the whole account's change, not attributed to that Reel, and it only starts counting from the first reading. Uses official insights (`views`, `reach`, `likes`, `comments`, `shares`, `saved`, `total_interactions`, average watch time). It needs the `instagram_manage_insights` permission; if the token lacks it, the page shows the exact steps instead of zeros. Meta does not document insights for Trial Reels.

## Safety

- Binds to `127.0.0.1`. Requests need a session cookie, a custom header and a matching origin, and a loopback `Host` header (CSRF and DNS-rebinding protection).
- The Meta client talks only to `graph.facebook.com` and `graph.instagram.com`.
- Uploaded file names are ignored; files are stored under generated names inside `data\library`.
- A post is published only from a container Meta reports as `FINISHED`. Ambiguous publish failures are reconciled against your recent media before anything is retried, so a Reel is not posted twice.

## Develop

```
npm test            # 40+ tests against a mock Graph API, real ffmpeg, real DPAPI
npm run start:mock  # app + simulated Meta, data in data-mock, nothing reaches Instagram
```

See [AGENTS.md](AGENTS.md) for the code map.

## Known limits

- Real Trial Reel publishing has not been exercised against Meta in this repository; the request shape follows Meta's documentation.
- Meta's published quota numbers conflict (100 or 50 posts per 24 h); the app always uses the live value.
- Resumable upload cannot carry `trial_params`, which is why a public URL is required.
- One post is processed at a time, so a long conversion can delay another post's poll or publish. Overdue scheduled posts under `publish_late` all start at once after downtime.
- Instagram Login tokens (`IG...`) expire after about 60 days and are not refreshed automatically; replace the token in Settings. Unified Login system-user tokens are not affected.
- ngrok is only found on PATH or in the WinGet package folder; ffmpeg and cloudflared also in Program Files.

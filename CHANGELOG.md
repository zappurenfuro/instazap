# Changelog

## Unreleased

- A permanent address on your own domain: Settings > Public tunnel > My own https URL now takes an optional Cloudflare tunnel name, and Instazap starts that tunnel itself. Changing a tunnel setting now closes the tunnel opened with the old one. The webhook callback then stays the same across restarts.
- Fix: the Cloudflare quick tunnel showed "is not reachable from this machine yet" when Cloudflare was slow to publish the new address (several minutes, seen from 15 December 2026). Instazap gave up after about 30 seconds and asked for another address, which started the wait again. It now keeps the tunnel open, says that it is waiting, and switches to Running when the address starts working (it gives up after 30 minutes). A scheduled post waits for it; "Publish now" tells you to try again once the tunnel shows Running.

## 1.2.5

- Fix: Settings > Test connection could report "No Instagram account could be discovered" for a working connection, when the token cannot list its accounts and the Instagram User ID had been typed by hand. It now checks the saved account.
- Fix: the profile picture broke after a few days, because Instagram's picture links expire. It is now renewed when Instazap starts and every few hours, and a broken one is not drawn.

## 1.2.4

- Analytics is less cluttered and fits without side-scrolling on a laptop-width window. The change sits under its number and only appears when something moved (the grey equals signs are gone), only one column draws comparison bars (the one you sort by, views at first), long watch totals show in hours, a Reel says "Updated" only when it is older than the last refresh, and the Trial Reel note moved below the table.
- Fix: a watch time or skip rate that moved too little to show no longer draws an arrow reading "0.0".

## 1.2.3

- Analytics: every number now has an arrow showing how it moved since the reading before the last refresh. Green up or down arrow means better or worse (up is green, down is red; for skip rate lower is better, so a drop is green), a grey equals sign means unchanged. The change amount sits next to the arrow and hovering shows when the earlier reading was taken. It also appears in a Reel's detail. The first reading of a Reel has nothing to compare with, so it shows no arrow. One new table is added alongside the existing ones; no data changes.

## 1.2.2

- Planner: a canceled Reel is now drawn in red, like a failed one, instead of the yellow of a scheduled one. Right-click it, or open it, and you can Delete it for good (the video stays in your library). Variations that belong to an experiment cannot be deleted one by one; delete the experiment instead.

- Posts you delete on Instagram are now noticed. "Sync from Instagram" removes deleted posts that were made elsewhere from History, and marks Reels published from Instazap as "Deleted on Instagram" (the record stays, with its Open link removed). They are left out of Analytics, experiment numbers and the duplicate check. Only Instagram's "does not exist" answer counts, so a token problem or a network error never marks anything. Detection needs a sync that reached the end of your account (up to 1000 posts).
- Fix: on a wide screen the Overview stretched its "Next up" and "Recent results" panels into empty boxes to match the taller quota column. Stacked panels now keep their own height everywhere.
- Fix: the Planner offered "Open in Publisher" and "Duplicate as draft" on posts that came from Instagram, which could only fail. Those posts now only offer "Open on Instagram".
- Fix: a request body that was valid JSON but not an object, a malformed address, an unreadable date, or a bulk request without ids returned an internal error (500); they are now a clear 400.

## 1.2.1

- Fix: the Trial Reel cap Instazap learns from a refusal is now only held for 24 hours. Meta's cap is not a constant (one account was refused at 18 Trial Reels in a day, then at 10 the next), so a number learned once could have blocked posts Meta would accept. After 24 h Meta decides again.

## 1.2.0

- A/B experiments (new Experiments page): 2 to 6 Reel variations share a caption, cover and start time, as Trial or regular Reels. Instagram insights are read at 1, 6, 24 and 48 hours after each Reel is published, and the page names the leading variation with the real numbers behind it. A missed reading is marked missed, never back-filled. Uses only what Instagram returns.
- Preflight checks when scheduling and right before publishing: account and token, quota, Trial Reel limit (learned from Meta's first refusal), tunnel, video, caption, disk space, scheduler and duplicates. Temporary problems recover by themselves: the tunnel is started, a quota or Trial Reel limit makes a scheduled post wait (up to 6 h, 36 h when the slot time is known) instead of failing. A Reel is never published twice. Overview shows the checks; the Publisher has Run checks.
- Command line: `list`, `show`, `edit`, `reschedule`, `duplicate`, `cancel`, `bulk`, `preflight` and `experiment`, and `--json` on every command for scripts and AI agents.
- No data changes: three new tables are added alongside the existing ones, so existing accounts, tokens and posts are untouched and an older version still opens the database.

## 1.1.3

- Fix: when Meta refuses a Trial Reel because its API cap is reached (error 2207078), the publish now fails once with Meta's message instead of being re-sent four times as "ambiguous". The Overview quota card counts Trial Reels published in the last 24 h and shows when the oldest leaves the window.
- Analytics: skip rate metric for Reels, and an account follower history (a reading every 6 hours) shown per Reel as followers when posted / +24 h / +7 d, also in the CSV. The change is account-wide, not attributed to the Reel.
- Analytics CSV export now includes local weekday/hour, hashtags, trial graduation, scheduled time, video length/resolution/size, engagement and per-view ratios, watch completion, views rank and auto-reply campaign results.

## 1.1.2

- Auto-Reply: campaigns on Trial Reels show as Active (comments on them were confirmed to work), instead of "Armed, unverified".
- Auto-Reply: warns, on the page and with a dot in the sidebar, when the live callback URL is not the one you last confirmed in Meta, which is what happens after every restart with a quick tunnel.
- Auto-Reply: campaign templates. Save the wording once, start new campaigns from it. The command line's `--like` accepts templates too.
- Analytics: a Reposts column, sortable columns (click a heading) and Export CSV.
- Fix: pressing `?` repeatedly opened one shortcuts dialog per press; shortcuts are now ignored while any dialog is open.

## 1.1.1

- Analytics refresh runs in the background on the server: rows update as each Reel is fetched, it continues when you open another page, and stops early if Instagram refuses (token, permission, rate limit). Optional "only refresh the newest N Reels" setting, off by default.
- Click a Reel in Analytics for a popup with every metric, when it was fetched, and a refresh for that Reel.

- Command-line interface (`launch\instazap-cli.cmd`) for automation: drafts, scheduling/immediate publishing, campaigns, status. No dashboard key needed.

## 1.1.0

- Existing Instagram posts are imported (read-only) and appear in History, Analytics and as Auto-Reply targets. Refreshed on connect, every six hours and with Sync from Instagram.
- A custom cover is used as the picture for the post everywhere in the app, not only on Instagram.
- Analytics shows when the numbers were last fetched, per Reel and overall.
- Auto-Reply uses the connected account and token by default; only the app secret is needed. A separate reply token is still possible.
- Account profiles: add another account from the sidebar for a fresh setup and switch between accounts.
- Help page: how to create and connect the Meta app, publish, schedule, set up auto-reply, and update.
- Data moved to `%LOCALAPPDATA%\Instazap` and the database is versioned: a new release keeps and upgrades your data (backup first). Data from 1.0.0 is copied across on first start.
- Layout: page header controls line up with the content edge; encoder dropdown aligned; more room in the sidebar footer.

## 1.0.0

First release.

- Trial Reel and regular Reel publishing through the official Instagram Graph API (v27.0), with MANUAL and SS_PERFORMANCE graduation and no silent fallback to a regular Reel.
- Local uploads with ffprobe validation and automatic conversion only when needed (NVENC on NVIDIA GPUs).
- Temporary media hosting behind a free tunnel (Cloudflare quick tunnel, ngrok or a URL you provide).
- Planner (calendar and queue), drafts, bulk scheduling, persistent scheduler with a missed-schedule policy.
- Publish state machine with retries and reconciliation, so an ambiguous publish is never sent twice.
- Live quota, publishing history, analytics with a clear permission-missing state.
- Optional auto-reply and auto-DM for comments, off by default.
- Windows launcher, desktop shortcut, DPAPI-encrypted credentials.

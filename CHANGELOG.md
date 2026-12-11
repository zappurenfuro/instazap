# Changelog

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

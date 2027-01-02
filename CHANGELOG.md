# Changelog

## 1.4.5

- Fix long freezes and lost scenes when merging a frame-accurate cut with a segment-aligned clip. Normalize mismatched video time bases before concatenation without recompressing the video.
- Check video, audio and container durations before and after the optional editing render. Reject broken timelines even when FFmpeg reports success.

## 1.4.4

- Show the installed version in both the extension popup and the downloads header. Label the popup action “Clear streams” to distinguish it from clearing downloads.
- Open the matching downloads tab even when a file or API page is already open on that server. Idle dashboards check for a new UI on return and on manual refresh, preserving drafts and open dialogs.

## 1.4.3 (web UI)

- Added **Clear list** for finished, failed and cancelled downloads with a single confirmation across search and status filters.
- Preselect server file deletion in both removal dialogs. Uncheck the box to keep server files. Active jobs and existing PC downloads are unaffected.

## 1.4.2

- Prefer HLS master playlists and disable standalone audio tracks for video jobs. If only a named video and its matching audio playlist are available, the browser can combine them.
- Verify that video output contains a video stream before reporting success, including individual merge parts. Explicit audio downloads remain available.
- Start every preview muted and stop playback when it closes.
- Keep simultaneous Windows downloads of the same title in separate files.

## 1.4.1 (extension)

- Added a visible download source selector and a rescan button. A choice applies to the popup and video toolbar in that tab.
- Route short `/e/` player links through detected media. Keep the original request Referer and report missing sources before creating a job.
- Detect M3U playlists and recognize HLS and native video responses without a file extension.

## 1.4.0

- Redesigned the download queue, popup, video toolbar and settings in English and German.
- Added link entry, search, status filters and inline previews for browser-compatible clips.
- Added a clip timeline, keyboard time adjustments, server tests and clear feedback for invalid edits.
- Kept automatic PC downloads for both server destinations and fixed repeated messages between tabs.
- Added a separate action to dismiss completed jobs while keeping their files on the server.
- Improved timestamp validation and download progress. A missing file in a NAS folder can no longer resolve to a different file of the same name.

## 1.3.2 — Forensic preserve mode + merge clip toggle

- **Clip encoding** (extension settings): `preserve` (default) uses HLS **stream copy** (`-c copy`, job message `ok (copy-ffmpeg)`) with segment-copy fallback (`ok (copy-segments)`). `exact` re-encodes with libx264 (`ok (ffmpeg-hls)`).
- Backend: `clip_encode_mode` on jobs; finished job `msg` includes mode for verification.
- Extension: checkbox per clip **Include in merge**.
- Merge: trim container tail when duration exceeds clip window (fixes frozen first frame at end).

## 1.3.1 — HLS playlist vs .ts segment queue

- Sniffer prefers `.m3u8` over single `seg-*.ts` URLs (phncdn-style CDNs).

## 1.3.0 — English UI + optional German

- Extension popup, options, and on-page clip bar: **English by default**, Deutsch in settings (`uiLocale`)
- Web UI: English default, language selector, i18n via `/locales/{en,de}.json`
- Backend job status messages in English
- README: Responsible use section

## 1.2.5 — License

- Project license changed from AGPL-3.0 to **GPL-3.0-or-later** (aligned with yt-dlp; see LICENSE and COPYRIGHT)

## 1.2.3 — HLS clip start quality

- HLS clips: one preroll segment + ffmpeg keyframe-aligned seek (fixes blocky first 3–5s)

## 1.2.0 — Variant B extension (clean-room modules)

- New extension libs: `tab-session`, `media-sniffer`, `jobs-client`, `page-url`, `format-time`
- Rewritten `background.js` (same behavior, new structure)
- `content.js` uses clean-room URL/time helpers
- Extension **1.2.0** — reload extension + F5 on video tabs after update

## 1.1.0 — Variant A (release-ready, AGPL)

### Extension (1.1.0)

- Clip-Direct branding (no MeTube UI messages)
- **Web-UI** button and configurable server URL in options
- `queueClips` auto-routes through best sniffed HLS stream when present
- Stream sniffer: before-send + completed fallback

### Backend / UI

- Single HLS clips use the same smart-clip path as merge parts
- Merge: partial downloads no longer mark job `ready` early
- HLS jobs detected via URL or yt-dlp overrides from extension
- Web UI: auto-save with per-job claim, Web Locks, single-tab guidance
- Safe clip filename prefixes (no colon)

### Docs

- English README, AGPL `LICENSE`, `NOTICES.md`, `docs/BEHAVIOR.md`

## 1.0.x

Initial Clip-Direct scaffold and fixes during beta testing.

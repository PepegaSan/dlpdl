# Clip-Direct extension

## Install

1. `chrome://extensions` → **Developer mode**
2. **Load unpacked** → this `extension/` directory
3. **Options:** server URL e.g. `http://localhost:8090/`, storage **PC** (default)

## Choosing a download source

Play the video and open the extension. **Download source** lists playlists and media files for this tab. Choose a source for the clip buttons and video toolbar, or click **Full** to download the whole selected stream. **Automatic** restores normal page handling. A new page load resets your choice.

If a player has already started, click **Scan again**. This checks media elements and recent resource URLs in the tab's frames. If the list stays empty, refresh the player and start playback again.

For split HLS, choose **Master** when available. It describes how the video and sound fit together. An **Audio only** playlist is disabled for video downloads. A **Video + audio** entry can use an observed matching audio track. For a deliberate audio download, select Audio in settings first.

## Service worker inactive

Normal when no tabs are using the extension; it wakes on clicks and network events.

## After an update

Reload the extension on `chrome://extensions`, then refresh open video tabs (F5). A banner may ask you to reload if the extension context was invalidated.

## Troubleshooting

- **Server unreachable:** start backend (`docker compose up` or `python -m backend.main`), test `http://localhost:8090/` in the browser.
- **Wrong URL in options:** must end with `/`, e.g. `http://localhost:8090/`
- **“Receiving end does not exist”:** reload the video page (F5).

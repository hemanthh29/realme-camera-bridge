# Realme Camera Bridge TV app

This is a standalone Samsung Tizen Web app for live camera viewing, tested on the Samsung BU8000. It uses a bundled player UI and the Worker `/tv/api/*` routes; it does not open or change the SmartThings app. The app is configured for the 2022 Samsung TV generation and enables Samsung's documented WebRTC Game Mode metadata.

## Current compatibility target

- Tested setup target: Samsung BU8000, 2022 generation, Tizen 6.5.
- Player: one `RTCPeerConnection` per camera feed, one audio/video receiver pair per `<video>` element, bundled ICE (`max-bundle`), the Tuya TURN servers returned for each stream, and a Samsung Game Mode `imageattr` hint for the BU8000's UHD panel.
- Signaling: TV app → Cloudflare Worker → Tuya MQTT → camera. The Worker handles signaling and credentials; it does not proxy RTP video.
- Current state: app version 0.1.7 is installed on the BU8000. The user confirmed both cameras played in the combined Home CCTV view and in individual camera views. The separate realme-camera-tv Worker is deployed as version 4.

Samsung's general Web Engine support table marks WebRTC unavailable for Tizen 6.5, while Samsung's separate cloud-game guide documents WebRTC Game Mode on 2022-and-later TVs. This package uses that documented Game Mode path. The conflicting/general support statements make a real-TV smoke test essential. See [Samsung Web Engine specifications](https://developer.samsung.com/smarttv/develop/specifications/web-engine-specifications.html) and [Implementing Cloud Game Applications](https://developer.samsung.com/smarttv/develop/guides/cloud_gaming/cg_implement_webapp.html).

## UI and remote controls

- The first-run pairing screen accepts the HTTPS Worker URL and one-time pairing code, with a bridge refresh action and a Live Errors button.
- The home dashboard has a Home CCTV group tile for multi-camera viewing and individual camera tiles under Living room. Camera tiles show Tuya's online status.
- Home CCTV opens a multi-feed player with the first camera in the large pane and additional cameras in smaller panes. Individual camera tiles open a single-feed player.
- D-pad arrows move a visible focus ring across controls; OK activates them. Air-mouse or pointer input is also supported. **BACK** returns to the dashboard and closes active streams.
- Live Errors shows connection events and supports saving a report. Pairing codes, access tokens, raw SDP, ICE credentials, and candidate addresses are excluded.
- When the app is backgrounded, it disables media tracks and re-enables them when foregrounded, as Samsung's Game Mode guide requires.

## Worker setup

The TV endpoints are implemented separately from Google Home and SmartThings:

- `POST /tv/api/pair` accepts a pairing code and returns a signed, 30-day TV access token.
- `GET /tv/api/cameras` lists configured cameras and their Tuya online state.
- `POST /tv/api/ice-config` returns fresh Tuya ICE/TURN configuration.
- `POST /tv/api/offer` forwards the TV's SDP offer through Tuya MQTT and returns the camera answer.
- `POST /tv/api/candidate` exchanges trickled ICE candidates.
- `POST /tv/api/end` asks Tuya to close the session.

The code uses `TV_APP_PAIRING_PIN` when configured. If it is omitted, the Worker falls back to the SmartThings pairing PIN, then the Google Home pairing PIN. A separate TV PIN can be set in `~/.config/realme-camera-bridge/cloudflare-overrides.json`:

```json
{
  "TV_APP_PAIRING_PIN": "use-a-private-code-here"
}
```

Keep the overrides file private with mode `600`. Deploying the Worker is required before the app endpoints will respond. The PIN is only used to pair the TV; the app stores the resulting bearer token locally and sends it over HTTPS.

## Build and install

1. Install Tizen Studio with Web CLI, the Samsung TV extension, and Samsung Certificate Extension. Create a Samsung TV certificate profile and register the BU8000's device ID (DUID) in the profile.
2. Make sure the TV's Developer Mode is enabled and it is paired with Tizen Studio/`sdb`.
3. Review `config.xml`. If using a different Cloudflare Worker hostname, update its `<access>` origin and update `DEFAULT_BRIDGE_URL` in `app.js`, then package again.
4. Run `TIZEN_PROFILE="Your certificate profile" bash scripts/package-tv-app.sh`. With the Tizen CLI and profile available, this builds and signs `dist/realme-camera-tv.wgt`. Without the CLI/profile, it creates an unsigned zip for inspection only. `npm run package:tv` invokes the same script.
5. On first launch, enter the Worker URL and the TV pairing PIN. Open one camera and record the diagnostic report if playback fails.

The certificate and Developer Mode setup are local-device tasks; never commit certificate files or private keys. Samsung documents the CLI flow as `tizen build-web`, then `tizen package -t wgt -s <profile>`, then `tizen install` for the connected TV. Publishing in Samsung Apps TV Seller Office is a separate certification process and is not needed for this repository's local development package.

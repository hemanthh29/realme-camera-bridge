# Architecture and current deployment

## Service layout

Google Home, SmartThings, and the standalone Samsung TV app use two separate Cloudflare Workers:

~~~mermaid
flowchart LR
    GH[Google Home] -->|OAuth and fulfillment| B[realme-camera-bridge]
    ST[SmartThings Schema] -->|OAuth and WebRTC signaling| B
    TV[Standalone Tizen app] -->|Pairing and WebRTC signaling| T[realme-camera-tv]
    B -->|HLS allocation / WebRTC signaling| TU[Tuya OpenAPI and MQTT]
    T -->|WebRTC signaling| TU
    TU -->|HLS media| GH
    CAM[Realme cameras] <-->|WebRTC media over ICE| ST
    CAM <-->|WebRTC media over ICE| TV
~~~

Neither Worker relays camera video. Google Home receives a Tuya HLS URL. SmartThings and the standalone Tizen app exchange WebRTC signaling through their respective Worker and Tuya MQTT; the camera and viewer carry the media over ICE, with Tuya TURN available when selected.

## Deployed services

| Service | Current version | Role |
| --- | --- | --- |
| Cloudflare Worker realme-camera-bridge | 92 active; 87 rollback | Google Home OAuth and fulfillment; SmartThings Schema OAuth and WebRTC signaling. |
| Cloudflare Worker realme-camera-tv | 4 active | TV pairing, camera status, and Tuya WebRTC signaling for the standalone app. |
| Samsung BU8000 Tizen app | 0.1.7 | Remote-friendly Home CCTV grouped view and individual camera views. |

Version 92 was cloned from version 87 with the same module bytes and bindings. Version 91 was deleted. The TV Worker and the Tizen app were left unchanged during that cleanup.

## Current observations

- Google Home mobile is working through HLS. The delay has not been measured.
- SmartThings mobile is working through WebRTC on the restored bridge configuration.
- The latest user-reported check says the built-in SmartThings viewer on the BU8000 is working after the restore. Earlier attempts buffered, and the exact cause was not isolated.
- The standalone Tizen app played both cameras in the Home CCTV combined view and in individual views on the BU8000.
- Google Home on a TV and other camera models have not been tested.

These are observations from one camera setup, not a compatibility guarantee.

## Worker source map

- worker/index.js and wrangler.jsonc belong to realme-camera-bridge.
- tv-worker/index.js and wrangler.tv.jsonc belong to realme-camera-tv.
- tv-app/ contains the Samsung Web app.

The two Worker entrypoints are intentionally separate. Do not deploy tv-worker/index.js to realme-camera-bridge or worker/index.js to realme-camera-tv.

## Main bridge routes

| Route | Purpose |
| --- | --- |
| GET /health | Deployment health check. |
| /oauth/authorize and /oauth/token | Google Home and SmartThings account linking. |
| POST /fulfillment | Google Home camera discovery, queries, and HLS stream allocation. |
| POST /smartthings | SmartThings Schema discovery, state refresh, and Tuya WebRTC signaling. |

The SmartThings integration uses the built-in WebRTC camera device type. The bridge does not expose camera controls through a custom SmartThings profile.

## TV Worker routes

| Route | Purpose |
| --- | --- |
| POST /tv/api/pair | Validates the TV pairing code and returns a signed app token. |
| GET /tv/api/cameras | Lists configured cameras and their Tuya online status. |
| GET or POST /tv/api/health | TV app connectivity check. |
| POST /tv/api/ice-config | Returns fresh Tuya ICE/TURN configuration. |
| POST /tv/api/offer | Sends the app's SDP offer through Tuya signaling and returns the camera answer. |
| POST /tv/api/candidate | Exchanges trickled ICE candidates. |
| POST /tv/api/end | Closes the signaling session. |
| POST /tv/api/report | Receives a sanitized app error report. |

The TV app uses the TV Worker hostname configured in tv-app/config.xml and tv-app/app.js. Pairing exchanges a code for a 30-day bearer token. The Worker returns signaling details, while video packets travel directly between the viewer, camera, and any selected relay.

## Streaming behavior

### Google Home HLS

The bridge requests a Tuya HLS URL and returns it to Google Home. HLS playlists refer to media segments; the player may wait for segments and buffer before playback. This can increase startup time and live delay. The delay depends on Tuya's segment timing, player buffering, and the network. It has not been measured on this camera. Changing the bridge alone cannot enable Low-Latency HLS if Tuya and the player do not support it.

### SmartThings and Tizen WebRTC

WebRTC uses continuous media after signaling and ICE setup, which can reduce ongoing live delay compared with segment-based HLS. It can still take time to connect, especially when ICE selects a relay. The bridge does not control the TV's decoder or the SmartThings viewer.

## Future work

- Investigate Google Home WebRTC support per Google screen while retaining HLS as a fallback.
- Measure HLS and WebRTC startup and ongoing delay on the tested setup.
- Test other Tuya-backed cameras and Samsung TV models before claiming broader compatibility.
- Keep SmartThings and the standalone Tizen app on separate entrypoints and validate them independently.

## Privacy and credentials

Cloudflare bindings contain the camera configuration, Tuya keys, and platform secrets. The repository must contain only source and non-secret deployment metadata. Do not commit raw SDP, TURN credentials, pairing codes, access tokens, packet captures, or Samsung signing keys.

# Architecture and current deployment

## Service layout

Google Home, SmartThings, and the standalone Samsung TV app use separate Cloudflare Workers. Motion alerts use a third Worker and a separate Tizen notifier:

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
    CAM -->|PCMU audio via separate WebRTC session| AG[OCI Always Free audio gateway]
    AG -->|Opus audio over WebRTC| TV
    AG -->|audio-source signaling| T
    TUYA_EVENTS[Tuya Message Service] -->|Pulsar event queue| EC[OCI camera-event consumer]
    EC -->|sanitized event metadata| E[realme-camera-events]
    E -->|short-lived queue| N[Separate Tizen Notifier]
    N -->|temporary on-screen alert| TV
~~~

The Workers do not relay camera video. Google Home receives a Tuya HLS URL. SmartThings and the standalone Tizen app exchange WebRTC signaling through their respective Worker and Tuya MQTT; the camera and viewer carry video over ICE, with Tuya TURN available when selected. The standalone TV app can use a separate OCI VM to relay and transcode only audio: PCMU from a second Tuya session becomes Opus for the TV. This does not change the video path. The camera-event consumer subscribes to Tuya's production message queue, filters to the two configured cameras, and forwards only sanitized alert metadata. The notifier polls the events Worker and displays a short text overlay; it does not start video or take focus.

## Deployed services

| Service | Current version | Role |
| --- | --- | --- |
| Cloudflare Worker realme-camera-bridge | 92 active; 87 rollback | Google Home OAuth and fulfillment; SmartThings Schema OAuth and WebRTC signaling. |
| Cloudflare Worker realme-camera-tv | 25 active; 24 rollback | TV pairing, camera status, and Tuya WebRTC signaling for the standalone app. |
| Cloudflare Worker realme-camera-events | 9 active; SQLite Durable Object queue | Sanitized alert queue; events are acknowledged after display and purged after five minutes. |
| OCI audio gateway | VM.Standard.E2.1.Micro; HTTPS health check passes | Receives a separate Tuya PCMU audio stream and sends Opus audio to the standalone Tizen app. Always Free eligible; no live audio stream has been verified yet. |
| OCI Tuya event consumer | Active; connected to the India production event topic | Reads Tuya Message Service events and forwards filtered alert metadata to the events Worker. Credentials are root-owned on the VM. |
| Samsung BU8000 Tizen app | 0.1.64 installed and paired | Home CCTV multi-view, individual camera views, D-pad navigation, Main Door Camera and Gate Camera labels, focus styling, launcher icon, and audio toggle. The latest user test confirmed video renders. |
| Samsung BU8000 Tizen Notifier | 1.2.12 installed and launched | Separate background-network app polls every two seconds, acknowledges displayed alerts, removes its legacy cursor cache, and refreshes repeated same-camera alerts in place. |

Version 92 was cloned from version 87 with the same module bytes and bindings. Version 91 was deleted. The main Google Home and SmartThings Worker was not changed for the audio relay.

## Current observations

- Google Home mobile is working through HLS. The delay has not been measured.
- SmartThings mobile is working through WebRTC on the restored bridge configuration.
- The latest user-reported check says the built-in SmartThings viewer on the BU8000 is working after the restore. Earlier attempts buffered, and the exact cause was not isolated.
- The latest standalone app report confirms the BU8000 accepted Tuya's answer, reached ICE connected, and rendered video. Before Worker version 12, the app's audio-config request had no matching server route, so no audio ticket or gateway session was started.
- Real Tuya motion alerts have appeared on the TV. One earlier run measured 25.71 seconds from motion to card. After replacing KV with the Durable Object queue and installing notifier 1.2.11, its log recorded one real motion alert accepted 1,193 ms after Tuya's event timestamp (`queue_ms=0`, `display_ms=1,297`). Later logs showed Tuya sending paired protocol-1000 and protocol-4 motion reports about 150–200 ms apart; the consumer suppresses the protocol-4 mirror within a two-second per-camera window. Notifier 1.2.12 updates an existing same-camera card in place; it no longer dismisses the card before drawing a replacement. The latest one-event check was accepted in 918 ms and removed from the queue. This is a small sample; the card remains text-only.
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
| GET /tv/api/audio/config | Reports whether the standalone app's audio relay is configured. |
| POST /tv/api/audio/ticket | Issues a short-lived, camera/session-scoped audio gateway ticket. |
| POST /tv/api/audio/source/* | Authenticated Tuya signaling used by the audio gateway for its separate PCMU source session. |

The TV app uses the TV Worker hostname configured in tv-app/config.xml and tv-app/app.js. Pairing exchanges a code for a 30-day bearer token. The Worker returns signaling details, while video packets travel directly between the viewer, camera, and any selected relay. The audio gateway uses separate scoped tickets and carries audio only.

## Motion event routes

The alert service has a separate Worker and a SQLite-backed Durable Object queue. It does not share the SmartThings callback storage or the TV streaming Worker.

| Route | Purpose |
| --- | --- |
| GET /health | Events Worker health response. |
| POST /events/ingest | Accepts authenticated, sanitized camera alert metadata from the OCI consumer. |
| GET /events?after=<unix-ms> | Returns recent alerts to the TV notifier using its read-only token. |

The OCI service runs as `realme-tuya-camera-events.service`. Tuya credentials and the ingest token are stored in a root-only environment file on that VM. Raw Tuya messages and image URLs are not forwarded to the Worker. The Notifier reads alerts and draws an overlay; the Home CCTV video app remains independent. SQLite-backed Durable Objects avoid Workers KV's eventually consistent cached reads, which had held newly queued alerts back.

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

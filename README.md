# Realme Camera Bridge

This project connects Tuya-backed Realme cameras to Google Home and SmartThings, and includes a standalone Samsung Tizen app for live viewing. The TV app uses its own Cloudflare Worker. Camera video is delivered by Tuya over HLS or WebRTC; the Workers handle account linking and signaling and do not relay the video feed.

See ARCHITECTURE.md for the service layout and streaming behavior. REFERENCES.md lists the Google Home, SmartThings, Tuya, Cloudflare, and Samsung sources used by the project.

## Current working status

| Client | Stream path | Status |
| --- | --- | --- |
| Google Home mobile | Tuya HLS | Working. HLS can add startup and live delay because the player buffers media segments; delay has not been measured on this setup. |
| Google Home on a TV | Tuya HLS | Not tested. |
| SmartThings mobile | Tuya WebRTC | Working on the restored bridge configuration. |
| SmartThings built-in viewer on Samsung BU8000 | Tuya WebRTC | Working in the latest user-reported check after restoring the bridge. Earlier attempts buffered; the exact cause was not isolated. |
| Standalone Home CCTV Tizen app on Samsung BU8000 | Tuya WebRTC | Working. Both cameras played in the combined Home CCTV view and in individual camera views in the latest user test. |
| Tizen motion alert overlay | Tuya Message Service → dedicated events Worker → separate Tizen Notifier | After the queue and notifier fix, the TV app logged one real motion alert accepted 1.19 seconds after Tuya's event timestamp. The earlier KV path measured 25.71 seconds. |

These results are from the tested realme 360 camera and Samsung BU8000. Other camera models and TV models are unverified.

## Current deployed versions

| Cloudflare Worker | Version | Purpose |
| --- | --- | --- |
| realme-camera-bridge | 92 active; 87 retained as rollback | Google Home and SmartThings. Version 92 is an exact code and binding clone of version 87. |
| realme-camera-tv | 25 active; 24 retained as rollback | Pairing, camera list, and Tuya WebRTC signaling for the standalone TV app. |
| realme-camera-events | 9 active | Separate Worker with a SQLite Durable Object queue that acknowledges displayed alerts and deletes expired events. |

The current source files are kept separate: worker/index.js is the Google Home and SmartThings Worker; tv-worker/index.js is the live-view TV Worker; events-worker/index.js is the alert queue Worker. The Tizen notifier is a separate app from the Home CCTV player. Motion alerts do not open a camera stream or change the stream workers.

## Streaming behavior and future work

Google Home currently uses Tuya HLS. HLS delivers a playlist of media segments, so the viewer may wait for segments and buffer ahead. This can make the stream start later and appear behind the camera's live moment. The actual delay on this setup has not been measured, and the bridge cannot change Tuya's segment timing or Google Home's buffer.

SmartThings and the standalone TV app use Tuya WebRTC signaling. Once connected, WebRTC carries media continuously and can provide a more immediate live view. Connection setup and network relays can still affect startup time.

Future work:

- Add a Google Home WebRTC path if the target Google Home surfaces support the required CameraStream signaling. Keep the current HLS path available.
- Confirm compatibility across more Tuya-backed camera models and Samsung TV generations.
- Keep the standalone TV player and the SmartThings integration independent so changes to one do not disrupt the other.

## Tested camera and Tuya account link

The tested camera is the realme 360 camera, a Tuya-backed camera that pairs with the Smart Life app. In this setup, the camera is paired in Smart Life and the Smart Life account is linked to a Tuya IoT cloud project through Devices → Link Tuya App Account. This gives the project cloud access to the authorized devices. The camera itself is not added as source code or as a product in this repository.

Other Tuya-backed cameras may work if their linked cloud project exposes the device status and streaming APIs this bridge needs. Tuya branding alone does not guarantee compatibility.

## Repository map

- worker/index.js — Google Home and SmartThings Worker source.
- tv-worker/index.js — standalone TV Worker source.
- events-worker/index.js — separate motion-alert queue Worker source.
- tools/tuya-motion-events/ — Tuya queue consumer and systemd service for the always-on OCI VM.
- The Tizen notifier source is maintained in [realme-camera-tv-notifier](https://github.com/hemanthh29/realme-camera-tv-notifier); it is separate from the Home CCTV player app.
- tv-app/ — Samsung Tizen live-view app.
- wrangler.jsonc, wrangler.tv.jsonc, and wrangler.events.jsonc — separate Cloudflare deployment configurations.
- scripts/ — build, deploy, and package helpers.
- ARCHITECTURE.md — service design and current behavior.
- CONTRIBUTING.md — development and deployment workflow.
- REFERENCES.md — platform consoles and documentation.
- deployments/current.json — non-secret record of deployed version numbers and source hashes.

## Build

From the repository root:

~~~sh
npm run build
npm run validate
npm run package:tv
~~~

The Tizen package must be signed with a Samsung TV certificate profile before installing it. See tv-app/README.md for the setup and install steps.

## Deploy

Cloudflare deployment is separate from a GitHub push. The deploy helper reads private credentials from the local configuration described in CONTRIBUTING.md.

Deploy the Google Home and SmartThings Worker:

~~~sh
python3 scripts/deploy-cloudflare.py
~~~

Deploy the standalone TV Worker:

~~~sh
REALME_CAMERA_WRANGLER_CONFIG=wrangler.tv.jsonc python3 scripts/deploy-cloudflare.py
~~~

Deploy the separate motion-events Worker:

~~~sh
REALME_CAMERA_WRANGLER_CONFIG=wrangler.events.jsonc python3 scripts/deploy-cloudflare.py
~~~

Review the selected Worker and source before deploying. Never commit API tokens, camera configuration, OAuth secrets, pairing codes, or Samsung signing certificates.

For SmartThings Schema, the partner OAuth scope is camera_access. The callback_access permission is granted to the bridge for state callbacks; it is a separate permission.

## Contributing

Use a feature branch and a pull request targeting main. Start with CONTRIBUTING.md.

## License

Original project code and documentation are licensed under the MIT License. Third-party logos, trademarks, and other materials remain subject to their respective rights and terms.

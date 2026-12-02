# Sources and references

This page lists the developer consoles and documentation used to build and investigate the bridge.

## Developer consoles

| Service | Console | Used for |
| --- | --- | --- |
| Cloudflare | [Cloudflare Dashboard](https://dash.cloudflare.com/) | Workers, deployments, live logs, API tokens, and KV. |
| Google Home | [Google Home Developer Console](https://console.home.google.com/) | Cloud-to-cloud integration configuration and Test Suite. |
| SmartThings | [SmartThings Developer Center](https://console.smartthings.com/) | Schema Cloud Connected integration configuration and Test Suite. |
| Tuya | [Tuya IoT Developer Platform](https://platform.tuya.com/) | Cloud project, linked Smart Life devices, and streaming APIs. |
| Samsung | [Samsung Smart TV Developer](https://developer.samsung.com/smarttv/) | Tizen Studio, TV app packaging, and device setup. |

## Google Home

- [Cloud-to-cloud integration setup](https://developers.home.google.com/cloud-to-cloud/integration/create)
- [Account linking](https://developers.home.google.com/cloud-to-cloud/primer/account-linking) and [OAuth authorization](https://developers.home.google.com/cloud-to-cloud/project/authorization)
- [CameraStream trait](https://developers.home.google.com/cloud-to-cloud/traits/camerastream)
- [Cloud-to-cloud Test Suite](https://developers.home.google.com/cloud-to-cloud/test)

## SmartThings Schema

- [Cloud Connected devices](https://developer.smartthings.com/docs/devices/cloud-connected/get-started)
- [Schema app setup](https://developer.smartthings.com/docs/devices/cloud-connected/schema-app)
- [Interaction types](https://developer.smartthings.com/docs/devices/cloud-connected/interaction-types)
- [WebRTC capability reference](https://developer.smartthings.com/docs/devices/capabilities/capabilities-reference)
- [SmartThings authorization and permissions](https://developer.smartthings.com/docs/getting-started/authorization-and-permissions)

The partner OAuth scope used for account linking is camera_access. callback_access is SmartThings' separate permission for bridge state callbacks.

## Cloudflare Workers

- [Workers documentation](https://developers.cloudflare.com/workers/)
- [Versions and deployments](https://developers.cloudflare.com/workers/versions-and-deployments/)
- [Create a Worker version API](https://developers.cloudflare.com/api/resources/workers/subresources/beta/subresources/workers/subresources/versions/methods/create/)
- [Workers KV namespaces](https://developers.cloudflare.com/kv/concepts/kv-namespaces/)
- [Create a scoped API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)
- [Real-time Worker logs](https://developers.cloudflare.com/workers/observability/logs/real-time-logs/)
- [Wrangler commands](https://developers.cloudflare.com/workers/wrangler/commands/)

## Tuya cameras

- [Link devices to a Tuya cloud project](https://developer.tuya.com/en/docs/iot/link-devices?id=Ka471nu1sfmkl)
- [Tuya camera live-stream allocation](https://developer.tuya.com/en/docs/cloud/19b50885a2?id=Kag2d0i8bjfh3)
- [Tuya WebRTC signaling](https://developer.tuya.com/en/docs/iot/webrtc?id=Kacsd4x2hl0se)
- [Tuya RTSP allocation](https://developer.tuya.com/en/docs/iot/rtsp?id=Kacsdjcqllyql) — consulted during the earlier RTSP investigation; the current SmartThings and Tizen paths use WebRTC signaling.
- [Tuya Message Service](https://developer.tuya.com/en/docs/iot/manage-messages?id=Ka49p7loog3ze) — production event subscriptions and message delivery.
- [Tuya camera event types](https://developer.tuya.com/en/docs/cloud/camera-open-capabilities?id=Kbxdoa8zjorhj) — camera alarm and event payloads.
- [Official Tuya Python Pulsar SDK sample](https://github.com/tuya/tuya-pulsar-sdk-python) — production endpoint, topic, subscription, authentication, and message decryption examples.
- [Apple HLS playlist and segment overview](https://developer.apple.com/documentation/http-live-streaming/example-playlists-for-http-live-streaming)
- [Low-Latency HLS requirements](https://developer.apple.com/documentation/http-live-streaming/enabling-low-latency-http-live-streaming-hls)

## Samsung Tizen TV

- [TV device setup](https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/tv-device.html)
- [Samsung TV Web app guide](https://developer.samsung.com/smarttv/develop/tools/webapp/webapp-guide.html)
- [Tizen command-line interface](https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/command-line-interface.html)
- [Samsung TV certificate setup](https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/creating-certificates.html)
- [Web Engine specifications](https://developer.samsung.com/smarttv/develop/specifications/web-engine-specifications.html)
- [WebRTC in Game Mode applications](https://developer.samsung.com/smarttv/develop/guides/cloud_gaming/cg_implement_webapp.html)
- [Web Inspector guide](https://developer.samsung.com/smarttv/develop/getting-started/using-sdk/web-inspector.html)
- [Application testing FAQ](https://developer.samsung.com/smarttv/develop/faq/application-testing.html)
- [Wireshark FAQ](https://www.wireshark.org/faq.html)

The built-in SmartThings TV viewer and the standalone Tizen app are different clients. The Tizen app's successful playback does not prove the built-in viewer uses the same player or signaling flow.

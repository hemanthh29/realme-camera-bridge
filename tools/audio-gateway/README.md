# WebRTC audio gateway

This prototype adds a separate audio media leg for the standalone Tizen app:

1. The TV keeps its current direct Tuya WebRTC connection for video.
2. The gateway opens a separate Tuya WebRTC session with a bidirectional audio section and a receive-only video section. It sends generated silence (no microphone capture), discards video, and leaves audio codec negotiation at aiortc's default supported codec set.
3. The gateway decodes/resamples that audio and sends Opus to the TV over a second WebRTC connection.
4. The TV combines the received audio track with the existing video element. The first feed has a mute toggle; other multi-view feeds remain video-only.

The SmartThings and Google Home integrations are not part of this path. With no `AUDIO_GATEWAY_URL` configured on the TV Worker, this feature stays disabled and the app uses its existing stream path.

## Service

`server.py` exposes:

- `GET /health`
- `POST /v1/audio/offer`
- `POST /v1/audio/end`

The offer and end requests use a short-scope bearer ticket minted by the authenticated TV Worker. The ticket is tied to one configured camera and one stream ID. The service calls the TV Worker for Tuya signaling; it does not store Tuya credentials. Logs avoid SDP, ICE credentials, tokens, and full camera identifiers.

## Deployment

The gateway runs on an OCI Linux VM behind HTTPS ingress. It must remain available while an audio relay is active and needs public UDP reachability for WebRTC ICE. A Cloudflare Worker issues scoped tickets and forwards Tuya signaling; it does not carry the media packets. The VM's UDP candidate port range and firewall rules are configured for the current deployment.

The TV Worker variable `AUDIO_GATEWAY_URL` enables the feature; leaving it unset disables the audio relay. Do not put Tuya keys or the Worker signing secret on the gateway host.

## Limits of this prototype

- The source offer currently uses aiortc's default audio codec set. The chosen Tuya codec must be supported by aiortc for decoding and resampling.
- It creates one transcoded audio relay per camera at a time.
- The first feed is the only feed offered audio in multi-view, to avoid mixing camera audio.
- Audio and video use separate WebRTC connections, so their startup alignment is not guaranteed. Measure lip-sync on the TV before treating this as a finished solution.
- The gateway has been tested against the cameras and BU8000, but Tuya's WebRTC audio leg has negotiated without delivering audio frames so far. Audio playback remains unresolved; the direct video path continues independently.

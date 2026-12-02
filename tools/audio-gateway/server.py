#!/usr/bin/env python3
"""On-demand audio relay for the standalone Tizen app.

The TV's video remains on its existing direct Tuya WebRTC path. This service
opens a second Tuya WebRTC session with receive-only audio and video sections,
discards its video track, decodes the incoming audio track, and publishes that
audio to the TV as Opus over a separate WebRTC connection.
"""

import asyncio
import hashlib
import json
import os
import re
import time
from contextlib import suppress
from fractions import Fraction

import av
from OpenSSL import crypto
from aiohttp import ClientSession, ClientTimeout, web
from aiortc import (
    AudioStreamTrack,
    RTCConfiguration,
    RTCIceServer,
    RTCPeerConnection,
    RTCSessionDescription,
    RTCRtpSender,
)
from aiortc.rtcdtlstransport import RTCDtlsTransport, State, X509_DIGEST_ALGORITHMS
from aiortc.rtcicetransport import parse_stun_turn_uri
from aiortc.sdp import candidate_from_sdp


BIND = os.environ.get("AUDIO_GATEWAY_BIND", "0.0.0.0")
PORT = int(os.environ.get("AUDIO_GATEWAY_PORT", "8766"))
BRIDGE_API_BASE = os.environ.get(
    "BRIDGE_API_BASE",
    "https://realme-camera-tv.hemanthgamasu000.workers.dev",
).rstrip("/")
SESSION_MAX_AGE_SECONDS = 5 * 60 * 60
MAX_BODY_BYTES = 96 * 1024
STREAM_ID_RE = re.compile(r"^[A-Za-z0-9_-]{16,128}$")
SESSIONS = {}
CAMERA_LOCKS = {}
HTTP = None


def log(event, **fields):
    print(json.dumps({"source": "audio_gateway", "event": event, **fields}), flush=True)


_AIORTC_VALIDATE_PEER_IDENTITY = RTCDtlsTransport._validate_peer_identity


def validate_peer_identity_with_der_fallback(transport, remote_parameters):
    try:
        return _AIORTC_VALIDATE_PEER_IDENTITY(transport, remote_parameters)
    except ValueError:
        # Some Tuya DTLS certificates are accepted by OpenSSL but rejected by
        # cryptography's stricter X.509 parser. Hash OpenSSL's DER encoding and
        # still require an exact match against every supported SDP fingerprint.
        try:
            certificate = transport._ssl.get_peer_certificate()
            if certificate is None:
                raise ValueError("peer_certificate_missing")
            der = crypto.dump_certificate(crypto.FILETYPE_ASN1, certificate)
            fingerprints = [
                item for item in remote_parameters.fingerprints
                if item.algorithm.lower() in X509_DIGEST_ALGORITHMS
            ]
            if not fingerprints:
                raise ValueError("peer_fingerprint_unsupported")
            for fingerprint in fingerprints:
                digest_name = fingerprint.algorithm.lower().replace("-", "")
                digest = hashlib.new(digest_name, der).hexdigest().upper()
                formatted = ":".join(digest[index:index + 2] for index in range(0, len(digest), 2))
                if fingerprint.value.upper() != formatted:
                    raise ValueError("peer_fingerprint_mismatch")
        except Exception as error:
            log("dtls_peer_fingerprint_fallback_failed", reason=type(error).__name__)
            transport._set_state(State.FAILED)
            return
        log("dtls_peer_fingerprint_verified_with_der_fallback", algorithms=[item.algorithm for item in fingerprints])


RTCDtlsTransport._validate_peer_identity = validate_peer_identity_with_der_fallback


def suffix(value):
    return str(value)[-8:]


def parse_candidate(value, sdp_mid="0", sdp_mline_index=0):
    candidate_text = str(value or "").strip().removeprefix("a=").removeprefix("candidate:")
    if not candidate_text:
        return None
    candidate = candidate_from_sdp(candidate_text)
    candidate.sdpMid = sdp_mid or "0"
    candidate.sdpMLineIndex = sdp_mline_index if isinstance(sdp_mline_index, int) else 0
    return candidate


def rtc_ice_servers(items):
    result = []
    seen = set()
    skipped = []
    for item in items if isinstance(items, list) else []:
        urls = item.get("urls") if isinstance(item, dict) else None
        if isinstance(urls, str):
            url_list = [urls]
        elif isinstance(urls, list):
            url_list = [url for url in urls if isinstance(url, str)]
        else:
            continue
        for url in url_list:
            scheme, separator, rest = url.strip().partition(":")
            scheme = scheme.lower()
            if not separator or scheme not in ("stun", "turn"):
                continue
            normalized_url = f"{scheme}:{rest}"
            try:
                parsed = parse_stun_turn_uri(normalized_url)
            except ValueError as error:
                skipped.append({"scheme": scheme, "reason": safe_failure_reason(error)})
                continue
            # aiortc's TURN client supports UDP. Ignore TLS/TCP URLs it cannot use.
            if scheme == "turn" and parsed.get("transport") != "udp":
                continue
            if scheme == "turn" and not (item.get("username") and item.get("credential")):
                skipped.append({"scheme": scheme, "reason": "missing_turn_credentials"})
                continue
            key = (url, item.get("username"), item.get("credential"))
            if key in seen:
                continue
            seen.add(key)
            result.append(RTCIceServer(
                urls=normalized_url,
                username=item.get("username"),
                credential=item.get("credential"),
            ))
    # Public STUN discovers the AWS public mapping when the VM is behind the
    # provider's address translation. Tuya's TURN entries remain preferred.
    if not any(str(server.urls).lower().startswith("stun:") for server in result):
        result.append(RTCIceServer(urls="stun:stun.l.google.com:19302"))
    log(
        "ice_servers_prepared",
        stunCount=sum(str(server.urls).lower().startswith("stun:") for server in result),
        turnCount=sum(str(server.urls).lower().startswith("turn:") for server in result),
        skipped=skipped,
    )
    return result


async def bridge_request(path, ticket, payload=None):
    headers = {"Authorization": f"Bearer {ticket}"}
    timeout = ClientTimeout(total=18)
    async with HTTP.post(
        f"{BRIDGE_API_BASE}{path}",
        json=payload or {},
        headers=headers,
        timeout=timeout,
    ) as response:
        try:
            body = await response.json(content_type=None)
        except Exception:
            body = {}
        if response.status >= 400:
            raise RuntimeError(f"bridge_{response.status}_{body.get('error', 'request_failed')}")
        return body


async def close_pc(pc):
    if pc:
        tasks = getattr(pc, "_realme_video_consumer_tasks", [])
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        for track in getattr(pc, "_realme_silence_tracks", []):
            with suppress(Exception):
                track.stop()
        with suppress(Exception):
            await pc.close()


class AudioGatewayFailure(RuntimeError):
    def __init__(self, stage, reason):
        super().__init__("audio relay stage failed")
        self.stage = stage
        self.reason = reason


def safe_failure_reason(error):
    if isinstance(error, ValueError):
        known = {
            "malformed uri": "malformed_ice_uri",
            "malformed uri: invalid scheme": "invalid_ice_scheme",
            "malformed uri: stun must not contain transport": "invalid_stun_transport",
            "Username must satisfy 4*256ice-char": "turn_username_format",
            "Password must satisfy 22*256ice-char": "turn_password_format",
        }
        return known.get(str(error), "ValueError")
    return type(error).__name__


class OpusAudioRelayTrack(AudioStreamTrack):
    """Resample the decoded Tuya audio frames for the TV's Opus receiver."""

    kind = "audio"

    def __init__(self, source_track):
        super().__init__()
        self.source_track = source_track
        self.resampler = av.AudioResampler(format="s16", layout="stereo", rate=48000)
        self.pending = []
        self.next_pts = 0
        self.logged_source_frame = False
        self.logged_opus_frame = False

    async def recv(self):
        while not self.pending:
            source_frame = await self.source_track.recv()
            if not self.logged_source_frame:
                self.logged_source_frame = True
                log("tuya_audio_frame_received", sampleRate=source_frame.sample_rate, samples=source_frame.samples)
            self.pending.extend(self.resampler.resample(source_frame))
        frame = self.pending.pop(0)
        if not self.logged_opus_frame:
            self.logged_opus_frame = True
            log("opus_audio_frame_ready", sampleRate=frame.sample_rate, samples=frame.samples)
        frame.pts = self.next_pts
        frame.time_base = Fraction(1, 48000)
        self.next_pts += frame.samples
        return frame


async def discard_video_track(track, stream_id):
    logged = False
    try:
        while True:
            frame = await track.recv()
            if not logged:
                logged = True
                log("tuya_video_frame_discarded", sessionIdSuffix=suffix(stream_id), width=frame.width, height=frame.height)
    except Exception:
        return


async def close_session(stream_id, reason, send_tuya_end=True):
    entry = SESSIONS.pop(stream_id, None)
    if not entry:
        return False
    stats_task = entry.get("stats_task")
    if stats_task:
        stats_task.cancel()
        await asyncio.gather(stats_task, return_exceptions=True)
    await close_pc(entry.get("viewer_pc"))
    await close_pc(entry.get("source_pc"))
    if send_tuya_end:
        with suppress(Exception):
            await bridge_request(
                "/tv/api/audio/source/end",
                entry["ticket"],
                {"cameraId": entry["camera_id"], "streamId": stream_id},
            )
    lock = entry.get("lock")
    if lock and lock.locked():
        lock.release()
    log("session_closed", sessionIdSuffix=suffix(stream_id), reason=reason)
    return True


def audio_rtp_summary(report, stats_type):
    audio_stats = [
        item for item in report.values()
        if item.type == stats_type and
        (getattr(item, "kind", None) or getattr(item, "mediaType", None)) == "audio"
    ]
    if not audio_stats:
        return None
    return {
        "packets": sum(int(getattr(item, "packetsReceived" if stats_type == "inbound-rtp" else "packetsSent", 0) or 0) for item in audio_stats),
        "bytes": sum(int(getattr(item, "bytesReceived" if stats_type == "inbound-rtp" else "bytesSent", 0) or 0) for item in audio_stats),
    }


async def monitor_media_rtp(stream_id, source_pc, viewer_pc):
    """Sample Tuya and TV audio receive/send counters for relay diagnosis."""
    try:
        while True:
            await asyncio.sleep(5)
            source_stats, viewer_stats = await asyncio.gather(
                source_pc.getStats(), viewer_pc.getStats(),
            )
            log(
                "media_rtp_stats",
                sessionIdSuffix=suffix(stream_id),
                tuyaAudioIn=audio_rtp_summary(source_stats, "inbound-rtp"),
                tuyaAudioOut=audio_rtp_summary(source_stats, "outbound-rtp"),
                tvAudioOut=audio_rtp_summary(viewer_stats, "outbound-rtp"),
            )
    except asyncio.CancelledError:
        raise
    except Exception as error:
        log("media_rtp_stats_failed", sessionIdSuffix=suffix(stream_id), reason=type(error).__name__)


async def cleanup_expired(app):
    while True:
        await asyncio.sleep(15)
        now = time.monotonic()
        expired = [
            stream_id for stream_id, entry in SESSIONS.items()
            if entry["expires_at"] <= now
        ]
        for stream_id in expired:
            await close_session(stream_id, "session_timeout")


async def on_startup(app):
    global HTTP
    HTTP = ClientSession(timeout=ClientTimeout(total=20))
    app["cleanup_task"] = asyncio.create_task(cleanup_expired(app))


async def on_cleanup(app):
    app["cleanup_task"].cancel()
    await asyncio.gather(app["cleanup_task"], return_exceptions=True)
    for stream_id in list(SESSIONS):
        await close_session(stream_id, "server_shutdown")
    if HTTP:
        await HTTP.close()


async def health(_request):
    return web.json_response({"status": "ok"}, headers={"Cache-Control": "no-store"})


@web.middleware
async def cors(request, handler):
    if request.method == "OPTIONS":
        response = web.Response(status=204)
    else:
        response = await handler(request)
    response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response.headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type"
    response.headers["Access-Control-Max-Age"] = "600"
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Content-Type-Options"] = "nosniff"
    return response


def validate_offer(sdp):
    if not isinstance(sdp, str) or not sdp.startswith("v=0") or len(sdp.encode()) > MAX_BODY_BYTES:
        raise ValueError("invalid_offer")
    media = [line[2:].split(None, 1)[0].lower() for line in sdp.splitlines() if line.startswith("m=")]
    if media not in (["audio"], ["audio", "video"]):
        raise ValueError("audio_or_audio_video_offer_required")


def sdp_audio_codecs(sdp):
    payload_types = []
    codec_by_payload = {}
    in_audio = False
    for line in sdp.splitlines():
        if line.startswith("m="):
            in_audio = line.lower().startswith("m=audio ")
            if in_audio:
                fields = line.split()
                payload_types = fields[3:]
            continue
        if in_audio and line.startswith("a=rtpmap:"):
            try:
                payload, mapping = line[9:].split(None, 1)
                codec_by_payload[payload] = mapping.split("/", 1)[0]
            except ValueError:
                continue
    return [codec_by_payload.get(payload, f"pt-{payload}") for payload in payload_types]


async def create_tuya_source(camera_id, stream_id, ticket):
    stage = "fetch_ice_config"
    source_pc = None
    try:
        ice_config = await bridge_request(
            "/tv/api/audio/source/ice-config",
            ticket,
            {"cameraId": camera_id, "streamId": stream_id},
        )
        stage = "build_ice_servers"
        ice_servers = rtc_ice_servers(ice_config.get("iceServers"))
        stage = "create_source_peer"
        source_pc = RTCPeerConnection(configuration=RTCConfiguration(iceServers=ice_servers))
        source_pc._realme_video_consumer_tasks = []
        source_pc._realme_silence_tracks = []
        stage = "add_source_transceiver"
        source_transceiver = source_pc.addTransceiver("audio", direction="recvonly")
        log("tuya_audio_receive_mode", sessionIdSuffix=suffix(stream_id), direction="recvonly")
        source_pc.addTransceiver("video", direction="recvonly")
        # Keep aiortc's default audio codec offer. Tuya's WebRTC sample also
        # offers the browser's normal audio codec set; forcing PCMU alone may
        # negotiate a track while preventing the camera from sending media.
        log("tuya_audio_codec_offer_mode", sessionIdSuffix=suffix(stream_id), mode="default_capabilities")
        track_future = asyncio.get_running_loop().create_future()

        @source_pc.on("track")
        async def on_track(track):
            if track.kind == "audio" and not track_future.done():
                track_future.set_result(track)
                log("tuya_audio_track_received", sessionIdSuffix=suffix(stream_id))
            elif track.kind == "video":
                log("tuya_video_track_discarding", sessionIdSuffix=suffix(stream_id))
                task = asyncio.create_task(discard_video_track(track, stream_id))
                source_pc._realme_video_consumer_tasks.append(task)
            else:
                log("tuya_unexpected_track_ignored", sessionIdSuffix=suffix(stream_id), kind=track.kind)

        @source_pc.on("iceconnectionstatechange")
        async def on_source_ice_state():
            state = source_pc.iceConnectionState
            log("tuya_ice_state", sessionIdSuffix=suffix(stream_id), state=state)
            if state in ("failed", "closed") and not track_future.done():
                track_future.set_exception(RuntimeError(f"tuya_ice_{state}"))

        @source_pc.on("connectionstatechange")
        async def on_source_connection_state():
            state = source_pc.connectionState
            log("tuya_connection_state", sessionIdSuffix=suffix(stream_id), state=state)

        stage = "create_source_offer"
        offer = await source_pc.createOffer()
        stage = "set_source_local_description"
        await source_pc.setLocalDescription(offer)
        local_sdp = source_pc.localDescription.sdp
        log("tuya_audio_offer_codecs", sessionIdSuffix=suffix(stream_id), codecs=sdp_audio_codecs(local_sdp))
        stage = "send_offer_to_tuya"
        response = await bridge_request(
            "/tv/api/audio/source/offer",
            ticket,
            {"cameraId": camera_id, "streamId": stream_id, "sdp": local_sdp},
        )
        stage = "validate_tuya_answer"
        if response.get("type") != "answer" or not isinstance(response.get("sdp"), str):
            raise AudioGatewayFailure(stage, "invalid_response")
        stage = "apply_tuya_answer"
        await source_pc.setRemoteDescription(RTCSessionDescription(sdp=response["sdp"], type="answer"))
        log("tuya_audio_answer_codecs", sessionIdSuffix=suffix(stream_id), codecs=sdp_audio_codecs(response["sdp"]))
        answer_candidates = {
            line[2:].strip() for line in response["sdp"].splitlines()
            if line.lower().startswith("a=candidate:")
        }
        stage = "apply_tuya_candidates"
        for candidate_data in response.get("candidates", []):
            candidate_text = str(candidate_data.get("candidate") or "").strip().removeprefix("a=")
            if candidate_text in answer_candidates:
                continue
            candidate = parse_candidate(
                candidate_text,
                candidate_data.get("sdpMid") or "0",
                candidate_data.get("sdpMLineIndex", 0),
            )
            if candidate:
                await source_pc.addIceCandidate(candidate)
        stage = "wait_for_tuya_audio_track"
        source_track = await asyncio.wait_for(track_future, timeout=14)
        return source_pc, source_track
    except AudioGatewayFailure:
        await close_pc(source_pc)
        raise
    except Exception as error:
        await close_pc(source_pc)
        raise AudioGatewayFailure(stage, safe_failure_reason(error)) from error


async def offer(request):
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"error": "invalid_json"}, status=400)
    if not isinstance(payload, dict):
        return web.json_response({"error": "invalid_json"}, status=400)
    ticket = request.headers.get("Authorization", "").removeprefix("Bearer ")
    camera_id = payload.get("cameraId")
    stream_id = payload.get("streamId")
    try:
        if not ticket or not isinstance(camera_id, str) or not STREAM_ID_RE.fullmatch(str(stream_id or "")):
            raise ValueError("invalid_session")
        validate_offer(payload.get("sdp"))
    except ValueError as error:
        return web.json_response({"error": str(error)}, status=400)

    await close_session(stream_id, "superseded_offer")
    lock = CAMERA_LOCKS.setdefault(camera_id, asyncio.Lock())
    if lock.locked():
        return web.json_response({"error": "camera_audio_session_busy"}, status=409)
    await lock.acquire()
    source_pc = None
    viewer_pc = None
    stage = "create_tuya_source"
    try:
        source_pc, source_track = await create_tuya_source(camera_id, stream_id, ticket)
        stage = "configure_tv_viewer"
        audio_track = OpusAudioRelayTrack(source_track)
        viewer_pc = RTCPeerConnection(configuration=RTCConfiguration(
            iceServers=[RTCIceServer(urls="stun:stun.l.google.com:19302")],
        ))
        await viewer_pc.setRemoteDescription(RTCSessionDescription(sdp=payload["sdp"], type="offer"))
        transceiver = next((item for item in viewer_pc.getTransceivers() if item.kind == "audio"), None)
        if transceiver is None:
            raise ValueError("viewer_audio_transceiver_missing")
        opus_codecs = [codec for codec in RTCRtpSender.getCapabilities("audio").codecs
                       if codec.mimeType.lower() == "audio/opus"]
        if not opus_codecs:
            raise RuntimeError("gateway_opus_encoder_unavailable")
        transceiver.setCodecPreferences(opus_codecs)
        transceiver.sender.replaceTrack(audio_track)
        transceiver.direction = "sendonly"

        @viewer_pc.on("connectionstatechange")
        async def on_viewer_connection_state_change():
            await on_viewer_state_change(stream_id, viewer_pc)

        answer = await viewer_pc.createAnswer()
        await viewer_pc.setLocalDescription(answer)
        if not viewer_pc.localDescription or viewer_pc.localDescription.type != "answer":
            raise RuntimeError("gateway_answer_missing")

        SESSIONS[stream_id] = {
            "camera_id": camera_id,
            "ticket": ticket,
            "source_pc": source_pc,
            "viewer_pc": viewer_pc,
            "audio_track": audio_track,
            "expires_at": time.monotonic() + SESSION_MAX_AGE_SECONDS,
            "lock": lock,
        }
        SESSIONS[stream_id]["stats_task"] = asyncio.create_task(
            monitor_media_rtp(stream_id, source_pc, viewer_pc),
        )
        lock = None
        source_sdp = source_pc.remoteDescription.sdp if source_pc.remoteDescription else ""
        log("answer_ready", sessionIdSuffix=suffix(stream_id), sourceCodecs=sdp_audio_codecs(source_sdp), outputCodec="Opus")
        return web.json_response({"type": "answer", "sdp": viewer_pc.localDescription.sdp})
    except Exception as error:
        await close_pc(viewer_pc)
        await close_pc(source_pc)
        with suppress(Exception):
            await bridge_request(
                "/tv/api/audio/source/end",
                ticket,
                {"cameraId": camera_id, "streamId": stream_id},
            )
        if lock and lock.locked():
            lock.release()
        stage = getattr(error, "stage", stage)
        reason = getattr(error, "reason", type(error).__name__)
        log("offer_failed", sessionIdSuffix=suffix(stream_id), stage=stage, reason=reason)
        return web.json_response({"error": f"audio_session_failed_{stage}_{reason}"}, status=502)


async def end(request):
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"error": "invalid_json"}, status=400)
    if not isinstance(payload, dict):
        return web.json_response({"error": "invalid_json"}, status=400)
    ticket = request.headers.get("Authorization", "").removeprefix("Bearer ")
    stream_id = payload.get("streamId")
    entry = SESSIONS.get(stream_id) if isinstance(stream_id, str) else None
    if not ticket or not isinstance(stream_id, str) or not STREAM_ID_RE.fullmatch(stream_id):
        return web.json_response({"error": "invalid_session"}, status=404)
    if entry:
        if ticket != entry.get("ticket"):
            return web.json_response({"error": "invalid_session"}, status=404)
        await close_session(stream_id, "client_end")
    else:
        camera_id = payload.get("cameraId")
        if not isinstance(camera_id, str):
            return web.json_response({"error": "invalid_session"}, status=404)
        try:
            await bridge_request(
                "/tv/api/audio/source/end",
                ticket,
                {"cameraId": camera_id, "streamId": stream_id},
            )
        except Exception:
            return web.json_response({"error": "invalid_session"}, status=404)
    return web.json_response({"ended": True})


async def on_viewer_state_change(stream_id, pc):
    state = pc.connectionState
    log("viewer_connection_state", sessionIdSuffix=suffix(stream_id), state=state)
    if state in ("failed", "closed"):
        await close_session(stream_id, f"viewer_{state}")


async def main():
    app = web.Application(client_max_size=MAX_BODY_BYTES, middlewares=[cors])
    app.router.add_get("/health", health)
    app.router.add_post("/v1/audio/offer", offer)
    app.router.add_post("/v1/audio/end", end)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    runner = web.AppRunner(app, access_log=None)
    await runner.setup()
    site = web.TCPSite(runner, BIND, PORT)
    await site.start()
    log("listening", bind=BIND, port=PORT)
    await asyncio.Event().wait()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass

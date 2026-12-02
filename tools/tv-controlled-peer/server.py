#!/usr/bin/env python3
"""Temporary local WebRTC answerer for one SmartThings TV diagnostic attempt."""

import asyncio
import hmac
import ipaddress
import json
import os
import re
import time

from aiohttp import web
from aiortc import (
    RTCConfiguration,
    RTCIceCandidate,
    RTCPeerConnection,
    RTCSessionDescription,
    VideoStreamTrack,
)
from aiortc.sdp import candidate_from_sdp


MAX_BODY_BYTES = 64 * 1024
SESSION_TTL_SECONDS = 120
SESSION_ID = re.compile(r"^[a-f0-9]{32}$")
PEERS = {}
TOKEN = os.environ.get("TV_TEST_PEER_TOKEN", "")
ADVERTISE_IP = os.environ.get("TV_TEST_ADVERTISE_IP", "")
PORT = int(os.environ.get("TV_TEST_PEER_PORT", "18765"))


def log(event, **fields):
    print(json.dumps({"source": "tv_controlled_peer", "event": event, **fields}), flush=True)


def validate_config():
    if len(TOKEN) < 32:
        raise SystemExit("TV_TEST_PEER_TOKEN must be set to a random value of at least 32 characters.")
    try:
        address = ipaddress.ip_address(ADVERTISE_IP)
    except ValueError as exc:
        raise SystemExit("TV_TEST_ADVERTISE_IP must be the laptop's IPv4 address reachable by the TV.") from exc
    if address.version != 4 or not address.is_private:
        raise SystemExit("TV_TEST_ADVERTISE_IP must be a private IPv4 address on the TV's LAN.")


def authorized(request):
    supplied = request.headers.get("Authorization", "")
    return hmac.compare_digest(supplied, f"Bearer {TOKEN}")


def session_suffix(session_id):
    return session_id[-8:]


def filter_local_candidates(sdp):
    """Keep only UDP host candidates on the advertised TV-reachable address."""
    normalized = sdp.replace("\r\n", "\n").replace("\r", "\n")
    lines = []
    current_kind = None
    video_candidates = []
    for line in normalized.split("\n"):
        if line.startswith("m="):
            current_kind = line[2:].split(None, 1)[0].lower()
        if line.startswith("a=candidate:"):
            fields = line[2:].split()
            keep = (
                len(fields) >= 8
                and fields[2].lower() == "udp"
                and fields[4] == ADVERTISE_IP
                and fields[6].lower() == "typ"
                and fields[7].lower() == "host"
            )
            if not keep:
                continue
            if current_kind == "video":
                video_candidates.append(line[2:])
        lines.append(line)
    if not video_candidates:
        raise ValueError("no_video_host_candidate_on_advertised_address")
    return "\r\n".join(lines).rstrip("\r\n") + "\r\n", video_candidates


async def close_peer(session_id, reason):
    entry = PEERS.pop(session_id, None)
    if not entry:
        return False
    try:
        await entry["pc"].close()
    except Exception:
        pass
    log("peer_closed", sessionIdSuffix=session_suffix(session_id), reason=reason)
    return True


async def cleanup_expired(app):
    while True:
        await asyncio.sleep(5)
        now = time.monotonic()
        expired = [session_id for session_id, entry in PEERS.items() if entry["expires_at"] <= now]
        for session_id in expired:
            await close_peer(session_id, "session_timeout")


async def on_startup(app):
    app["cleanup_task"] = asyncio.create_task(cleanup_expired(app))


async def on_cleanup(app):
    app["cleanup_task"].cancel()
    await asyncio.gather(app["cleanup_task"], return_exceptions=True)
    for session_id in list(PEERS):
        await close_peer(session_id, "server_shutdown")


async def health(_request):
    return web.json_response({"status": "ok"}, headers={"Cache-Control": "no-store"})


async def peer(request):
    if not authorized(request):
        return web.json_response({"error": "unauthorized"}, status=401)
    try:
        payload = await request.json()
    except Exception:
        return web.json_response({"error": "invalid_json"}, status=400)

    action = payload.get("action")
    session_id = payload.get("sessionId", "")
    if not isinstance(session_id, str) or not SESSION_ID.fullmatch(session_id):
        return web.json_response({"error": "invalid_session"}, status=400)

    if action == "offer":
        return await handle_offer(session_id, payload)
    if action == "clientIce":
        return await handle_client_ice(session_id, payload)
    if action == "end":
        handled = await close_peer(session_id, "smartthings_end")
        return web.json_response({"handled": handled}, status=200 if handled else 404)
    return web.json_response({"error": "unsupported_action"}, status=400)


async def handle_offer(session_id, payload):
    offer = payload.get("sdp")
    if not isinstance(offer, str) or not offer or len(offer.encode()) > MAX_BODY_BYTES:
        return web.json_response({"error": "invalid_offer"}, status=400)
    if not any(line.startswith("m=video ") for line in offer.splitlines()):
        return web.json_response({"error": "offer_missing_video"}, status=422)

    await close_peer(session_id, "superseded_offer")
    pc = RTCPeerConnection(configuration=RTCConfiguration(iceServers=[]))
    stage = "set_remote_description"

    @pc.on("iceconnectionstatechange")
    async def ice_state_changed():
        log(
            "ice_state",
            sessionIdSuffix=session_suffix(session_id),
            state=pc.iceConnectionState,
        )

    @pc.on("connectionstatechange")
    async def connection_state_changed():
        log(
            "connection_state",
            sessionIdSuffix=session_suffix(session_id),
            state=pc.connectionState,
        )

    try:
        await asyncio.wait_for(
            pc.setRemoteDescription(RTCSessionDescription(sdp=offer, type="offer")),
            timeout=8,
        )
        stage = "configure_test_tracks"
        video_transceiver = next(
            (transceiver for transceiver in pc.getTransceivers() if transceiver.kind == "video"),
            None,
        )
        if video_transceiver is None:
            raise ValueError("offer_has_no_video_transceiver")
        video_transceiver.sender.replaceTrack(VideoStreamTrack())
        video_transceiver.direction = "sendonly"
        for transceiver in pc.getTransceivers():
            if transceiver.kind == "audio":
                transceiver.direction = "inactive"

        stage = "create_answer"
        answer = await asyncio.wait_for(pc.createAnswer(), timeout=8)
        tv_shaped_offer = "a=group:BUNDLE" not in offer
        answer_sdp = answer.sdp
        if tv_shaped_offer:
            # Tizen's offer uses actpass, but some older viewers do not answer
            # the DTLS handshake when the peer selects active. Try the opposite
            # valid role for this TV-shaped diagnostic offer only.
            answer_sdp = answer_sdp.replace("a=setup:active", "a=setup:passive")
            answer = RTCSessionDescription(sdp=answer_sdp, type="answer")
        stage = "gather_candidates"
        await asyncio.wait_for(pc.setLocalDescription(answer), timeout=8)
        if not pc.localDescription or pc.localDescription.type != "answer":
            raise ValueError("local_answer_missing")
        filtered_sdp, video_candidates = filter_local_candidates(pc.localDescription.sdp)
        PEERS[session_id] = {
            "pc": pc,
            "expires_at": time.monotonic() + SESSION_TTL_SECONDS,
        }
        log(
            "answer_ready",
            sessionIdSuffix=session_suffix(session_id),
            candidateCount=len(video_candidates),
            candidateTypes=["host/udp"] * len(video_candidates),
            mediaKinds=[transceiver.kind for transceiver in pc.getTransceivers()],
            dtlsSetup="passive" if tv_shaped_offer else "active",
        )
        return web.json_response({
            "type": "answer",
            "sdp": filtered_sdp,
            "candidates": video_candidates,
        }, headers={"Cache-Control": "no-store"})
    except Exception as exc:
        await pc.close()
        log(
            "offer_failed",
            sessionIdSuffix=session_suffix(session_id),
            stage=stage,
            errorType=type(exc).__name__,
        )
        return web.json_response({"error": stage}, status=422)


async def handle_client_ice(session_id, payload):
    entry = PEERS.get(session_id)
    if not entry:
        return web.json_response({"handled": False}, status=404)
    value = payload.get("candidate")
    if not isinstance(value, str) or not value:
        return web.json_response({"error": "invalid_candidate"}, status=400)
    try:
        candidate_text = value.removeprefix("a=").removeprefix("candidate:")
        candidate = candidate_from_sdp(candidate_text)
        candidate.sdpMid = payload.get("sdpMid")
        candidate.sdpMLineIndex = payload.get("sdpMLineIndex")
        await entry["pc"].addIceCandidate(candidate)
        entry["expires_at"] = time.monotonic() + SESSION_TTL_SECONDS
        log(
            "client_candidate_added",
            sessionIdSuffix=session_suffix(session_id),
            candidateType=candidate.type,
            protocol=candidate.protocol,
        )
        return web.json_response({"handled": True}, headers={"Cache-Control": "no-store"})
    except Exception as exc:
        log(
            "client_candidate_failed",
            sessionIdSuffix=session_suffix(session_id),
            errorType=type(exc).__name__,
        )
        return web.json_response({"error": "candidate_failed"}, status=422)


def main():
    validate_config()
    app = web.Application(client_max_size=MAX_BODY_BYTES)
    app.router.add_get("/health", health)
    app.router.add_post("/peer", peer)
    app.on_startup.append(on_startup)
    app.on_cleanup.append(on_cleanup)
    log("server_starting", bind=f"127.0.0.1:{PORT}", advertiseAddress="private_ipv4")
    web.run_app(app, host="127.0.0.1", port=PORT, access_log=None)


if __name__ == "__main__":
    main()

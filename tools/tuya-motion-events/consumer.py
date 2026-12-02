#!/usr/bin/env python3
"""Consume Tuya camera alarms from Message Service and forward sanitized events.

The service reads secrets from the process environment. It never logs decrypted
Tuya payloads, credentials, image URLs, or camera identifiers.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import re
import signal
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Iterator

import pulsar
from Crypto.Cipher import AES
from Crypto.Util.Padding import unpad


LOG = logging.getLogger("tuya_motion_events")
STOP = threading.Event()
SAFE_VALUE_ERROR_REASONS = {
    "invalid message envelope",
    "message decryption failed",
    "decrypted message is not JSON",
    "unsupported message encryption mode",
}
MQ_ENDPOINT = os.environ.get("TUYA_MQ_ENDPOINT", "pulsar+ssl://mqe.tuyain.com:7285/")
MQ_ENV = os.environ.get("TUYA_MQ_ENV", "event")
DEFAULT_ENCRYPTION = os.environ.get("TUYA_MESSAGE_ENCRYPTION", "aes_gcm").lower()
INGEST_URL = os.environ.get("EVENT_INGEST_URL", "")
INGEST_TOKEN = os.environ.get("EVENT_INGEST_TOKEN", "")
ALLOWED_CAMERA_IDS = {
    item.strip() for item in os.environ.get("ALLOWED_CAMERA_IDS", "").split(",") if item.strip()
}
CAMERA_NAMES: dict[str, str] = {}
RECENT_PRIMARY_MOTION: dict[str, float] = {}


def required(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise RuntimeError(f"required setting missing: {name}")
    return value


def tuya_auth(access_id: str, access_secret: str) -> pulsar.AuthenticationBasic:
    secret_hash = hashlib.md5(access_secret.encode("utf-8")).hexdigest()
    combined_hash = hashlib.md5((access_id + secret_hash).encode("utf-8")).hexdigest()
    password = '"' + combined_hash[8:24] + '"}'
    username = '{{"username": "{}","password"'.format(access_id)
    return pulsar.AuthenticationBasic(username, password, "auth1")


def decrypt_payload(message: Any, access_secret: str, previous_access_secret: str = "") -> str:
    envelope: dict[str, Any] = {}
    encrypted = b""
    try:
        envelope = json.loads(message.data().decode("utf-8"))
        encrypted = base64.b64decode(envelope["data"], validate=True)
    except Exception as exc:
        raise ValueError("invalid message envelope") from exc

    mode = (message.properties() or {}).get("em", DEFAULT_ENCRYPTION).lower()
    if mode not in {"aes_gcm", "gcm", "aes_ecb", "ecb"}:
        raise ValueError("unsupported message encryption mode")
    if mode in {"aes_gcm", "gcm"} and len(encrypted) < 28:
        raise ValueError("message decryption failed")

    key_candidates = [("active", access_secret)]
    if previous_access_secret and previous_access_secret != access_secret:
        key_candidates.append(("previous", previous_access_secret))

    last_error: Exception | None = None
    for key_name, secret in key_candidates:
        key = secret[8:24].encode("utf-8")
        try:
            if mode in {"aes_gcm", "gcm"}:
                cipher = AES.new(key, AES.MODE_GCM, nonce=encrypted[:12])
                plaintext = cipher.decrypt_and_verify(encrypted[12:-16], encrypted[-16:])
            else:
                plaintext = unpad(AES.new(key, AES.MODE_ECB).decrypt(encrypted), AES.block_size)
            if key_name == "previous":
                LOG.warning("tuya_message_decrypted_with_previous_key mode=%s", mode)
            return plaintext.decode("utf-8")
        except Exception as exc:
            last_error = exc

    exc = last_error or ValueError("decryption failed")
    safe_mode = mode if mode in {"aes_gcm", "gcm", "aes_ecb", "ecb"} else "unknown"
    reason = "gcm_authentication_failed" if str(exc) == "MAC check failed" else type(exc).__name__
    protocol = envelope.get("protocol", "unknown")
    pushed_at = envelope.get("t", "unknown")
    if not isinstance(protocol, (str, int)):
        protocol = "unknown"
    if not isinstance(pushed_at, (str, int)):
        pushed_at = "unknown"
    LOG.warning(
        "tuya_payload_decrypt_failed mode=%s protocol=%s pushed_at=%s cipher_bytes=%d key_candidates=%d reason=%s",
        safe_mode,
        protocol,
        pushed_at,
        len(encrypted),
        len(key_candidates),
        reason,
    )
    raise ValueError("message decryption failed") from exc


def _json_if_encoded(value: Any) -> Any:
    if isinstance(value, str):
        text = value.strip()
        if text.startswith(("{", "[")):
            try:
                return json.loads(text)
            except (ValueError, TypeError):
                return value
    return value


def walk_nodes(value: Any, depth: int = 0) -> Iterator[dict[str, Any]]:
    if depth > 12:
        return
    value = _json_if_encoded(value)
    if isinstance(value, dict):
        yield value
        for child in value.values():
            yield from walk_nodes(child, depth + 1)
    elif isinstance(value, list):
        for child in value:
            yield from walk_nodes(child, depth + 1)


def parse_timestamp(nodes: list[dict[str, Any]]) -> int:
    for node in nodes:
        for key in ("happenTime", "eventTime", "timestamp", "time", "t"):
            value = node.get(key)
            if isinstance(value, (int, float)) and value > 0:
                stamp = int(value)
                return stamp * 1000 if stamp < 10_000_000_000 else stamp
    return int(time.time() * 1000)


def extract_event(plaintext: str, message_id: str) -> dict[str, Any] | None:
    try:
        payload = json.loads(plaintext)
    except (ValueError, TypeError) as exc:
        raise ValueError("decrypted message is not JSON") from exc

    nodes = list(walk_nodes(payload))
    camera_id = next((
        str(node.get(key))
        for node in nodes
        for key in ("devId", "deviceId", "device_id")
        if isinstance(node.get(key), str) and node.get(key)
    ), None)
    if not camera_id or camera_id not in ALLOWED_CAMERA_IDS:
        return None

    alarm_node = next((node for node in nodes if (
        str(node.get("eventType", "")).lower() == "edge_device_alarm"
        or str(node.get("code", "")).lower() in {
            "alarm_info_report", "movement_detect_pic", "initiative_message",
        }
        or "alarm" in str(node.get("eventType", "")).lower()
    )), None)
    if alarm_node is None:
        return None

    alarm_nodes = list(walk_nodes(alarm_node))
    private_or_binary_keys = {
        "alarmimageid", "alarmimageurl", "data", "devid", "deviceid", "device_id",
        "image", "localpicurl", "pic", "rawimage", "snapshot", "url", "video",
    }
    searchable = " ".join(
        str(value)
        for node in alarm_nodes
        for key, value in node.items()
        if key.lower() not in private_or_binary_keys
        and isinstance(value, (str, int, float))
        and len(str(value)) <= 512
    ).lower()
    motion_terms = ("motion", "movement", "pir", "human", "person", "intrusion", "webcam_vca")
    # This camera reports its motion alarm as DP 212 inside initiative_message.
    # Tuya's numeric DP ID is the signal here; the encrypted value itself is not
    # needed to label the notification and must not be logged or forwarded.
    motion_dp_212 = any(
        str(node.get("dpId", node.get("dp_id", ""))).strip() == "212"
        or (str(node.get("code", "")).lower() == "initiative_message" and "212" in node)
        for node in alarm_nodes
    )
    is_motion = motion_dp_212 or any(term in searchable for term in motion_terms)
    message = "Motion detected" if is_motion else "Camera alert detected"

    if is_motion:
        for node in alarm_nodes:
            for key in ("alarmCont", "eventName", "description", "msgCode", "eventCode", "subScene"):
                candidate = node.get(key)
                if isinstance(candidate, str) and candidate.strip():
                    safe_candidate = " ".join(candidate.split())[:120]
                    if any(term in safe_candidate.lower() for term in motion_terms):
                        message = safe_candidate
                    break
            if message != "Motion detected":
                break
    message = " ".join(message.split())[:120]

    event_source_id = next((
        str(node.get(key))
        for node in nodes
        for key in ("dataId", "alarmId", "eventId")
        if isinstance(node.get(key), (str, int)) and str(node.get(key))
    ), "")
    occurred_at = parse_timestamp(alarm_nodes)
    # Tuya may reuse an alarm/data ID across separate motion triggers. Include the
    # Pulsar message ID and event timestamp so each trigger has its own queue ID,
    # while a redelivery of the same Pulsar message remains deduplicated.
    delivery_identity = message_id if message_id and message_id != "unknown" else str(occurred_at)
    event_identity = ":".join((camera_id, event_source_id, delivery_identity))
    event_id = hashlib.sha256(event_identity.encode("utf-8")).hexdigest()[:32]
    return {
        "eventId": event_id,
        "cameraId": camera_id,
        "cameraName": CAMERA_NAMES.get(camera_id, "Camera"),
        "kind": "motion" if is_motion else "camera_alert",
        "message": message,
        "occurredAt": occurred_at,
    }


def post_event(event: dict[str, Any]) -> str:
    body = json.dumps(event, separators=(",", ":")).encode("utf-8")
    request = urllib.request.Request(
        INGEST_URL,
        data=body,
        headers={
            "Authorization": "Bearer " + INGEST_TOKEN,
            "Content-Type": "application/json",
            "User-Agent": "Realme-Tuya-Events/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=8) as response:
            if response.status < 200 or response.status >= 300:
                raise RuntimeError(f"event_ingest_http_{response.status}")
            try:
                body = json.loads(response.read().decode("utf-8"))
            except (ValueError, UnicodeDecodeError):
                body = {}
            ignored = body.get("ignored", "") if isinstance(body, dict) else ""
            return ignored if ignored in {"stale_event"} else ""
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"event_ingest_http_{exc.code}") from exc


def message_protocol(message: Any) -> str:
    try:
        envelope = json.loads(message.data().decode("utf-8"))
        protocol = envelope.get("protocol", "unknown")
        return str(protocol) if isinstance(protocol, (str, int)) else "unknown"
    except Exception:
        return "unknown"


def safe_message_id(message: Any) -> str:
    try:
        return str(message.message_id())
    except Exception:
        return "unknown"


def log_message_metadata(message: Any, plaintext: str) -> None:
    """Log routing and schema hints only, never device IDs or property values."""
    protocol: Any = "unknown"
    biz_code = "unknown"
    codes: list[str] = []
    payload: Any = None
    try:
        envelope = json.loads(message.data().decode("utf-8"))
        protocol = envelope.get("protocol", "unknown")
        if not isinstance(protocol, (str, int)):
            protocol = "unknown"
    except Exception:
        pass
    try:
        payload = json.loads(plaintext)
        if isinstance(payload, dict):
            candidate = payload.get("bizCode")
            if isinstance(candidate, str):
                biz_code = candidate
        for node in walk_nodes(payload):
            for key in ("code", "eventCode"):
                value = node.get(key)
                if isinstance(value, str):
                    safe = re.sub(r"[^A-Za-z0-9_.:-]", "", value)[:64]
                    if safe and safe not in codes:
                        codes.append(safe)
                        if len(codes) == 16:
                            break
            if len(codes) == 16:
                break
    except Exception:
        pass
    nodes = list(walk_nodes(payload)) if payload is not None else []
    camera_id = next((
        str(node.get(key))
        for node in nodes
        for key in ("devId", "deviceId", "device_id")
        if isinstance(node.get(key), str) and node.get(key)
    ), None)
    initiative_nodes = [node for node in nodes if str(node.get("code", "")).lower() == "initiative_message"]
    initiative_keys: set[str] = set()
    for node in initiative_nodes:
        initiative_keys.update(str(key) for key in node.keys())
    safe_key_names = {
        "alarmcont", "alarmtype", "eventname", "eventtype", "message", "msgcode",
        "name", "rawdata", "scene", "subscene", "tuyaalarmtype", "type", "value",
    }
    motion_terms = ("motion", "movement", "pir", "human", "person", "intrusion", "webcam_vca", "ipc_motion")
    motion_hint = any(
        any(term in str(node.get(key, "")).lower() for term in motion_terms)
        for node in nodes
        for key in safe_key_names
        if isinstance(node.get(key), (str, int, float)) and len(str(node.get(key))) <= 512
    ) or any(
        str(node.get("dpId", node.get("dp_id", ""))).strip() == "212"
        or (str(node.get("code", "")).lower() == "initiative_message" and "212" in node)
        for node in nodes
    )
    LOG.info(
        "tuya_message_received protocol=%s biz_code=%s codes=%s camera_id_present=%s camera_allowed=%s initiative_count=%d initiative_keys=%s motion_hint=%s",
        protocol,
        re.sub(r"[^A-Za-z0-9_.:-]", "", biz_code)[:64],
        ",".join(codes) if codes else "none",
        bool(camera_id),
        bool(camera_id and camera_id in ALLOWED_CAMERA_IDS),
        len(initiative_nodes),
        ",".join(sorted(re.sub(r"[^A-Za-z0-9_.:-]", "", key)[:48] for key in initiative_keys)[:24]) or "none",
        motion_hint,
    )


def handle_message(message: Any, access_secret: str, previous_access_secret: str, consumer: Any) -> None:
    message_id = safe_message_id(message)
    protocol = message_protocol(message)
    try:
        plaintext = decrypt_payload(message, access_secret, previous_access_secret)
        log_message_metadata(message, plaintext)
        event = extract_event(plaintext, message_id)
        suppress_legacy_mirror = False
        if event and event["kind"] == "motion":
            camera_id = event["cameraId"]
            now = time.monotonic()
            previous = RECENT_PRIMARY_MOTION.get(camera_id)
            if protocol == "1000":
                RECENT_PRIMARY_MOTION[camera_id] = now
            elif protocol == "4" and previous is not None and now - previous <= 2.0:
                # Tuya sends the same DP 212 motion in devicePropertyMessage
                # (protocol 1000) and a legacy protocol 4 mirror ~150 ms later.
                suppress_legacy_mirror = True
        if event and suppress_legacy_mirror:
            LOG.info("legacy protocol-4 motion mirror suppressed")
        elif event:
            ignored = post_event(event)
            if ignored:
                LOG.warning("camera alert accepted but not queued reason=%s", ignored)
            else:
                LOG.info("camera alert forwarded kind=%s", event["kind"])
        consumer.acknowledge(message)
    except Exception as exc:
        reason = str(exc) if isinstance(exc, ValueError) else type(exc).__name__
        if isinstance(exc, RuntimeError) and re.fullmatch(r"event_ingest_http_[0-9]{3}", str(exc)):
            reason = str(exc)
        elif isinstance(exc, urllib.error.URLError):
            reason = "event_ingest_network_error"
        elif reason not in SAFE_VALUE_ERROR_REASONS:
            reason = type(exc).__name__
        LOG.warning("message processing deferred reason=%s", reason)
        consumer.negative_acknowledge(message)


def stop(*_: Any) -> None:
    STOP.set()


def main() -> None:
    logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(message)s")
    access_id = required("TUYA_ACCESS_ID")
    access_secret = required("TUYA_ACCESS_SECRET")
    previous_access_secret = os.environ.get("TUYA_ACCESS_SECRET_PREVIOUS", "").strip()
    global INGEST_URL, INGEST_TOKEN, ALLOWED_CAMERA_IDS, CAMERA_NAMES
    INGEST_URL = required("EVENT_INGEST_URL")
    INGEST_TOKEN = required("EVENT_INGEST_TOKEN")
    try:
        camera_map = json.loads(required("CAMERA_NAMES_JSON"))
        CAMERA_NAMES = {str(key): str(value) for key, value in camera_map.items()
                        if isinstance(key, str) and isinstance(value, str) and value.strip()}
        ALLOWED_CAMERA_IDS = set(CAMERA_NAMES)
    except Exception as exc:
        raise RuntimeError("CAMERA_NAMES_JSON must be a JSON object of device IDs to display names") from exc
    if not ALLOWED_CAMERA_IDS:
        raise RuntimeError("CAMERA_NAMES_JSON must contain at least one camera")
    if len(access_secret) < 24:
        raise RuntimeError("Tuya access secret has an unexpected length")
    if previous_access_secret and len(previous_access_secret) < 24:
        raise RuntimeError("previous Tuya access secret has an unexpected length")
    if MQ_ENV not in {"event", "event-test"}:
        raise RuntimeError("TUYA_MQ_ENV must be event or event-test")
    if not INGEST_URL.startswith("https://"):
        raise RuntimeError("EVENT_INGEST_URL must use HTTPS")

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    topic = f"{access_id}/out/{MQ_ENV}"
    client = pulsar.Client(MQ_ENDPOINT, authentication=tuya_auth(access_id, access_secret))
    consumer = client.subscribe(
        topic,
        subscription_name=access_id + "-sub",
        consumer_type=pulsar.ConsumerType.Failover,
        receiver_queue_size=50,
    )
    LOG.info("connected to Tuya Message Service region=IN environment=%s", MQ_ENV)
    try:
        while not STOP.is_set():
            try:
                message = consumer.receive(timeout_millis=5000)
            except Exception as exc:
                timeout_type = getattr(pulsar, "Timeout", ())
                if timeout_type and isinstance(exc, timeout_type):
                    continue
                LOG.warning("queue receive error type=%s", type(exc).__name__)
                time.sleep(2)
                continue
            handle_message(message, access_secret, previous_access_secret, consumer)
    finally:
        try:
            consumer.close()
        finally:
            client.close()
        LOG.info("consumer stopped")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Deploy this bridge to Cloudflare Workers using the account API."""

import json
import os
import re
import secrets
import stat
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


PROJECT = Path(__file__).resolve().parents[1]
WORK = Path(os.environ.get("REALME_CAMERA_WORKDIR", PROJECT.parents[1]))
SECURE_DIR = Path.home() / ".config" / "realme-camera-bridge"
ACCESS_FILE = SECURE_DIR / "cloudflare-access.json"
SMARTTHINGS_FILE = SECURE_DIR / "smartthings-oauth.json"
SMARTTHINGS_CALLBACK_FILE = SECURE_DIR / "smartthings-callback-oauth.json"
OVERRIDES_FILE = SECURE_DIR / "cloudflare-overrides.json"
TV_TEST_PEER_FILE = SECURE_DIR / "tv-controlled-peer.json"
API_ROOT = "https://api.cloudflare.com/client/v4"


class DeployError(Exception):
    pass


def read_json(path):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError as exc:
        raise DeployError(f"Required config file is missing: {path}") from exc
    except (OSError, json.JSONDecodeError) as exc:
        raise DeployError(f"Could not read config file: {path}") from exc


def require_private(path):
    try:
        mode = stat.S_IMODE(path.stat().st_mode)
    except OSError as exc:
        raise DeployError(f"Could not inspect permissions on: {path}") from exc
    if mode & 0o077:
        raise DeployError(f"Set {path} permissions to 600 before deploying.")


def runtime_secrets(worker_name="realme-camera-bridge"):
    if worker_name == "realme-camera-events":
        event_secrets_file = SECURE_DIR / "tv-motion-events-secrets.json"
        event_secrets = read_json(event_secrets_file)
        require_private(event_secrets_file)
        if any(not isinstance(event_secrets.get(key), str) or len(event_secrets[key]) < 32
               for key in ("ingest_token", "read_token")):
            raise DeployError("TV event Worker ingest/read tokens are missing or invalid.")
        return [
            {"type": "secret_text", "name": "EVENTS_INGEST_TOKEN", "text": event_secrets["ingest_token"]},
            {"type": "secret_text", "name": "EVENTS_READ_TOKEN", "text": event_secrets["read_token"]},
        ]

    oauth = read_json(WORK / "oauth-config.json")
    cameras = read_json(WORK / "camera-config.json")
    smartthings = read_json(SMARTTHINGS_FILE)
    smartthings_callback = read_json(SMARTTHINGS_CALLBACK_FILE)
    overrides = read_json(OVERRIDES_FILE)
    require_private(WORK / "oauth-config.json")
    require_private(WORK / "camera-config.json")
    require_private(WORK / "tuya-credentials")
    require_private(SMARTTHINGS_FILE)
    require_private(SMARTTHINGS_CALLBACK_FILE)
    require_private(OVERRIDES_FILE)

    tv_test_peer = {"enabled": False}
    if TV_TEST_PEER_FILE.exists():
        tv_test_peer_file = read_json(TV_TEST_PEER_FILE)
        require_private(TV_TEST_PEER_FILE)
        expected_peer_keys = {
            "TV_TEST_PEER_URL",
            "TV_TEST_PEER_TOKEN",
            "TV_TEST_PEER_DEVICE_ID",
        }
        if (not expected_peer_keys.issubset(tv_test_peer_file) or
                set(tv_test_peer_file) - expected_peer_keys - {"TV_TEST_PEER_ALLOW_NON_TV"} or any(
            not isinstance(tv_test_peer_file.get(key), str) or not tv_test_peer_file[key]
            for key in expected_peer_keys
        ) or ("TV_TEST_PEER_ALLOW_NON_TV" in tv_test_peer_file and
              not isinstance(tv_test_peer_file["TV_TEST_PEER_ALLOW_NON_TV"], bool))):
            raise DeployError(
                "Temporary TV peer config must contain TV_TEST_PEER_URL, "
                "TV_TEST_PEER_TOKEN, and TV_TEST_PEER_DEVICE_ID; "
                "TV_TEST_PEER_ALLOW_NON_TV may optionally be a boolean."
            )
        peer_url = urllib.parse.urlsplit(tv_test_peer_file["TV_TEST_PEER_URL"])
        if (peer_url.scheme != "https" or not peer_url.hostname or peer_url.username or
                peer_url.password or peer_url.fragment):
            raise DeployError("Temporary TV peer URL must be an HTTPS URL without credentials or a fragment.")
        if len(tv_test_peer_file["TV_TEST_PEER_TOKEN"]) < 32:
            raise DeployError("Temporary TV peer token must be at least 32 characters.")
        tv_test_peer = {
            "enabled": True,
            "url": tv_test_peer_file["TV_TEST_PEER_URL"],
            "token": tv_test_peer_file["TV_TEST_PEER_TOKEN"],
            "device_id": tv_test_peer_file["TV_TEST_PEER_DEVICE_ID"],
            "allow_non_tv_offers": tv_test_peer_file.get("TV_TEST_PEER_ALLOW_NON_TV", False),
        }

    tuya_lines = (WORK / "tuya-credentials").read_text().splitlines()
    if len(tuya_lines) != 2 or not all(tuya_lines):
        raise DeployError("Tuya credentials file must contain exactly two non-empty lines.")
    tuya_access_id, tuya_access_secret = tuya_lines

    required_oauth = (
        "OAUTH_CLIENT_ID",
        "OAUTH_CLIENT_SECRET",
        "OAUTH_SIGNING_SECRET",
        "GOOGLE_HOME_PAIRING_PIN",
        "GOOGLE_HOME_ACCOUNT_ID",
    )
    if any(not isinstance(oauth.get(key), str) or not oauth[key] for key in required_oauth):
        raise DeployError("Google OAuth config is incomplete.")
    required_smartthings = ("SMARTTHINGS_CLIENT_ID", "SMARTTHINGS_CLIENT_SECRET")
    if any(not isinstance(smartthings.get(key), str) or not smartthings[key]
           for key in required_smartthings):
        raise DeployError("SmartThings OAuth config is incomplete.")
    required_callback = ("SMARTTHINGS_CALLBACK_CLIENT_ID", "SMARTTHINGS_CALLBACK_CLIENT_SECRET")
    if any(not isinstance(smartthings_callback.get(key), str) or not smartthings_callback[key]
           for key in required_callback):
        raise DeployError("SmartThings callback credentials are incomplete.")
    if not isinstance(cameras, dict) or not cameras:
        raise DeployError("Camera config is empty or invalid.")

    allowed_override_names = {
        "GOOGLE_HOME_PAIRING_PIN",
        "SMARTTHINGS_PAIRING_PIN",
        "TV_APP_PAIRING_PIN",
    }
    allowed_overrides = {
        key: value for key, value in overrides.items()
        if key in allowed_override_names
    }
    tv_pairing_pin = allowed_overrides.get("TV_APP_PAIRING_PIN")
    if tv_pairing_pin is not None and (
            not isinstance(tv_pairing_pin, str) or not re.fullmatch(r"[A-Za-z0-9_-]{4,64}", tv_pairing_pin)):
        raise DeployError("TV_APP_PAIRING_PIN must contain 4 to 64 letters, numbers, underscores, or hyphens.")
    values = {
        **oauth,
        **allowed_overrides,
        "CAMERAS_JSON": json.dumps(cameras, separators=(",", ":")),
        **smartthings,
        **smartthings_callback,
        "TV_CONTROLLED_PEER_CONFIG": json.dumps(tv_test_peer, separators=(",", ":")),
        "TUYA_ACCESS_ID": tuya_access_id,
        "TUYA_ACCESS_SECRET": tuya_access_secret,
    }
    if worker_name == "realme-camera-tv":
        tv_pairing_pin = (
            allowed_overrides.get("TV_APP_PAIRING_PIN") or
            allowed_overrides.get("SMARTTHINGS_PAIRING_PIN") or
            oauth.get("GOOGLE_HOME_PAIRING_PIN")
        )
        if not isinstance(tv_pairing_pin, str) or not re.fullmatch(r"[A-Za-z0-9_-]{4,64}", tv_pairing_pin):
            raise DeployError("TV app pairing PIN must contain 4 to 64 letters, numbers, underscores, or hyphens.")
        tv_values = {
            "CAMERAS_JSON": values["CAMERAS_JSON"],
            "GOOGLE_HOME_ACCOUNT_ID": values["GOOGLE_HOME_ACCOUNT_ID"],
            "OAUTH_SIGNING_SECRET": values["OAUTH_SIGNING_SECRET"],
            "TUYA_ACCESS_ID": values["TUYA_ACCESS_ID"],
            "TUYA_ACCESS_SECRET": values["TUYA_ACCESS_SECRET"],
            "TV_APP_PAIRING_PIN": tv_pairing_pin,
        }
        return [
            {"type": "secret_text", "name": name, "text": value}
            for name, value in sorted(tv_values.items())
        ]
    return [
        {"type": "secret_text", "name": name, "text": value}
        for name, value in sorted(values.items())
    ]


def cloudflare_request(method, path, token, body=None, content_type="application/json"):
    headers = {"Authorization": f"Bearer {token}"}
    data = body
    if body is not None:
        headers["Content-Type"] = content_type
    request = urllib.request.Request(API_ROOT + path, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            result = json.loads(response.read())
    except urllib.error.HTTPError as exc:
        code = exc.code
        try:
            payload = json.loads(exc.read())
            codes = [str(item.get("code")) for item in payload.get("errors", []) if item.get("code")]
        except Exception:
            codes = []
        suffix = f" (Cloudflare error {', '.join(codes)})" if codes else ""
        raise DeployError(f"Cloudflare API request failed with HTTP {code}{suffix}.") from exc
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as exc:
        raise DeployError(f"Could not complete Cloudflare API request ({type(exc).__name__}).") from exc
    if result.get("success") is not True:
        codes = [str(item.get("code")) for item in result.get("errors", []) if item.get("code")]
        suffix = f" (Cloudflare error {', '.join(codes)})" if codes else ""
        raise DeployError("Cloudflare API rejected the request" + suffix + ".")
    return result.get("result") or {}


def multipart(metadata, module):
    boundary = "----realme-camera-bridge-" + secrets.token_hex(18)
    chunks = []
    chunks.append(
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="metadata"\r\n'
        "Content-Type: application/json\r\n\r\n"
        + json.dumps(metadata, separators=(",", ":"))
        + "\r\n"
    )
    chunks.append(
        f"--{boundary}\r\n"
        'Content-Disposition: form-data; name="index.js"; filename="index.js"\r\n'
        "Content-Type: application/javascript+module\r\n\r\n"
    )
    data = ("".join(chunks)).encode() + module + f"\r\n--{boundary}--\r\n".encode()
    return data, f"multipart/form-data; boundary={boundary}"


def latest_migration_tag(account, worker_name, api_token):
    base = account + "/workers/scripts/" + worker_name + "/versions"
    page = cloudflare_request("GET", base + "?per_page=1", api_token)
    items = page.get("items", []) if isinstance(page, dict) else []
    if not items:
        return None
    version_id = items[0].get("id")
    if not isinstance(version_id, str) or not version_id:
        raise DeployError("Could not read the current Worker version for migration planning.")
    version = cloudflare_request("GET", base + "/" + version_id, api_token)
    runtime = (version.get("resources") or {}).get("script_runtime") or {}
    return runtime.get("migration_tag")


def migration_metadata(config, account, worker_name, api_token):
    migrations = config.get("migrations", [])
    if not migrations:
        return None
    if not isinstance(migrations, list) or any(
        not isinstance(item, dict) or not isinstance(item.get("tag"), str) or not item.get("tag")
        for item in migrations
    ):
        raise DeployError("Worker migrations must be an ordered list with a tag on each step.")
    tags = [item["tag"] for item in migrations]
    if len(tags) != len(set(tags)):
        raise DeployError("Worker migration tags must be unique.")

    current_tag = latest_migration_tag(account, worker_name, api_token)
    if current_tag == tags[-1]:
        return None
    start = 0
    if current_tag:
        if current_tag not in tags:
            raise DeployError("The deployed Durable Object migration tag is missing from this config.")
        start = tags.index(current_tag) + 1
    pending = migrations[start:]
    if not pending:
        return None

    steps = [{key: value for key, value in item.items() if key != "tag"} for item in pending]
    if len(steps) == 1:
        return {**steps[0], "new_tag": pending[-1]["tag"], **({"old_tag": current_tag} if current_tag else {})}
    result = {"new_tag": pending[-1]["tag"], "steps": steps}
    if current_tag:
        result["old_tag"] = current_tag
    return result


def main():
    if not ACCESS_FILE.exists():
        raise DeployError(
            f"Create {ACCESS_FILE} with account_id and api_token, then set its permissions to 600."
        )
    require_private(ACCESS_FILE)
    access = read_json(ACCESS_FILE)
    account_id = access.get("account_id", "")
    api_token = access.get("api_token", "")
    if (not isinstance(account_id, str) or not re.fullmatch(r"[a-fA-F0-9]{32}", account_id)
            or not isinstance(api_token, str) or len(api_token) < 20):
        raise DeployError("Cloudflare access config needs a valid account_id and API token.")

    config_value = os.environ.get("REALME_CAMERA_WRANGLER_CONFIG", "wrangler.jsonc")
    config_path = Path(config_value)
    if not config_path.is_absolute():
        config_path = PROJECT / config_path
    config = read_json(config_path)
    worker_name = config.get("name", "")
    runtime = runtime_secrets(worker_name)
    compatibility_date = config.get("compatibility_date", "")
    main_path = config.get("main", "")
    if (not isinstance(worker_name, str) or not re.fullmatch(r"[a-zA-Z0-9-]{1,63}", worker_name)
            or config.get("workers_dev") is not True
            or not isinstance(compatibility_date, str)
            or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", compatibility_date)
            or not isinstance(main_path, str)):
        raise DeployError("Cloudflare Worker configuration is incomplete or invalid.")

    account = "/accounts/" + account_id
    subdomain_result = cloudflare_request("GET", account + "/workers/subdomain", api_token)
    subdomain = subdomain_result.get("subdomain")
    if not isinstance(subdomain, str) or not re.fullmatch(r"[a-z0-9-]+", subdomain):
        raise DeployError("Set up the account's workers.dev subdomain in Cloudflare, then run this again.")

    durable_bindings = [
        {
            "type": "durable_object_namespace",
            "name": item["name"],
            "class_name": item["class_name"],
        }
        for item in config.get("durable_objects", {}).get("bindings", [])
    ]
    metadata = {
        "main_module": "index.js",
        "compatibility_date": compatibility_date,
        **({"observability": config["observability"]} if isinstance(config.get("observability"), dict) else {}),
        **({"migrations": migration} if (migration := migration_metadata(config, account, worker_name, api_token)) else {}),
        "bindings": runtime + [
            {"type": "plain_text", "name": key, "text": str(value)}
            for key, value in config.get("vars", {}).items()
        ] + [
            {
                "type": "kv_namespace",
                "name": item["binding"],
                "namespace_id": item["id"],
            }
            for item in config.get("kv_namespaces", [])
        ] + [
            {"type": "ratelimit", **item}
            for item in config.get("ratelimits", [])
        ] + durable_bindings,
    }
    module_path = PROJECT / main_path.removeprefix("./")
    body, content_type = multipart(metadata, module_path.read_bytes())
    cloudflare_request(
        "PUT",
        account + "/workers/scripts/" + worker_name,
        api_token,
        body,
        content_type,
    )
    cloudflare_request(
        "POST",
        account + "/workers/scripts/" + worker_name + "/subdomain",
        api_token,
        json.dumps({"enabled": True, "previews_enabled": False}).encode(),
    )

    url = f"https://{worker_name}.{subdomain}.workers.dev"
    health_path = "/tv/api/health" if worker_name == "realme-camera-tv" else "/health"
    health = None
    last_error = None
    for attempt in range(10):
        try:
            health_request = urllib.request.Request(
                url + health_path,
                headers={
                    "Accept": "application/json",
                    "User-Agent": "realme-camera-bridge-deployer/1.0",
                },
            )
            with urllib.request.urlopen(health_request, timeout=20) as response:
                health = json.loads(response.read())
            if health.get("status") == "ok":
                break
            last_error = "unexpected response"
        except Exception as exc:
            last_error = type(exc).__name__
        if attempt < 9:
            time.sleep(2)
    if not health or health.get("status") != "ok":
        raise DeployError(f"Worker deployed, but its health endpoint did not become ready ({last_error}).")
    print("Cloudflare Worker deployed and health endpoint responded.")
    print("Worker URL:", url)


if __name__ == "__main__":
    try:
        main()
    except DeployError as exc:
        print(str(exc), file=sys.stderr)
        sys.exit(1)

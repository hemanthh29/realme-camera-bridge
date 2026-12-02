#!/usr/bin/env python3
"""Start the temporary peer using its private config and the route to the TV."""

import argparse
import ipaddress
import json
import os
import runpy
import stat
import subprocess
from pathlib import Path


CONFIG = Path.home() / ".config" / "realme-camera-bridge" / "tv-controlled-peer.json"
SERVER = Path(__file__).with_name("server.py")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tv-ip", required=True, help="The TV's current LAN IPv4 address")
    parser.add_argument("--port", type=int, default=18765, help="Local HTTP port for the temporary peer")
    args = parser.parse_args()
    if not 1024 <= args.port <= 65535:
        raise SystemExit("--port must be between 1024 and 65535.")
    try:
        tv_ip = ipaddress.ip_address(args.tv_ip)
    except ValueError as exc:
        raise SystemExit("--tv-ip must be an IPv4 address.") from exc
    if tv_ip.version != 4 or not tv_ip.is_private:
        raise SystemExit("--tv-ip must be a private LAN IPv4 address.")

    try:
        if stat.S_IMODE(CONFIG.stat().st_mode) & 0o077:
            raise SystemExit(f"Set permissions on {CONFIG} to 600 before starting the peer.")
        config = json.loads(CONFIG.read_text())
        token = config["TV_TEST_PEER_TOKEN"]
        expected_keys = {
            "TV_TEST_PEER_URL",
            "TV_TEST_PEER_TOKEN",
            "TV_TEST_PEER_DEVICE_ID",
        }
        if (not expected_keys.issubset(config) or
                set(config) - expected_keys - {"TV_TEST_PEER_ALLOW_NON_TV"} or
                ("TV_TEST_PEER_ALLOW_NON_TV" in config and
                 not isinstance(config["TV_TEST_PEER_ALLOW_NON_TV"], bool))):
            raise ValueError("unexpected temporary peer config fields")
    except (OSError, json.JSONDecodeError, KeyError, TypeError, ValueError) as exc:
        raise SystemExit(f"Temporary peer config is missing or invalid: {CONFIG}") from exc
    if not isinstance(token, str) or len(token) < 32:
        raise SystemExit("Temporary peer token is missing or too short.")

    try:
        route = subprocess.run(
            ["ip", "-4", "route", "get", str(tv_ip)],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.split()
        source_index = route.index("src") + 1
        local_ip = ipaddress.ip_address(route[source_index])
    except (OSError, subprocess.CalledProcessError, ValueError, IndexError) as exc:
        raise SystemExit("Could not find the laptop's route and source address to the TV.") from exc
    if local_ip.version != 4 or not local_ip.is_private:
        raise SystemExit("The route to the TV did not use a private IPv4 address.")

    os.environ["TV_TEST_PEER_TOKEN"] = token
    os.environ["TV_TEST_ADVERTISE_IP"] = str(local_ip)
    os.environ["TV_TEST_PEER_PORT"] = str(args.port)
    print(f"Advertising only the laptop host candidate reachable via {local_ip}.", flush=True)
    runpy.run_path(str(SERVER), run_name="__main__")


if __name__ == "__main__":
    main()

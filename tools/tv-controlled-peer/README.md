# One-shot SmartThings TV controlled-peer test

This temporary diagnostic replaces Tuya signaling for one configured camera when SmartThings sends a TV-shaped WebRTC offer. A local `aiortc` peer answers that exact offer, sends a synthetic green test video, and advertises only the laptop IPv4 host candidate selected by the route to the TV. It does not open or relay a camera feed. For an optional phone smoke test, the private deploy config can explicitly allow non-TV-shaped offers for that same camera; the phone session then also shows synthetic video.

The deploy helper writes one `TV_CONTROLLED_PEER_CONFIG` secret. Without the private `tv-controlled-peer.json` file, it explicitly deploys `{"enabled":false}`. With the file present, it deploys the configured URL, token, and device ID. The Worker uses the peer only for that device and the TV offer shape currently observed (`hasBundle: false` and `iceServers.provided: false`). Phone-shaped offers and other devices continue through Tuya.

## Temporary setup

1. Create a random token locally and put the following JSON in `~/.config/realme-camera-bridge/tv-controlled-peer.json`, then set the file to mode `600`:

   ```json
   {
     "TV_TEST_PEER_URL": "https://<temporary-cloudflare-tunnel-host>/peer",
     "TV_TEST_PEER_TOKEN": "<random-token-at-least-32-characters>",
     "TV_TEST_PEER_DEVICE_ID": "<the-configured-camera-key-used-as-externalDeviceId>",
     "TV_TEST_PEER_ALLOW_NON_TV": true
   }
   ```

   The URL is the tunnel's HTTPS URL. The device ID is read as a secret by the deploy helper and is never emitted in logs.

2. Create and install the isolated peer dependencies:

   ```sh
   python3 -m venv /tmp/realme-tv-peer-venv
   /tmp/realme-tv-peer-venv/bin/python -m pip install -r tools/tv-controlled-peer/requirements.txt
   ```

3. Start the local peer with the TV's current private IPv4 address. The launcher reads the token from the private config and selects the laptop address that the OS would use to route to the TV:

   ```sh
   /tmp/realme-tv-peer-venv/bin/python tools/tv-controlled-peer/start.py --tv-ip <TV_PRIVATE_IPV4>
   ```

4. In a second terminal, start a temporary Cloudflare tunnel to the peer's HTTP signaling endpoint:

   ```sh
   cloudflared tunnel --url http://127.0.0.1:18765
   ```

   Use the HTTPS hostname printed by the tunnel in `TV_TEST_PEER_URL`. The shared token protects `/peer`; `/health` returns only a generic health value. The local host-candidate UDP media path does not pass through the tunnel.

5. Deploy with the temporary config present. The deployment helper validates the config and provisions its fields as secret bindings. Start a Worker tail and packet capture, then open the target camera on the phone or TV once. The Worker event `controlled_peer_answer_ready` means an answer was produced and returned; local peer events `ice_state` and `connection_state` show whether the client reached the peer.

6. Immediately after the single attempt, remove `~/.config/realme-camera-bridge/tv-controlled-peer.json` and deploy again. The deploy helper replaces the config secret with `{"enabled":false}`, so the prior URL and token are no longer part of that binding. Stop `cloudflared` and the local peer. The TV answerer expires sessions after two minutes if it does not receive an `end` command.

## Interpreting the trial

- A test-peer `ice_state` of `checking`, then `connected` or `completed`, is strong evidence that the client applied enough of this test answer to begin and complete ICE. It does not prove the production Tuya session will work.
- A green test image means that SmartThings viewer rendered the synthetic test stream. It does not establish Tuya camera compatibility.
- No peer packet or state transition is inconclusive by itself. Correlate it with a TV-side capture and the Worker events; peer routing, firewall, or answer-generation problems can also prevent a check from arriving.
- Do not publish raw offers, answers, tunnel tokens, or packet captures. SDP contains ephemeral ICE credentials and network addresses.

This mode is a short diagnostic only. It is not a camera relay or a supported production streaming path.

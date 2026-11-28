import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Test private helpers from the single-file Worker without changing its runtime exports.
const worker = await readFile(new URL("./worker/index.js", import.meta.url), "utf8");
const source = worker + "\nexport { embedTuyaCandidatesInVideoSdp, summarizeSdp, getControlledPeerConfig, extractSdpCandidates, addPcmuForTuya, addBundleForTuya, rejectAddedAudioInAnswer, alignH264ProfileToOffer };";
const { embedTuyaCandidatesInVideoSdp, summarizeSdp, getControlledPeerConfig, extractSdpCandidates, addPcmuForTuya, addBundleForTuya, rejectAddedAudioInAnswer, alignH264ProfileToOffer } = await import(
  "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);

const crlf = "\r\n";
const media = [
  "v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0",
  "m=audio 0 UDP/TLS/RTP/SAVPF 111", "c=IN IP4 0.0.0.0", "a=mid:0", "a=inactive",
  "m=video 9 UDP/TLS/RTP/SAVPF 96", "c=IN IP4 0.0.0.0", "a=mid:1", "a=sendonly",
  "a=rtpmap:96 H264/90000",
];
const host = "candidate:1 1 UDP 2113937151 192.168.23.4 49152 typ host";
const relay = "candidate:2 1 udp 1677734911 203.0.113.5 51234 typ relay raddr 192.168.23.4 rport 49152";
const end = "a=end-of-candidates";

for (const [name, separator, suffix] of [
  ["CRLF", crlf, crlf],
  ["LF", "\n", "\n"],
  ["missing final newline", crlf, ""],
]) {
  test(`embedding candidates in the last video section of a ${name} answer`, () => {
    const answer = media.join(separator) + suffix;
    const result = embedTuyaCandidatesInVideoSdp(answer, ["a=" + host + crlf, relay, host]);
    assert.equal(result.targetMid, "1");
    assert.equal(result.targetMLineIndex, 1);
    assert.equal(result.addedCount, 2);
    assert.equal(result.sdp, [...media, "a=" + host, "a=" + relay, end, ""].join(crlf));
  });
}

test("inserting before the video end marker preserves the next media section", () => {
  const data = ["m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "a=mid:2", "a=sctp-port:5000"];
  const answer = [...media, "a=" + host, end, ...data, ""].join(crlf);
  const result = embedTuyaCandidatesInVideoSdp(answer, [host, relay]);
  assert.equal(result.addedCount, 1);
  assert.equal(result.sdp, [...media, "a=" + host, "a=" + relay, end, ...data, ""].join(crlf));
});

test("a candidate can only add a single SDP field", () => {
  const answer = media.join(crlf) + crlf;
  const result = embedTuyaCandidatesInVideoSdp(answer, [host + crlf + "a=inactive", relay]);
  assert.equal(result.sdp, [...media, "a=" + relay, end, ""].join(crlf));
});

test("candidate diagnostics report the endpoint and redact local addresses", () => {
  const mdns = "candidate:3 1 UDP 2113937151 camera.local 49154 typ host";
  const answer = [...media, "a=" + host, "a=" + mdns, "a=" + relay, end, ""].join(crlf);
  const summary = summarizeSdp(answer);
  assert.deepEqual(summary.candidateEndpoints, [
    { type: "host", protocol: "udp", address: "private", port: 49152 },
    { type: "host", protocol: "udp", address: "mdns", port: 49154 },
    { type: "relay", protocol: "udp", address: "203.0.113.5", port: 51234 },
  ]);
  assert.doesNotMatch(JSON.stringify(summary), /192\.168\.23\.4|camera\.local/);
  assert.equal(summary.hasBlankLines, false);
  assert.equal(summary.endsWithCrlf, true);
  const malformed = summarizeSdp([...media, "", "a=" + host, end].join(crlf));
  assert.equal(malformed.hasBlankLines, true);
  assert.equal(malformed.endsWithCrlf, false);
});

test("SDP summary preserves codec payload mappings and BUNDLE metadata without ICE secrets", () => {
  const answer = [
    "v=0",
    "o=- 1 1 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0 1",
    "m=audio 0 UDP/TLS/RTP/SAVPF 111",
    "a=mid:0",
    "a=inactive",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "a=mid:1",
    "a=sendonly",
    "a=rtpmap:96 H264/90000",
    "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f;sprop-parameter-sets=private-data",
    "a=ice-options:trickle",
    "a=ice-ufrag:do-not-log-this",
    "a=ice-pwd:also-do-not-log-this",
    "a=bundle-only",
    "a=candidate:1 1 UDP 2130706431 203.0.113.5 49152 typ relay",
    "a=end-of-candidates",
    "",
  ].join(crlf);
  const summary = summarizeSdp(answer);
  assert.deepEqual(summary.bundleGroups, [["0", "1"]]);
  assert.deepEqual(summary.sections[0].payloadTypes, ["111"]);
  assert.equal(summary.sections[0].rejected, true);
  assert.deepEqual(summary.sections[1].payloadTypes, ["96"]);
  assert.deepEqual(summary.sections[1].codecMappings, [{
    payloadType: "96",
    codec: "h264",
    fmtp: {
      "level-asymmetry-allowed": "1",
      "packetization-mode": "1",
      "profile-level-id": "42e01f",
    },
  }]);
  assert.equal(summary.sections[1].iceUfragPresent, true);
  assert.equal(summary.sections[1].icePwdPresent, true);
  assert.equal(summary.sections[1].bundleOnly, true);
  assert.deepEqual(summary.sections[1].iceOptions, ["trickle"]);
  assert.equal(summary.sections[1].endOfCandidates, true);
  assert.equal(summary.sections[1].candidateEndpoints[0].type, "relay");
  assert.doesNotMatch(JSON.stringify(summary), /do-not-log-this|also-do-not-log-this|private-data/);
});

test("Tuya TV compatibility transforms can be compared against the original offer", () => {
  const originalOffer = [
    "v=0",
    "o=- 10 10 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111",
    "c=IN IP4 0.0.0.0",
    "a=mid:0",
    "a=recvonly",
    "a=rtpmap:111 opus/48000/2",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "c=IN IP4 0.0.0.0",
    "a=mid:1",
    "a=recvonly",
    "a=rtcp-mux",
    "a=rtpmap:96 H264/90000",
    "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
    "a=setup:actpass",
  ].join(crlf);

  const pcmuOffer = addPcmuForTuya(originalOffer);
  assert.equal(pcmuOffer.pcmuAdded, true);
  assert.match(pcmuOffer.sdp, /m=audio 9 UDP\/TLS\/RTP\/SAVPF 111 0/);
  assert.match(pcmuOffer.sdp, /a=rtpmap:0 PCMU\/8000/);

  const tuyaOffer = addBundleForTuya(pcmuOffer.sdp);
  assert.equal(tuyaOffer.bundleAdded, true);
  assert.deepEqual(summarizeSdp(tuyaOffer.sdp).bundleGroups, [["0", "1"]]);

  const tuyaAnswer = [
    "v=0",
    "o=- 20 20 IN IP4 127.0.0.1",
    "s=-",
    "t=0 0",
    "a=group:BUNDLE 0 1",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111 0",
    "c=IN IP4 0.0.0.0",
    "a=mid:0",
    "a=sendonly",
    "a=rtpmap:111 opus/48000/2",
    "a=rtpmap:0 PCMU/8000",
    "a=setup:active",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "c=IN IP4 0.0.0.0",
    "a=mid:1",
    "a=sendonly",
    "a=rtcp-mux",
    "a=rtpmap:96 H264/90000",
    "a=fmtp:96 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42c01f",
    "a=setup:active",
    "a=ice-ufrag:tuya-user-fragment",
    "a=ice-pwd:tuya-password",
    "a=fingerprint:sha-256 00:00",
  ].join(crlf);

  const audioRejected = rejectAddedAudioInAnswer(tuyaAnswer, originalOffer);
  assert.equal(audioRejected.includes("a=group:BUNDLE"), false);
  assert.match(audioRejected, /m=audio 0 UDP\/TLS\/RTP\/SAVPF 111\r\nc=IN IP4 0\.0\.0\.0\r\na=mid:0\r\na=inactive/);
  assert.match(audioRejected, /m=video 9 UDP\/TLS\/RTP\/SAVPF 96/);

  const aligned = alignH264ProfileToOffer(audioRejected, originalOffer);
  assert.equal(aligned.changed, true);
  assert.equal(aligned.from, "42c01f");
  assert.equal(aligned.to, "42e01f");
  const embedded = embedTuyaCandidatesInVideoSdp(aligned.sdp, [relay]);
  assert.equal(embedded.targetMid, "1");
  assert.equal(embedded.targetMLineIndex, 1);

  const finalSummary = summarizeSdp(embedded.sdp);
  assert.equal(finalSummary.hasBundle, false);
  assert.deepEqual(finalSummary.sections.map((section) => section.payloadTypes), [["111"], ["96"]]);
  assert.deepEqual(finalSummary.sections[1].codecMappings[0].fmtp, {
    "level-asymmetry-allowed": "1",
    "packetization-mode": "1",
    "profile-level-id": "42e01f",
  });
  assert.deepEqual(finalSummary.sections[1].candidateEndpoints.map((candidate) => candidate.type), ["relay"]);
  assert.doesNotMatch(JSON.stringify(finalSummary), /tuya-user-fragment|tuya-password/);
});

test("controlled peer is enabled only for the exact configured TV-shaped device", () => {
  const env = {
    TV_CONTROLLED_PEER_CONFIG: JSON.stringify({
      enabled: true,
      device_id: "camera-one",
      url: "https://temporary-tunnel.example/peer",
      token: "x".repeat(48),
    }),
  };
  assert.equal(getControlledPeerConfig(env, "camera-one", true).endpoint, "https://temporary-tunnel.example/peer");
  assert.equal(getControlledPeerConfig(env, "camera-two", true), null);
  assert.equal(getControlledPeerConfig(env, "camera-one", false), null);
  assert.equal(getControlledPeerConfig({
    TV_CONTROLLED_PEER_CONFIG: JSON.stringify({
      enabled: true,
      device_id: "camera-one",
      url: "https://temporary-tunnel.example/peer",
      token: "x".repeat(48),
      allow_non_tv_offers: true,
    }),
  }, "camera-one", false).endpoint, "https://temporary-tunnel.example/peer");
  assert.equal(getControlledPeerConfig({
    TV_CONTROLLED_PEER_CONFIG: JSON.stringify({ enabled: false }),
  }, "camera-one", true), null);
  assert.equal(getControlledPeerConfig({
    TV_CONTROLLED_PEER_CONFIG: JSON.stringify({
      enabled: true,
      device_id: "camera-one",
      url: "http://peer.example/peer",
      token: "x".repeat(48),
    }),
  }, "camera-one", true), null);
  assert.equal(getControlledPeerConfig({
    TV_CONTROLLED_PEER_CONFIG: JSON.stringify({
      enabled: true,
      device_id: "camera-one",
      url: "https://peer.example/peer",
      token: "short",
    }),
  }, "camera-one", true), null);
});

test("controlled peer ICE extraction returns only video media candidates", () => {
  const sdp = [
    "v=0",
    "m=audio 9 UDP/TLS/RTP/SAVPF 0",
    "a=mid:0",
    "a=candidate:1 1 UDP 2130706431 192.168.1.5 41000 typ host",
    "m=video 9 UDP/TLS/RTP/SAVPF 96",
    "a=mid:1",
    "a=candidate:2 1 UDP 2130706431 192.168.1.5 41001 typ host",
  ].join("\r\n");
  assert.deepEqual(extractSdpCandidates(sdp), [
    "candidate:2 1 UDP 2130706431 192.168.1.5 41001 typ host",
  ]);
});

"use strict";

const DEFAULT_BRIDGE_URL = "https://realme-camera-tv.hemanthgamasu000.workers.dev";
const TOKEN_KEY = "realmeCameraTvToken";
const URL_KEY = "realmeCameraBridgeUrl";
const MAX_LOG_ENTRIES = 120;
const ICE_GATHER_WAIT_MS = 8000;
const VIDEO_ONLY_MODE = true;

const storedBridgeUrl = localStorage.getItem(URL_KEY) || "";
if (storedBridgeUrl && storedBridgeUrl.replace(/\/+$/, "") !== DEFAULT_BRIDGE_URL) {
  localStorage.setItem(URL_KEY, DEFAULT_BRIDGE_URL);
}

const state = {
  baseUrl: localStorage.getItem(URL_KEY) || DEFAULT_BRIDGE_URL,
  token: localStorage.getItem(TOKEN_KEY) || "",
  cameras: [],
  sessions: new Map(),
  logs: [],
  activeView: "dashboard",
  expandedCameraId: "",
  toastTimer: 0,
};

const el = (id) => document.getElementById(id);
const pairScreen = el("pair-screen");
const dashboard = el("dashboard");
const playerScreen = el("player-screen");

class BridgeError extends Error {
  constructor(code, status) {
    super(code || "request_failed");
    this.code = code || "request_failed";
    this.status = status;
  }
}

function normalizeBridgeUrl(value) {
  const url = new URL(String(value || "").trim());
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Use the secure HTTPS address of the Cloudflare Worker.");
  }
  return url.toString().replace(/\/$/, "");
}

function compatibilityCheck() {
  const supported = typeof window.RTCPeerConnection === "function" &&
    typeof window.RTCIceCandidate === "function";
  const version = /Tizen[\s/](\d+(?:\.\d+)?)/i.exec(navigator.userAgent || "")?.[1];
  el("pair-compat").textContent = supported
    ? `TV WebRTC ready${version ? ` · Tizen ${version}` : ""}`
    : `WebRTC unavailable${version ? ` · Tizen ${version}` : ""}`;
  el("pair-compat").classList.toggle("compat-error", !supported);
  return supported;
}

function showPairScreen(message = "") {
  pairScreen.classList.remove("hidden");
  dashboard.classList.add("hidden");
  playerScreen.classList.add("hidden");
  state.activeView = "pair";
  el("bridge-url").value = state.baseUrl;
  el("pairing-code").value = "";
  el("pair-error").textContent = message;
  compatibilityCheck();
  // Avoid opening the Samsung keyboard automatically at app launch.
  setTimeout(() => el("pair-refresh").focus(), 100);
}

function showDashboard() {
  pairScreen.classList.add("hidden");
  playerScreen.classList.add("hidden");
  dashboard.classList.remove("hidden");
  state.activeView = "dashboard";
  refreshCameras();
  setTimeout(() => el("refresh-button").focus(), 80);
}

async function api(path, { method = "GET", body, auth = true, keepalive = false } = {}) {
  const headers = { Accept: "application/json" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (auth && state.token) headers.Authorization = `Bearer ${state.token}`;
  let response;
  try {
    response = await fetch(`${state.baseUrl}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      keepalive,
    });
  } catch (error) {
    const wrapped = new BridgeError("network_error");
    wrapped.cause = error;
    throw wrapped;
  }
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new BridgeError(payload.error || "request_failed", response.status);
  return payload;
}

function describeError(error) {
  const messages = {
    invalid_pairing_code: "That pairing code did not match. Check the code and try again.",
    too_many_attempts: "Too many pairing attempts. Wait a minute before trying again.",
    pairing_unavailable: "Pairing is temporarily unavailable. Try again shortly.",
    unauthorized: "This TV pairing has expired. Pair it again to continue.",
    camera_list_unavailable: "The bridge could not load the camera list.",
    camera_signaling_unavailable: "Tuya did not provide live-stream details for this camera.",
    camera_offer_failed: "The camera did not complete WebRTC signaling.",
    candidate_exchange_failed: "The camera did not complete ICE candidate exchange.",
    stream_end_failed: "The stream stopped locally; Tuya may take a moment to close the session.",
    camera_not_found: "This camera is not included in the bridge configuration.",
    network_error: "Could not reach the bridge. Check the TV network and Worker URL.",
  };
  return messages[error?.code] || "The request failed. Check the bridge connection and try again.";
}

function showToast(message, isError = false) {
  const toast = el("toast");
  toast.textContent = message;
  toast.classList.toggle("error", isError);
  toast.classList.add("visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove("visible"), 3200);
}

function addLog(message, level = "info", cameraName = "") {
  const entry = { time: new Date(), message: String(message), level, cameraName };
  state.logs.push(entry);
  if (state.logs.length > MAX_LOG_ENTRIES) state.logs.shift();
  const list = el("error-log");
  const item = document.createElement("li");
  const time = document.createElement("time");
  const text = document.createElement("span");
  time.textContent = entry.time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  text.textContent = `${cameraName ? `${cameraName}: ` : ""}${entry.message}`;
  item.className = level;
  item.append(time, text);
  list.append(item);
  while (list.children.length > MAX_LOG_ENTRIES) list.firstElementChild.remove();
  list.scrollTop = list.scrollHeight;
  updateErrorCount();
}

function updateErrorCount() {
  const count = state.logs.filter((item) => item.level === "error").length;
  for (const id of ["error-count", "player-error-count"]) {
    const node = el(id);
    node.textContent = String(count);
    node.classList.toggle("hidden", count === 0);
  }
}

function setBridgeState(text, kind = "") {
  const node = el("bridge-state");
  node.lastElementChild.textContent = text;
  node.classList.remove("error", "loading");
  if (kind) node.classList.add(kind);
}

function cameraSubtitle(camera) {
  if (camera.online === true) return "Online · Ready to view";
  if (camera.online === false) return "Offline in Tuya";
  return "Status unavailable";
}

function renderCameras() {
  const grid = el("camera-grid");
  grid.textContent = "";
  const count = state.cameras.length;
  el("camera-count").textContent = `${count} camera${count === 1 ? "" : "s"}`;
  el("group-count").textContent = String(count);
  el("group-subtitle").textContent = count ? `${count} camera${count === 1 ? "" : "s"} · Live multi-view` : "No cameras found";
  el("home-cctv-tile").disabled = count === 0;
  el("empty-cameras").classList.toggle("hidden", count > 0);
  for (const camera of state.cameras) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "camera-card";
    button.setAttribute("aria-label", `${camera.name}, ${cameraSubtitle(camera)}. Open live view.`);
    const icon = document.createElement("span");
    icon.className = "camera-icon";
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = "◉";
    const copy = document.createElement("span");
    copy.className = "camera-copy";
    const name = document.createElement("span");
    name.className = "camera-name";
    name.textContent = camera.name;
    const subtitle = document.createElement("span");
    subtitle.className = "camera-subtitle";
    subtitle.textContent = cameraSubtitle(camera);
    copy.append(name, subtitle);
    const status = document.createElement("span");
    status.className = `camera-status${camera.online === true ? " online" : camera.online === false ? " offline" : ""}`;
    status.setAttribute("aria-hidden", "true");
    button.append(icon, copy, status);
    button.addEventListener("click", () => openPlayer([camera], false));
    grid.append(button);
  }
}

async function refreshCameras() {
  setBridgeState("Refreshing", "loading");
  el("refresh-button").disabled = true;
  try {
    const result = await api("/tv/api/cameras");
    state.cameras = Array.isArray(result.cameras) ? result.cameras : [];
    renderCameras();
    setBridgeState("Connected");
    addLog(`Camera list refreshed: ${state.cameras.length} camera${state.cameras.length === 1 ? "" : "s"}.`);
    if (!state.cameras.length) showToast("No cameras are configured in this bridge.", true);
  } catch (error) {
    setBridgeState("Bridge unavailable", "error");
    const reason = error instanceof BridgeError ? error.code : error?.name || "request_error";
    addLog(`Camera list failed at ${new URL(state.baseUrl).host}: ${reason}.`, "error");
    showToast(describeError(error), true);
    if (error.status === 401) {
      state.token = "";
      localStorage.removeItem(TOKEN_KEY);
      showPairScreen(describeError(error));
    }
  } finally {
    el("refresh-button").disabled = false;
  }
}

function createStreamId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function candidateKey(candidate) {
  return String(candidate || "").replace(/^a=/i, "").trim();
}

function parseCandidateType(candidate) {
  const match = /\btyp\s+(host|srflx|prflx|relay)\b/i.exec(String(candidate || ""));
  return match ? match[1].toLowerCase() : "unknown";
}

function localCandidateList(sdp) {
  return new Set(String(sdp || "").split(/\r?\n/).filter((line) => /^a=candidate:/i.test(line)).map(candidateKey));
}

function addSamsungVideoSizeHint(sdp) {
  const lines = String(sdp || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^m=video\s/i.test(line));
  if (start < 0) return { sdp, added: false };
  const section = lines.slice(start, lines.findIndex((line, index) => index > start && /^m=/i.test(line)) < 0
    ? lines.length
    : lines.findIndex((line, index) => index > start && /^m=/i.test(line)));
  const payload = section.map((line) => /^a=rtpmap:(\d+)\s+H264/i.exec(line)?.[1]).find(Boolean);
  if (!payload || section.some((line) => line.startsWith(`a=imageattr:${payload} send `))) return { sdp, added: false };
  lines.splice(start + 1, 0, `a=imageattr:${payload} send [x=[640:3840],y=[360:2160],fps=[1:60]]`);
  return { sdp: lines.filter((line) => line !== "").join("\r\n") + "\r\n", added: true };
}

function waitForIceGathering(pc, maxWaitMs) {
  if (pc.iceGatheringState === "complete") return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (complete) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onState);
      resolve(complete);
    };
    const onState = () => { if (pc.iceGatheringState === "complete") finish(true); };
    const timer = setTimeout(() => finish(false), maxWaitMs);
    pc.addEventListener("icegatheringstatechange", onState);
  });
}

function setFeedState(session, label, message = "", kind = "loading") {
  const status = session.card.querySelector(".feed-state");
  const overlay = session.card.querySelector(".feed-message");
  const overlayTitle = overlay.querySelector("strong");
  const overlayText = overlay.querySelector("small");
  const spinner = overlay.querySelector(".spinner");
  status.textContent = label;
  status.classList.toggle("live", kind === "live");
  if (kind === "live") {
    overlay.classList.add("hidden");
    return;
  }
  overlay.classList.remove("hidden");
  overlayTitle.textContent = label;
  overlayText.textContent = message;
  spinner.classList.toggle("hidden", kind === "error");
}

function buildFeed(camera, index, total) {
  const card = document.createElement("article");
  card.className = `feed-card${index === 0 ? " primary-feed" : ""}`;
  card.dataset.cameraId = camera.id;
  const streamVideo = document.createElement("video");
  streamVideo.autoplay = true;
  streamVideo.playsInline = true;
  streamVideo.setAttribute("aria-label", `${camera.name} live video`);
  streamVideo.muted = state.sessions.size > 0;
  const info = document.createElement("div");
  info.className = "feed-info";
  const name = document.createElement("span");
  name.textContent = camera.name;
  const status = document.createElement("span");
  status.className = "feed-state";
  status.textContent = "Starting";
  info.append(name, status);
  const overlay = document.createElement("div");
  overlay.className = "feed-message";
  const spinner = document.createElement("span");
  spinner.className = "spinner";
  spinner.setAttribute("aria-hidden", "true");
  const title = document.createElement("strong");
  title.textContent = "Connecting to camera";
  const detail = document.createElement("small");
  detail.textContent = "Getting a fresh Tuya stream configuration…";
  overlay.append(spinner, title, detail);
  const actions = document.createElement("div");
  actions.className = "feed-actions";
  const play = document.createElement("button");
  play.className = "feed-action feed-play";
  play.type = "button";
  play.textContent = "▶";
  play.setAttribute("aria-label", `Play ${camera.name}`);
  play.addEventListener("click", () => {
    streamVideo.play().then(() => play.classList.remove("visible"))
      .catch((error) => addLog(`Play request failed: ${error.name || "play_error"}.`, "error", camera.name));
  });
  const expand = document.createElement("button");
  expand.className = "feed-action";
  expand.type = "button";
  expand.textContent = "⛶";
  expand.setAttribute("aria-label", `Expand ${camera.name}`);
  expand.addEventListener("click", () => {
    const isExpanded = card.classList.toggle("expanded");
    state.expandedCameraId = isExpanded ? camera.id : "";
    for (const sibling of el("player-grid").children) {
      sibling.classList.toggle("dimmed", Boolean(state.expandedCameraId) && sibling !== card);
    }
    expand.setAttribute("aria-label", isExpanded ? `Restore ${camera.name} multi-view` : `Expand ${camera.name}`);
  });
  actions.append(play, expand);
  card.append(streamVideo, info, overlay, actions);
  if (total === 1) card.classList.add("single-feed");
  return { card, video: streamVideo, camera };
}

async function openPlayer(cameras, groupView) {
  await stopAllSessions(true);
  const list = cameras.slice(0, 4);
  if (!list.length) return;
  state.activeView = "player";
  state.expandedCameraId = "";
  dashboard.classList.add("hidden");
  pairScreen.classList.add("hidden");
  playerScreen.classList.remove("hidden");
  el("player-title").textContent = groupView ? "Home CCTV" : list[0].name;
  const viewMode = VIDEO_ONLY_MODE ? "Video-only WebRTC live view" : "WebRTC live view";
  el("player-subtitle").textContent = groupView
    ? `${list.length} camera${list.length === 1 ? "" : "s"} · ${viewMode}`
    : viewMode;
  const grid = el("player-grid");
  grid.textContent = "";
  grid.classList.toggle("multi-feed", list.length > 1);
  grid.classList.toggle("single-feed", list.length === 1);
  const feeds = list.map((camera, index) => buildFeed(camera, index, list.length));
  for (const feed of feeds) grid.append(feed.card);
  el("back-button").focus();
  addLog(`Opening ${groupView ? "Home CCTV" : list[0].name} with ${list.length} live feed${list.length === 1 ? "" : "s"}.`);
  if (VIDEO_ONLY_MODE) addLog("Video-only WebRTC mode active.");
  await Promise.all(feeds.map((feed) => startCamera(feed)));
}

async function startCamera(feed) {
  const camera = feed.camera;
  const session = {
    camera,
    card: feed.card,
    video: feed.video,
    pc: null,
    streamId: createStreamId(),
    localCandidateQueue: [],
    localCandidateKeys: new Set(),
    localCandidateSentKeys: new Set(),
    remoteCandidateKeys: new Set(),
    candidateQueue: Promise.resolve(),
    offerSubmitted: false,
    statsTimer: 0,
    lastCandidatePair: "",
  };
  state.sessions.set(camera.id, session);
  setFeedState(session, "Connecting", "Creating a secure connection to the camera.");
  addLog("Starting WebRTC session.", "info", camera.name);
  try {
    if (camera.online === false) throw new BridgeError("camera_offline", 409);
    const config = await api("/tv/api/ice-config", { method: "POST", body: { cameraId: camera.id } });
    if (!Array.isArray(config.iceServers)) throw new BridgeError("invalid_ice_config", 502);
    const hasTurn = config.iceServers.some((server) => /^turns?:/i.test(String(server.urls || "")) && server.username && server.credential);
    addLog(`Tuya returned ${config.iceServers.length} ICE server${config.iceServers.length === 1 ? "" : "s"}${hasTurn ? ", including TURN." : ", without TURN."}.`, hasTurn ? "info" : "warn", camera.name);

    const pc = new RTCPeerConnection({ iceServers: config.iceServers, bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" });
    session.pc = pc;
    if (!VIDEO_ONLY_MODE) pc.addTransceiver("audio", { direction: "recvonly" });
    pc.addTransceiver("video", { direction: "recvonly" });
    const remoteStream = new MediaStream();
    session.video.srcObject = remoteStream;
    session.video.muted = state.sessions.size > 1;

    pc.addEventListener("track", (event) => {
      if (!remoteStream.getTracks().some((track) => track.id === event.track.id)) remoteStream.addTrack(event.track);
      addLog(`Remote ${event.track.kind} track received.`, "info", camera.name);
      session.video.play().catch(() => {
        setFeedState(session, "Press Play", "The TV blocked automatic playback. Choose the play button on this panel.", "error");
        session.card.querySelector(".feed-play").classList.add("visible");
        addLog("TV blocked autoplay on this feed.", "warn", camera.name);
      });
    });
    session.video.addEventListener("playing", () => {
      session.card.querySelector(".feed-play").classList.remove("visible");
      setFeedState(session, "LIVE", "", "live");
      addLog("Video is rendering on the TV.", "info", camera.name);
    });
    session.video.addEventListener("waiting", () => {
      if (session.pc) {
        setFeedState(session, "Buffering", "The video element is waiting for frames.");
        addLog("Video element is waiting for media.", "warn", camera.name);
      }
    });
    session.video.addEventListener("error", () => {
      if (session.video.error) addLog(`Video element error ${session.video.error.code}.`, "error", camera.name);
    });
    pc.addEventListener("icecandidate", (event) => {
      if (!event.candidate) {
        addLog("Local ICE gathering completed.", "info", camera.name);
        return;
      }
      const candidate = event.candidate.toJSON ? event.candidate.toJSON() : {
        candidate: event.candidate.candidate,
        sdpMid: event.candidate.sdpMid,
        sdpMLineIndex: event.candidate.sdpMLineIndex,
      };
      const key = candidateKey(candidate.candidate);
      if (!key || session.localCandidateKeys.has(key)) return;
      session.localCandidateKeys.add(key);
      session.localCandidateQueue.push(candidate);
      if (session.offerSubmitted) queueLocalCandidate(session, candidate);
    });
    pc.addEventListener("icecandidateerror", (event) => {
      addLog(`ICE server check failed${Number.isInteger(event.errorCode) ? ` (${event.errorCode})` : ""}.`, "warn", camera.name);
    });
    pc.addEventListener("iceconnectionstatechange", () => {
      const ice = pc.iceConnectionState;
      addLog(`ICE state: ${ice}.`, ice === "failed" ? "error" : "info", camera.name);
      if (["connected", "completed"].includes(ice)) {
        setFeedState(session, "Route connected", "ICE is connected; waiting for video frames.");
      } else if (ice === "failed") {
        setFeedState(session, "Connection failed", "The TV did not find a media route to this camera.", "error");
      } else if (ice === "checking") {
        setFeedState(session, "Finding route", "Checking direct and relay connections.");
      }
    });
    pc.addEventListener("connectionstatechange", () => {
      if (pc.connectionState === "failed") addLog("Peer connection failed.", "error", camera.name);
      if (pc.connectionState === "connected") addLog("Peer connection is connected.", "info", camera.name);
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    const complete = await waitForIceGathering(pc, ICE_GATHER_WAIT_MS);
    const localDescription = pc.localDescription;
    if (!localDescription?.sdp) throw new BridgeError("local_offer_missing", 500);
    const candidateTypes = [...new Set([...localCandidateList(localDescription.sdp)].map(parseCandidateType))];
    addLog(`TV offer ready${complete ? " after ICE gathering" : " while gathering continued"}; candidates: ${candidateTypes.join(", ") || "none"}.`, "info", camera.name);
    setFeedState(session, "Sending offer", "Tuya is forwarding the WebRTC offer to the camera.");
    const response = await api("/tv/api/offer", {
      method: "POST",
      body: { cameraId: camera.id, streamId: session.streamId, sdp: localDescription.sdp },
    });
    if (response.type !== "answer" || typeof response.sdp !== "string") throw new BridgeError("invalid_camera_answer", 502);
    addLog("Camera answer received from Tuya.", "info", camera.name);
    const answer = addSamsungVideoSizeHint(response.sdp);
    await pc.setRemoteDescription({ type: "answer", sdp: answer.sdp });
    for (const candidate of Array.isArray(response.candidates) ? response.candidates : []) await addRemoteCandidate(session, candidate);
    session.offerSubmitted = true;
    const inOffer = localCandidateList(localDescription.sdp);
    for (const candidate of session.localCandidateQueue) {
      if (!inOffer.has(candidateKey(candidate.candidate))) queueLocalCandidate(session, candidate);
    }
    setFeedState(session, "Checking route", "Camera answer applied; waiting for media.");
    addLog("TV accepted the camera answer and is checking ICE paths.", "info", camera.name);
    startStats(session);
  } catch (error) {
    const reason = error instanceof BridgeError ? error.code : `${error?.name || "Error"}: ${error?.message || "stream_setup_failed"}`;
    const detail = error instanceof BridgeError ? describeError(error) : "The WebRTC session could not start. Open Live errors for the failure stage.";
    setFeedState(session, "Could not start", detail, "error");
    addLog(`Stream setup failed: ${reason}.`, "error", camera.name);
  }
}

function queueLocalCandidate(session, candidate) {
  const currentStreamId = session.streamId;
  const currentPeer = session.pc;
  session.candidateQueue = session.candidateQueue.then(async () => {
    if (state.sessions.get(session.camera.id) !== session || session.streamId !== currentStreamId || session.pc !== currentPeer) return;
    const key = candidateKey(candidate.candidate);
    if (!key || session.localCandidateSentKeys.has(key)) return;
    session.localCandidateSentKeys.add(key);
    addLog(`Sending local ${parseCandidateType(candidate.candidate)} ICE candidate to Tuya.`, "info", session.camera.name);
    const result = await api("/tv/api/candidate", {
      method: "POST",
      body: {
        cameraId: session.camera.id,
        streamId: session.streamId,
        candidate: candidate.candidate,
        sdpMid: candidate.sdpMid,
        sdpMLineIndex: candidate.sdpMLineIndex,
      },
    });
    for (const remote of Array.isArray(result.candidates) ? result.candidates : []) await addRemoteCandidate(session, remote);
  }).catch((error) => addLog(`ICE candidate exchange failed: ${error.code || "network_error"}.`, "error", session.camera.name));
}

async function addRemoteCandidate(session, candidate) {
  if (!session.pc || typeof candidate?.candidate !== "string" || !candidate.candidate) return;
  const key = candidateKey(candidate.candidate);
  if (session.remoteCandidateKeys.has(key)) return;
  session.remoteCandidateKeys.add(key);
  try {
    const normalized = { ...candidate, candidate: candidate.candidate.replace(/^a=/i, "") };
    await session.pc.addIceCandidate(normalized);
    addLog(`Added remote ${parseCandidateType(normalized.candidate)} ICE candidate.`, "info", session.camera.name);
  } catch (error) {
    addLog(`Camera ICE candidate was rejected: ${error.name || "candidate_error"}.`, "warn", session.camera.name);
  }
}

function startStats(session) {
  clearInterval(session.statsTimer);
  session.statsTimer = setInterval(async () => {
    if (!session.pc || state.sessions.get(session.camera.id) !== session) return;
    try {
      const stats = await session.pc.getStats();
      let frames = 0;
      for (const item of stats.values()) {
        if (item.type === "inbound-rtp" && (item.kind === "video" || item.mediaType === "video")) {
          frames = Number(item.framesDecoded || item.framesReceived || 0);
        }
      }
      if (frames > 0) setFeedState(session, "LIVE", "", "live");
    } catch (error) {
      addLog(`WebRTC stats unavailable: ${error.name || "stats_error"}.`, "warn", session.camera.name);
    }
  }, 3000);
}

async function stopSession(session, sendEnd = true) {
  if (!session) return;
  clearInterval(session.statsTimer);
  if (session.pc) {
    try { session.pc.close(); } catch { /* best effort */ }
    session.pc = null;
  }
  if (session.video?.srcObject) {
    for (const track of session.video.srcObject.getTracks()) track.stop();
    session.video.srcObject = null;
  }
  state.sessions.delete(session.camera.id);
  if (sendEnd && state.token && session.streamId) {
    try {
      await api("/tv/api/end", { method: "POST", body: { cameraId: session.camera.id, streamId: session.streamId }, keepalive: true });
    } catch (error) {
      addLog(`Session close confirmation unavailable: ${error.code || "network_error"}.`, "warn", session.camera.name);
    }
  }
}

async function stopAllSessions(sendEnd = true) {
  const sessions = [...state.sessions.values()];
  await Promise.all(sessions.map((session) => stopSession(session, sendEnd)));
  if (sessions.length) addLog("All camera streams stopped.");
}

function showLiveErrors() {
  el("errors-panel").classList.remove("hidden");
  el("close-errors").focus();
}

function hideLiveErrors() {
  el("errors-panel").classList.add("hidden");
  const focusTarget = state.activeView === "pair" ? el("pair-errors") : state.activeView === "player" ? el("player-errors-button") : el("errors-button");
  focusTarget.focus();
}

async function saveReport() {
  addLog("Created a redacted connection report; uploading it through the bridge.");
  const report = {
    reportId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`,
    product: "Realme Camera Bridge TV app",
    createdAt: new Date().toISOString(),
    userAgent: navigator.userAgent,
    bridgeHost: new URL(state.baseUrl).host,
    activeCameras: [...state.sessions.values()].map((session) => ({
      name: session.camera.name,
      signalingState: session.pc?.signalingState || null,
      iceConnectionState: session.pc?.iceConnectionState || null,
      connectionState: session.pc?.connectionState || null,
    })),
    logs: state.logs.map(({ time, message, level, cameraName }) => ({
      time: time.toISOString(), message, level, camera: cameraName || null,
    })),
  };
  const blob = new Blob([JSON.stringify(report, null, 2)], { type: "application/json" });
  const anchor = document.createElement("a");
  anchor.href = URL.createObjectURL(blob);
  anchor.download = `realme-tv-report-${new Date().toISOString().replace(/:/g, "-")}.json`;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(anchor.href), 5000);
  try {
    await api("/tv/api/report", { method: "POST", body: { report } });
    addLog("Report sent to the bridge successfully.");
    showToast("Report sent to bridge logs.");
  } catch (error) {
    addLog(`Report upload failed: ${error.code || "network_error"}. The local copy was also requested.`, "error");
    showToast("Report upload failed. Keep the local copy.", true);
  }
}

function visibleFocusable() {
  const root = state.activeView === "pair" ? pairScreen : state.activeView === "player" ? playerScreen : dashboard;
  const controls = [...root.querySelectorAll("button:not(:disabled),input:not(:disabled),[tabindex='0']")];
  if (!el("errors-panel").classList.contains("hidden")) {
    controls.push(...el("errors-panel").querySelectorAll("button:not(:disabled),input:not(:disabled),[tabindex='0']"));
  }
  return controls.filter((node) => {
    if (node.closest(".hidden")) return false;
    const style = window.getComputedStyle(node);
    const rect = node.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
  });
}

function moveTvFocus(key) {
  const controls = visibleFocusable();
  if (!controls.length) return false;
  const current = document.activeElement;
  if (!controls.includes(current)) { controls[0].focus(); return true; }
  const vector = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[key];
  const source = current.getBoundingClientRect();
  const sourceX = source.left + source.width / 2;
  const sourceY = source.top + source.height / 2;
  let best = null;
  let scoreBest = Infinity;
  for (const node of controls) {
    if (node === current) continue;
    const rect = node.getBoundingClientRect();
    const dx = rect.left + rect.width / 2 - sourceX;
    const dy = rect.top + rect.height / 2 - sourceY;
    const primary = dx * vector[0] + dy * vector[1];
    if (primary <= 2) continue;
    const cross = Math.abs(dx * vector[1] - dy * vector[0]);
    const score = primary + cross * 1.25 + cross * cross / Math.max(primary, 1);
    if (score < scoreBest) { best = node; scoreBest = score; }
  }
  if (!best) return false;
  best.focus();
  if (best.scrollIntoView) best.scrollIntoView({ block: "nearest", inline: "nearest" });
  return true;
}

function normalizeRemoteKey(event) {
  const known = { 13: "Enter", 27: "Escape", 37: "ArrowLeft", 38: "ArrowUp", 39: "ArrowRight", 40: "ArrowDown", 10009: "Back", 65385: "ImeCancel", 10252: "MediaPlayPause" };
  if (known[event.keyCode]) return known[event.keyCode];
  const aliases = { Left: "ArrowLeft", Right: "ArrowRight", Up: "ArrowUp", Down: "ArrowDown", OK: "Enter", Select: "Enter", Cancel: "ImeCancel" };
  return aliases[event.key] || event.key || "";
}

function onBack() {
  if (!el("errors-panel").classList.contains("hidden")) { hideLiveErrors(); return; }
  if (!el("url-panel").classList.contains("hidden")) { el("url-panel").classList.add("hidden"); el("url-button").focus(); return; }
  if (state.activeView === "player") {
    stopAllSessions(true);
    playerScreen.classList.add("hidden");
    dashboard.classList.remove("hidden");
    state.activeView = "dashboard";
    el("home-cctv-tile").focus();
  }
}

el("pair-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  let pin = "";
  try {
    state.baseUrl = normalizeBridgeUrl(form.get("bridgeUrl"));
    pin = String(form.get("pin") || "").trim();
    el("pair-error").textContent = "Pairing…";
    const result = await api("/tv/api/pair", { method: "POST", body: { pin }, auth: false });
    if (typeof result.access_token !== "string") throw new BridgeError("pair_response_invalid", 502);
    state.token = result.access_token;
    localStorage.setItem(URL_KEY, state.baseUrl);
    localStorage.setItem(TOKEN_KEY, state.token);
    el("pairing-code").value = "";
    addLog("TV paired with the bridge.");
    showDashboard();
  } catch (error) {
    const message = error instanceof TypeError ? "Enter a valid HTTPS bridge URL." : describeError(error);
    el("pair-error").textContent = message;
    addLog(`Pairing failed: ${error.code || error.name || "request_error"}.`, "error");
  } finally {
    pin = "";
  }
});

el("pair-refresh").addEventListener("click", async () => {
  el("pair-refresh").disabled = true;
  el("pair-error").textContent = "Checking bridge…";
  try {
    state.baseUrl = normalizeBridgeUrl(el("bridge-url").value);
    await api("/tv/api/health", { auth: false });
    el("pair-error").textContent = "Bridge is reachable. Enter the one-time code and submit.";
    addLog("Bridge health check succeeded.");
  } catch (error) {
    el("pair-error").textContent = describeError(error);
    addLog(`Bridge health check failed: ${error.code || error.name || "request_error"}.`, "error");
  } finally {
    el("pair-refresh").disabled = false;
  }
});

el("home-cctv-tile").addEventListener("click", () => openPlayer(state.cameras, true));
el("refresh-button").addEventListener("click", refreshCameras);
el("empty-refresh").addEventListener("click", refreshCameras);
el("url-button").addEventListener("click", () => {
  el("settings-url").value = state.baseUrl;
  el("url-panel").classList.toggle("hidden");
  if (!el("url-panel").classList.contains("hidden")) el("settings-url").focus();
});
el("save-url").addEventListener("click", () => {
  try {
    state.baseUrl = normalizeBridgeUrl(el("settings-url").value);
    localStorage.setItem(URL_KEY, state.baseUrl);
    el("url-panel").classList.add("hidden");
    showToast("Bridge URL saved.");
    refreshCameras();
  } catch {
    showToast("Enter a valid HTTPS bridge URL.", true);
  }
});
el("unpair-button").addEventListener("click", async () => {
  await stopAllSessions(true);
  state.token = "";
  state.cameras = [];
  localStorage.removeItem(TOKEN_KEY);
  el("url-panel").classList.add("hidden");
  showPairScreen();
});
el("errors-button").addEventListener("click", showLiveErrors);
el("player-errors-button").addEventListener("click", showLiveErrors);
el("pair-errors").addEventListener("click", showLiveErrors);
el("close-errors").addEventListener("click", hideLiveErrors);
el("save-log").addEventListener("click", saveReport);
el("clear-log").addEventListener("click", () => { state.logs = []; el("error-log").textContent = ""; updateErrorCount(); });
el("back-button").addEventListener("click", onBack);
el("stop-all-button").addEventListener("click", async () => {
  await stopAllSessions(true);
  showToast("All camera streams stopped.");
});

document.body.addEventListener("keydown", (event) => {
  const key = normalizeRemoteKey(event);
  const active = document.activeElement;
  const editing = active instanceof HTMLElement && active.matches("input,textarea,[contenteditable='true']");
  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) {
    if (editing) return;
    if (moveTvFocus(key)) event.preventDefault();
    return;
  }
  if (key === "Escape" || key === "Back" || key === "Backspace" || key === "ImeCancel") {
    if (editing) { active.blur(); event.preventDefault(); }
    else { onBack(); event.preventDefault(); }
    return;
  }
  if (key === "MediaPlayPause" && state.sessions.size) {
    const main = el("player-grid").querySelector(".primary-feed video") || el("player-grid video");
    if (main) (main.paused ? main.play() : Promise.resolve(main.pause())).catch(() => {});
    event.preventDefault();
  }
});

// Keep mouse/air-mouse use natural while D-pad focus remains the main TV path.
document.body.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse") return;
  const control = event.target.closest("button,input");
  if (control && !control.disabled) control.focus();
});

window.addEventListener("pagehide", () => {
  for (const session of state.sessions.values()) {
    if (state.token && session.streamId) {
      api("/tv/api/end", { method: "POST", body: { cameraId: session.camera.id, streamId: session.streamId }, keepalive: true }).catch(() => {});
    }
    clearInterval(session.statsTimer);
    try { session.pc?.close(); } catch { /* best effort */ }
    if (session.video?.srcObject) for (const track of session.video.srcObject.getTracks()) track.stop();
  }
  state.sessions.clear();
});

document.addEventListener("visibilitychange", () => {
  const visible = document.visibilityState === "visible";
  for (const session of state.sessions.values()) {
    if (!session.video?.srcObject) continue;
    for (const track of session.video.srcObject.getTracks()) track.enabled = visible;
    if (visible) session.video.play().catch(() => {});
  }
});

compatibilityCheck();
if (state.token) showDashboard();
else showPairScreen();

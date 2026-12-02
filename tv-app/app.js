"use strict";

const DEFAULT_BRIDGE_URL = "https://realme-camera-tv.hemanthgamasu000.workers.dev";
const TOKEN_KEY = "realmeCameraTvToken";
const URL_KEY = "realmeCameraBridgeUrl";
const DEVELOPER_MODE_KEY = "realmeCameraTvDeveloperMode";
const DEBUG_MODE_KEY = "realmeCameraTvDebugMode";
const HD_PROBE_KEY = "realmeCameraTvHdProbe";
const NATIVE_HD_TRACK_KEY = "realmeCameraTvNativeHdTrackTest";
const MAX_LOG_ENTRIES = 120;
const ICE_GATHER_WAIT_MS = 8000;
const VIDEO_ONLY_MODE = false;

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
  currentPlayerView: "door",
  expandedCameraId: "",
  returnFocusTarget: null,
  toastTimer: 0,
};

const el = (id) => document.getElementById(id);
const dashboard = el("dashboard");
const playerScreen = el("player-screen");
const playerViewTabs = [...document.querySelectorAll("[data-player-view]")];
const cameraCards = [...document.querySelectorAll(".camera-card")];
const labels = { door: "Man Door Camera", gate: "Gate Camera", multi: "Multi View" };
let developerMode = localStorage.getItem(DEVELOPER_MODE_KEY) === "true";
let debugMode = localStorage.getItem(DEBUG_MODE_KEY) === "true";
let hdProbe = localStorage.getItem(HD_PROBE_KEY) === "true";
let nativeHdTrackTest = localStorage.getItem(NATIVE_HD_TRACK_KEY) === "true";
let focusedTvControl = null;
let selectedCardIndex = 0;

function selectCard(index, focus = false) {
  if (!cameraCards.length) return;
  const nextIndex = (index + cameraCards.length) % cameraCards.length;
  if (nextIndex !== selectedCardIndex) {
    cameraCards[selectedCardIndex]?.classList.remove("is-selected");
    selectedCardIndex = nextIndex;
  }
  cameraCards[selectedCardIndex].classList.add("is-selected");
  if (focus) cameraCards[selectedCardIndex].focus({ preventScroll: true });
}

document.addEventListener("focusin", (event) => {
  const next = event.target instanceof HTMLElement
    ? event.target.closest("button,input,[tabindex='0']")
    : null;
  if (focusedTvControl && focusedTvControl !== next && !focusedTvControl.classList.contains("camera-card")) {
    focusedTvControl.classList.remove("tv-selected");
  }
  focusedTvControl = next;
  if (focusedTvControl && !focusedTvControl.classList.contains("camera-card")) focusedTvControl.classList.add("tv-selected");
  const activeCard = next?.closest(".camera-card");
  if (activeCard) selectCard(cameraCards.indexOf(activeCard));
  else cameraCards.forEach((card) => card.classList.remove("is-selected"));
});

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
  const status = el("pair-compat");
  if (!status) return supported;
  status.textContent = supported
    ? `TV WebRTC ready${version ? ` · Tizen ${version}` : ""}`
    : `WebRTC unavailable${version ? ` · Tizen ${version}` : ""}`;
  el("pair-compat").classList.toggle("compat-error", !supported);
  return supported;
}

function showPairScreen(message = "") {
  applyPreferences();
  dashboard.classList.remove("is-hidden");
  playerScreen.classList.remove("is-open");
  playerScreen.setAttribute("aria-hidden", "true");
  state.activeView = "dashboard";
  el("bridge-url").value = state.baseUrl;
  el("pairing-code").value = "";
  el("pair-error").textContent = message;
  compatibilityCheck();
  refreshCameras();
  if (message && !developerMode) showToast(message, true);
  // Pairing fields stay behind Developer mode; first-run focus never opens the keyboard.
  setTimeout(() => (developerMode ? el("pair-refresh") : el("open-settings"))?.focus(), 80);
}

function showDashboard() {
  playerScreen.classList.remove("is-open");
  playerScreen.setAttribute("aria-hidden", "true");
  dashboard.classList.remove("is-hidden");
  state.activeView = "dashboard";
  refreshCameras();
  const focusTarget = state.token
    ? (state.currentPlayerView === "multi" ? el("home-cctv-tile") : el(`${state.currentPlayerView}-card`))
    : (developerMode ? el("pair-refresh") : el("open-settings"));
  setTimeout(() => focusTarget?.focus(), 80);
}

function applyPreferences() {
  el("developer-mode").setAttribute("aria-checked", String(developerMode));
  el("debug-mode").setAttribute("aria-checked", String(debugMode));
  el("hd-probe-mode").setAttribute("aria-checked", String(hdProbe));
  el("native-hd-track-mode").setAttribute("aria-checked", String(nativeHdTrackTest));
  el("native-hd-track-mode").disabled = !hdProbe;
  el("connection-form").hidden = !developerMode;
  el("developer-note").hidden = !developerMode;
  el("live-errors").hidden = !debugMode;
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
  toast.classList.add("is-visible");
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 3200);
}

function addLog(message, level = "info", cameraName = "") {
  const time = new Date();
  const timeText = time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const entry = { time, timeText, message: String(message), level, cameraName };
  state.logs.push(entry);
  if (state.logs.length > MAX_LOG_ENTRIES) state.logs.shift();
  if (!el("errors-panel").hidden) renderErrorLog();
}

function renderErrorLog() {
  const list = el("error-log");
  list.textContent = state.logs.length
    ? state.logs.map((entry) => `[${entry.timeText}] ${entry.level.toUpperCase()}${entry.cameraName ? ` · ${displayCameraName({ name: entry.cameraName })}` : ""} · ${entry.message}`).join("\n")
    : "No errors recorded in this session.";
  if (!el("errors-panel").hidden) list.scrollTop = list.scrollHeight;
}

function setBridgeState(text, kind = "") {
  const node = el("bridge-state");
  if (!node) return;
  node.lastElementChild.textContent = text;
  node.classList.remove("error", "loading");
  if (kind) node.classList.add(kind);
}

function cameraSubtitle(camera) {
  if (camera.online === true) return "Camera online · Select to view";
  if (camera.online === false) return "Offline in Tuya";
  return "Status unavailable";
}

function displayCameraName(camera) {
  const name = String(camera?.name || "");
  if (/^Realme Camera 1$/i.test(name) || /main\s*door/i.test(name)) return "Man Door Camera";
  if (/^Realme Camera 2$/i.test(name) || /gate/i.test(name)) return "Gate Camera";
  return name;
}

function cameraForView(view) {
  const door = state.cameras.find((camera) => /^Realme Camera 1$/i.test(String(camera.name || "")) || /main\s*door/i.test(String(camera.name || "")))
    || state.cameras[0];
  const gate = state.cameras.find((camera) => /^Realme Camera 2$/i.test(String(camera.name || "")) || /gate/i.test(String(camera.name || "")))
    || state.cameras.find((camera) => camera !== door);
  if (view === "door") return door || null;
  if (view === "gate") return gate || null;
  return null;
}

function orderedCameras() {
  return [cameraForView("door"), cameraForView("gate")].filter(Boolean);
}

function setStatusBadge(node, camera, prefix = "") {
  const value = camera?.online === true ? "Online" : camera?.online === false ? "Offline" : "Unknown";
  node.textContent = `${prefix}${value}`;
  node.classList.toggle("is-offline", camera?.online === false);
  node.classList.toggle("is-unknown", !camera || typeof camera.online !== "boolean");
  node.classList.toggle("is-online", camera?.online === true);
}

function renderCameras() {
  setStatusBadge(el("door-status"), cameraForView("door"));
  setStatusBadge(el("gate-status"), cameraForView("gate"));
  setStatusBadge(el("multi-door-status"), cameraForView("door"), "Man Door · ");
  setStatusBadge(el("multi-gate-status"), cameraForView("gate"), "Gate · ");
}

async function refreshCameras({ notify = false } = {}) {
  setBridgeState("Refreshing", "loading");
  const refreshButton = el("pair-refresh");
  if (refreshButton) refreshButton.disabled = true;
  try {
    if (!state.token) {
      await api("/tv/api/health", { auth: false });
      el("pair-error").textContent = "Bridge is reachable. Enter the one-time code and submit.";
      renderCameras();
      addLog("Bridge health check succeeded.");
      if (notify) showToast("Bridge is reachable. Pair to load camera status.");
      return;
    }
    const result = await api("/tv/api/cameras");
    state.cameras = Array.isArray(result.cameras) ? result.cameras : [];
    renderCameras();
    setBridgeState("Connected");
    addLog(`Camera list refreshed: ${state.cameras.length} camera${state.cameras.length === 1 ? "" : "s"}.`);
    el("pair-error").textContent = state.cameras.length
      ? `${state.cameras.length} camera status${state.cameras.length === 1 ? "" : "es"} loaded.`
      : "No cameras are configured in this bridge.";
    if (!state.cameras.length && notify) showToast("No cameras are configured in this bridge.", true);
  } catch (error) {
    setBridgeState("Bridge unavailable", "error");
    const reason = error instanceof BridgeError ? error.code : error?.name || "request_error";
    addLog(`Camera list failed at ${new URL(state.baseUrl).host}: ${reason}.`, "error");
    el("pair-error").textContent = describeError(error);
    renderCameras();
    if (state.token && notify) showToast(describeError(error), true);
    if (error.status === 401) {
      state.token = "";
      localStorage.removeItem(TOKEN_KEY);
      showPairScreen(describeError(error));
    }
  } finally {
    if (refreshButton) refreshButton.disabled = false;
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

function audioReceiveCodecSummary() {
  const receiver = window.RTCRtpReceiver;
  if (!receiver || typeof receiver.getCapabilities !== "function") return "capability API unavailable";
  try {
    const codecs = receiver.getCapabilities("audio")?.codecs;
    if (!Array.isArray(codecs)) return "no capabilities returned";
    const names = [...new Set(codecs
      .filter((codec) => !/\/(rtx|red|ulpfec|flexfec)/i.test(codec.mimeType || ""))
      .map((codec) => `${codec.mimeType || "unknown"}${codec.clockRate ? `/${codec.clockRate}` : ""}`))];
    return names.join(", ") || "no receive codecs listed";
  } catch (error) {
    return `query failed (${error?.name || "Error"})`;
  }
}

function hdPlaybackCapabilitySummary() {
  let webrtcVideoCodecs = [];
  let webrtcVideoSenderCodecs = [];
  try {
    const codecs = window.RTCRtpReceiver?.getCapabilities?.("video")?.codecs;
    if (Array.isArray(codecs)) {
      webrtcVideoCodecs = [...new Set(codecs
        .map((codec) => String(codec.mimeType || "").toLowerCase())
        .filter((mimeType) => mimeType === "video/h264" || mimeType === "video/h265" || mimeType === "video/hevc"))];
    }
  } catch { /* Record unavailable capability APIs as an empty list. */ }
  try {
    const codecs = window.RTCRtpSender?.getCapabilities?.("video")?.codecs;
    if (Array.isArray(codecs)) {
      webrtcVideoSenderCodecs = [...new Set(codecs
        .map((codec) => String(codec.mimeType || "").toLowerCase())
        .filter((mimeType) => mimeType === "video/h264" || mimeType === "video/h265" || mimeType === "video/hevc"))];
    }
  } catch { /* Record unavailable sender capabilities as an empty list. */ }

  const mediaSource = window.MediaSource;
  const supportsMp4Codec = (codec) => {
    if (!mediaSource || typeof mediaSource.isTypeSupported !== "function") return null;
    try { return mediaSource.isTypeSupported(`video/mp4; codecs=\"${codec}\"`); }
    catch { return false; }
  };
  return {
    webrtcVideoCodecs,
    webrtcVideoSenderCodecs,
    mediaSourceAvailable: Boolean(mediaSource),
    mseHvc1: supportsMp4Codec("hvc1.1.6.L93.B0"),
    mseHev1: supportsMp4Codec("hev1.1.6.L93.B0"),
  };
}

function summarizeOfferedVideoCodecs(sdp) {
  const lines = String(sdp || "").replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^m=video\s/i.test(line));
  if (start < 0) return [];
  let end = lines.findIndex((line, index) => index > start && /^m=/i.test(line));
  if (end < 0) end = lines.length;
  const media = lines.slice(start, end);
  const payloads = media[0].trim().split(/\s+/).slice(3);
  const names = new Map(media.flatMap((line) => {
    const match = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(line);
    return match ? [[match[1], match[2].toUpperCase()]] : [];
  }));
  return [...new Set(payloads.map((payload) => names.get(payload) || `PT${payload}`))].slice(0, 12);
}

function prioritizeVideoCodecInSdp(sdp, preferredNames) {
  const lines = String(sdp || "").replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => /^m=video\s/i.test(line));
  if (start < 0) return { sdp, changed: false };
  let end = lines.findIndex((line, index) => index > start && /^m=/i.test(line));
  if (end < 0) end = lines.length;
  const fields = lines[start].trim().split(/\s+/);
  const payloads = fields.slice(3);
  const codecs = new Map(lines.slice(start, end).flatMap((line) => {
    const match = /^a=rtpmap:(\d+)\s+([^/\s]+)/i.exec(line);
    return match ? [[match[1], match[2].toUpperCase()]] : [];
  }));
  const preferred = payloads.filter((payload) => preferredNames.has(codecs.get(payload)));
  if (!preferred.length) return { sdp, changed: false };
  const rtx = payloads.filter((payload) => codecs.get(payload) === "RTX");
  const rest = payloads.filter((payload) => !preferred.includes(payload) && !rtx.includes(payload));
  const reordered = [...preferred, ...rest, ...rtx];
  const changed = reordered.some((payload, index) => payload !== payloads[index]);
  if (!changed) return { sdp, changed: false };
  lines[start] = [...fields.slice(0, 3), ...reordered].join(" ");
  return { sdp: lines.join("\r\n"), changed: true };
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
  const displayName = displayCameraName(camera);
  const card = document.createElement("article");
  card.className = `preview-pane${displayName === "Gate Camera" ? " gate-feed" : ""}`;
  card.dataset.cameraId = camera.id;
  const streamVideo = document.createElement("video");
  streamVideo.autoplay = true;
  streamVideo.playsInline = true;
  streamVideo.muted = index > 0;
  streamVideo.setAttribute("aria-label", `${displayName} live video`);
  const name = document.createElement("span");
  name.className = "preview-label";
  name.textContent = displayName;
  const status = document.createElement("span");
  status.className = "feed-state";
  status.textContent = "Starting";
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
  play.className = "preview-control feed-play";
  play.type = "button";
  play.hidden = true;
  play.innerHTML = '<span class="control-icon" aria-hidden="true">▶</span><span class="control-text">Play</span>';
  play.setAttribute("aria-label", `Play ${displayName}`);
  play.addEventListener("click", () => {
    streamVideo.play().then(() => play.classList.remove("visible"))
      .catch((error) => addLog(`Play request failed: ${error.name || "play_error"}.`, "error", camera.name));
  });
  const audio = document.createElement("button");
  audio.className = "preview-control audio-control feed-audio";
  audio.type = "button";
  audio.hidden = true;
  audio.setAttribute("aria-label", `Unmute ${displayName}`);
  audio.setAttribute("aria-pressed", "false");
  audio.innerHTML = '<span class="control-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 4V5L7 9H3z"></path><path d="m16 9 5 6m0-6-5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"></path></svg></span><span class="control-text">Unmute</span>';
  audio.addEventListener("click", () => {
    const session = state.sessions.get(camera.id);
    if (!session) return;
    session.video.muted = !session.video.muted;
    syncAudioButton(session);
    addLog(`Camera audio ${session.video.muted ? "muted" : "unmuted"}.`, "info", camera.name);
  });
  const fullscreen = document.createElement("button");
  fullscreen.className = "preview-control fullscreen-control";
  fullscreen.type = "button";
  fullscreen.dataset.playerAction = "fullscreen";
  fullscreen.dataset.cameraLabel = displayName;
  fullscreen.setAttribute("aria-pressed", "false");
  fullscreen.setAttribute("aria-label", `Enter fullscreen for ${displayName}`);
  fullscreen.innerHTML = '<span class="control-icon" aria-hidden="true">⛶</span><span class="control-text">Full screen</span>';
  fullscreen.addEventListener("click", () => toggleFeedFullscreen(card, fullscreen, displayName));
  actions.append(play, audio, fullscreen);
  card.append(streamVideo, name, status, overlay, actions);
  card.dataset.feedIndex = String(index);
  card.dataset.feedCount = String(total);
  return { card, video: streamVideo, camera, audioButton: audio, audioEligible: index === 0, feedCount: total };
}

async function openCameraView(view) {
  if (!state.token) {
    showToast("Turn on Developer mode and pair the bridge first.", true);
    el("open-settings").focus();
    return;
  }
  const cameras = view === "multi"
    ? orderedCameras()
    : [cameraForView(view)].filter(Boolean);
  if (!cameras.length) {
    showToast("Refresh the bridge to load this camera.", true);
    return;
  }
  await openPlayer(cameras, view);
}

async function openPlayer(cameras, view) {
  await stopAllSessions(true);
  const list = cameras.slice(0, 4);
  if (!list.length) return;
  state.activeView = "player";
  state.currentPlayerView = view;
  state.expandedCameraId = "";
  dashboard.classList.add("is-hidden");
  playerScreen.classList.add("is-open");
  playerScreen.setAttribute("aria-hidden", "false");
  el("player-title").textContent = labels[view] || displayCameraName(list[0]);
  playerViewTabs.forEach((tab) => tab.setAttribute("aria-pressed", String(tab.dataset.playerView === view)));
  const grid = el("player-grid");
  grid.textContent = "";
  grid.classList.toggle("two", list.length > 1);
  const feeds = list.map((camera, index) => buildFeed(camera, index, list.length));
  for (const feed of feeds) grid.append(feed.card);
  playerViewTabs.find((tab) => tab.dataset.playerView === view)?.focus();
  addLog(`Opening ${labels[view] || displayCameraName(list[0])} with ${list.length} live feed${list.length === 1 ? "" : "s"}.`);
  if (VIDEO_ONLY_MODE) addLog("Video-only WebRTC mode active.");
  await Promise.all(feeds.map((feed) => startCamera(feed)));
}

function updateFullscreenButton(button, label, active) {
  button.setAttribute("aria-pressed", String(active));
  button.setAttribute("aria-label", `${active ? "Exit" : "Enter"} fullscreen for ${label}`);
  button.querySelector(".control-text").textContent = active ? "Exit full screen" : "Full screen";
  button.querySelector(".control-icon").textContent = active ? "⤢" : "⛶";
}

function exitFullscreenFeed() {
  const pane = el("player-grid").querySelector(".preview-pane.is-fullscreen");
  if (!pane) return false;
  pane.classList.remove("is-fullscreen");
  const button = pane.querySelector('[data-player-action="fullscreen"]');
  if (button) updateFullscreenButton(button, button.dataset.cameraLabel, false);
  if (document.fullscreenElement === pane && document.exitFullscreen) {
    try { Promise.resolve(document.exitFullscreen()).catch(() => {}); }
    catch { /* The CSS fullscreen fallback has already been removed. */ }
  }
  return true;
}

async function toggleFeedFullscreen(pane, button, label) {
  if (pane.classList.contains("is-fullscreen")) {
    exitFullscreenFeed();
    return;
  }
  pane.classList.add("is-fullscreen");
  updateFullscreenButton(button, label, true);
  if (typeof pane.requestFullscreen === "function") {
    try { await pane.requestFullscreen(); }
    catch { /* The fixed-position layout remains as the TV fallback. */ }
  }
}

function sendTuyaDataChannelMessage(session, message) {
  const channel = session.tuyaDataChannel;
  if (!channel || channel.readyState !== "open") return false;
  try {
    channel.send(JSON.stringify(message));
    addLog(`Sent Tuya data-channel control: ${message.type}.`, "info", session.camera.name);
    return true;
  } catch (error) {
    addLog(`Tuya data-channel send failed (${error?.name || "send_error"}).`, "error", session.camera.name);
    return false;
  }
}

function recordHevcPacketTypes(data, offset, end, session) {
  if (end - offset < 2) return;
  const countNal = (nalOffset) => {
    if (end - nalOffset < 2) return;
    const type = (data.getUint8(nalOffset) >> 1) & 0x3f;
    session.dataChannelHevcNalCounts[type] = (session.dataChannelHevcNalCounts[type] || 0) + 1;
  };
  const packetType = (data.getUint8(offset) >> 1) & 0x3f;
  if (packetType === 48) {
    // Aggregation packets carry one or more length-prefixed HEVC NAL units.
    session.dataChannelHevcAggregationPacketCount += 1;
    let cursor = offset + 2;
    while (cursor + 2 <= end) {
      const nalLength = data.getUint16(cursor, false);
      cursor += 2;
      if (!nalLength || cursor + nalLength > end) break;
      countNal(cursor);
      cursor += nalLength;
    }
    return;
  }
  if (packetType === 49) {
    // Fragmentation units expose the original NAL type in the FU header.
    session.dataChannelHevcFragmentPacketCount += 1;
    if (end - offset >= 3) {
      const type = data.getUint8(offset + 2) & 0x3f;
      session.dataChannelHevcNalCounts[type] = (session.dataChannelHevcNalCounts[type] || 0) + 1;
    }
    return;
  }
  if (packetType < 48) countNal(offset);
}

function summarizeTuyaCodecMetadata(message) {
  const raw = message?.msg;
  let value = raw;
  const rawLength = typeof raw === "string" ? raw.length : 0;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); }
    catch { value = null; }
  }
  const summary = {
    kind: typeof raw,
    chars: rawLength,
    keys: value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value).slice(0, 12) : [],
    fields: {},
    parameterSets: {},
  };
  const scalarFields = new Set(["codec", "codecType", "streamType", "width", "height", "profile", "profileId", "payloadType", "sampleRate"]);
  const parameterFields = new Set(["vps", "sps", "pps", "hvcC", "hvcc", "extradata", "config"]);
  const stack = [{ node: value, path: "", depth: 0 }];
  let visited = 0;
  while (stack.length && visited < 64) {
    const current = stack.pop();
    if (!current.node || typeof current.node !== "object" || current.depth > 4) continue;
    for (const [key, child] of Object.entries(current.node)) {
      visited += 1;
      const path = current.path ? `${current.path}.${key}` : key;
      const shortPath = path.slice(0, 56);
      if (scalarFields.has(key) && (typeof child === "number" || typeof child === "boolean" ||
          (typeof child === "string" && child.length <= 24))) summary.fields[shortPath] = child;
      if (parameterFields.has(key)) {
        summary.parameterSets[shortPath] = typeof child === "string" ? child.length
          : Array.isArray(child) ? child.length
            : child && typeof child === "object" ? Object.keys(child).length : 0;
      }
      if (child && typeof child === "object") stack.push({ node: child, path, depth: current.depth + 1 });
      if (visited >= 64 || Object.keys(summary.fields).length >= 12 || Object.keys(summary.parameterSets).length >= 8) break;
    }
  }
  return summary;
}

function initializeTuyaHevcProbe(pc, session) {
  const channel = pc.createDataChannel("fmp4Stream", { ordered: true, maxRetransmits: 5 });
  session.tuyaDataChannel = channel;
  try { channel.binaryType = "arraybuffer"; } catch { /* Older TV engines may keep their default binary type. */ }
  channel.addEventListener("open", () => {
    addLog("Tuya H.265 data channel opened.", "info", session.camera.name);
    sendTuyaDataChannelMessage(session, { type: "codec", msg: "" });
  });
  channel.addEventListener("message", async (event) => {
    if (typeof event.data === "string") {
      let message;
      try { message = JSON.parse(event.data); }
      catch {
        addLog("Tuya data channel sent an unrecognized text message.", "warn", session.camera.name);
        return;
      }
      if (message?.type === "codec") {
        addLog("Camera returned H.265 codec metadata.", "info", session.camera.name);
        addLog(`H.265 codec metadata summary: ${JSON.stringify(summarizeTuyaCodecMetadata(message))}.`, "info", session.camera.name);
        sendTuyaDataChannelMessage(session, { type: "start", msg: "frame" });
      } else if (message?.type === "recv") {
        let routes = {};
        try { routes = typeof message.msg === "string" ? JSON.parse(message.msg) : (message.msg || {}); }
        catch { /* Keep only the safe summary if the optional SSRC payload is malformed. */ }
        const readSsrc = (track) => {
          if (!track || typeof track !== "object" || !Object.prototype.hasOwnProperty.call(track, "ssrc") ||
              track.ssrc === null || track.ssrc === "") return null;
          const value = Number(track.ssrc);
          return Number.isSafeInteger(value) && value >= 0 && value <= 0xffffffff ? value : null;
        };
        const videoSsrc = readSsrc(routes?.video);
        const audioSsrc = readSsrc(routes?.audio);
        session.dataChannelVideoSsrc = videoSsrc ?? 0;
        session.dataChannelAudioSsrc = audioSsrc ?? 0;
        session.dataChannelRoute = { videoSsrcPresent: videoSsrc !== null, audioSsrcPresent: audioSsrc !== null };
        addLog(`Camera announced its data-channel media route (video SSRC ${videoSsrc === null ? "missing" : "present"}, audio SSRC ${audioSsrc === null ? "missing" : "present"}).`, videoSsrc === null ? "warn" : "info", session.camera.name);
        sendTuyaDataChannelMessage(session, { type: "complete", msg: "" });
      } else {
        addLog(`Tuya data channel control received: ${String(message?.type || "unknown")}.`, "info", session.camera.name);
      }
      return;
    }

    let bytes;
    try {
      if (event.data instanceof ArrayBuffer) bytes = event.data;
      else if (ArrayBuffer.isView(event.data)) bytes = event.data.buffer.slice(event.data.byteOffset, event.data.byteOffset + event.data.byteLength);
      else if (typeof Blob !== "undefined" && event.data instanceof Blob) bytes = await event.data.arrayBuffer();
    } catch { /* Keep packet counts even if this TV engine cannot materialize a Blob. */ }
    const byteLength = bytes?.byteLength || 0;
    let ssrc = 0;
    let payloadType = null;
    let payloadOffset = 0;
    let marker = false;
    let rtpTimestamp = null;
    let rtpSequence = null;
    if (bytes && byteLength >= 12) {
      const view = new DataView(bytes);
      if ((view.getUint8(0) >> 6) === 2) {
        const first = view.getUint8(0);
        const second = view.getUint8(1);
        marker = (second & 0x80) !== 0;
        const csrcCount = first & 0x0f;
        let headerLength = 12 + (csrcCount * 4);
        if (byteLength >= headerLength) {
          if ((first & 0x10) !== 0) {
            if (byteLength < headerLength + 4) headerLength = byteLength + 1;
            else headerLength += 4 + (view.getUint16(headerLength + 2, false) * 4);
          }
          if (headerLength <= byteLength) {
            payloadOffset = headerLength;
            ssrc = view.getUint32(8, false);
            rtpTimestamp = view.getUint32(4, false);
            rtpSequence = view.getUint16(2, false);
            payloadType = second & 0x7f;
          }
        }
      }
    }
    session.dataChannelBinaryPacketCount += 1;
    session.dataChannelBinaryBytes += byteLength;
    if (payloadType !== null) {
      session.dataChannelRtpPacketCount += 1;
      const role = session.dataChannelRoute?.videoSsrcPresent && ssrc === session.dataChannelVideoSsrc
        ? "video"
        : session.dataChannelRoute?.audioSsrcPresent && ssrc === session.dataChannelAudioSsrc ? "audio" : "unmapped";
      if (role === "unmapped") session.dataChannelUnmappedRtpPacketCount += 1;
      if (role === "video" && payloadType === 95 && payloadOffset > 0) {
        recordHevcPacketTypes(new DataView(bytes), payloadOffset, byteLength, session);
        session.hdMseRenderer?.pushRtp(new DataView(bytes), payloadOffset, byteLength, rtpSequence, rtpTimestamp, marker);
        if (marker) session.dataChannelHevcMarkerCount += 1;
        if (session.dataChannelHevcLastTimestamp !== null &&
            session.dataChannelHevcLastTimestamp !== rtpTimestamp) {
          session.dataChannelHevcAccessUnitCount += 1;
        }
        session.dataChannelHevcLastTimestamp = rtpTimestamp;
      }
      const key = `${role}:${payloadType}:${ssrc}`;
      const groups = session.dataChannelRtpGroups;
      if (groups[key]) {
        groups[key].packets += 1;
        groups[key].bytes += byteLength;
      } else if (Object.keys(groups).length < 12) {
        groups[key] = { role, payloadType, ssrc, packets: 1, bytes: byteLength };
      } else {
        session.dataChannelOtherRtpPacketCount += 1;
      }
      if (role === "unmapped" && !session.dataChannelUnmappedRtpLogged) {
        session.dataChannelUnmappedRtpLogged = true;
        addLog("Tuya delivered RTP-shaped packets whose SSRC is not listed in the media route.", "warn", session.camera.name);
      }
    } else {
      session.dataChannelNonRtpPacketCount += 1;
    }
    if (session.dataChannelRoute?.videoSsrcPresent && ssrc === session.dataChannelVideoSsrc) {
      session.dataChannelVideoPacketCount += 1;
      session.dataChannelVideoBytes += byteLength;
    } else if (session.dataChannelRoute?.audioSsrcPresent && ssrc === session.dataChannelAudioSsrc) {
      session.dataChannelAudioPacketCount += 1;
    }
    if (session.dataChannelVideoPacketCount === 1) {
      addLog(`Tuya delivered the first HD video RTP packet over its data channel (${byteLength} bytes).`, "info", session.camera.name);
      setFeedState(session, "HD data received", "Reassembling the camera's H.265 video for the TV player.");
    }
  });
  channel.addEventListener("error", () => {
    session.dataChannelErrorSeen = true;
    addLog("Tuya H.265 data channel reported an error.", "error", session.camera.name);
  });
  channel.addEventListener("close", () => {
    session.dataChannelCloseSeen = true;
    addLog("Tuya H.265 data channel closed.", "warn", session.camera.name);
  });
}

async function startCamera(feed) {
  const camera = feed.camera;
  const singleFeed = feed.feedCount === 1;
  const useNativeHdTrackTest = hdProbe && nativeHdTrackTest && singleFeed;
  const useHdProbe = hdProbe && !nativeHdTrackTest && singleFeed;
  const useHdPlayback = useNativeHdTrackTest || useHdProbe;
  const session = {
    camera,
    card: feed.card,
    video: feed.video,
    audioButton: feed.audioButton,
    audioEligible: feed.audioEligible,
    pc: null,
    audioPc: null,
    remoteStream: null,
    directAudioTrack: null,
    audioStreamId: "",
    audioTicket: "",
    audioGatewayUrl: "",
    audioRelayEnabled: false,
    audioRelayReady: false,
    hdProbe: useHdPlayback,
    nativeHdTrackTest: useNativeHdTrackTest,
    remoteTrackKinds: [],
    hdPlaybackCapabilities: null,
    tuyaDataChannel: null,
    dataChannelBinaryPacketCount: 0,
    dataChannelBinaryBytes: 0,
    dataChannelVideoSsrc: 0,
    dataChannelAudioSsrc: 0,
    dataChannelRoute: { videoSsrcPresent: false, audioSsrcPresent: false },
    dataChannelRtpPacketCount: 0,
    dataChannelUnmappedRtpPacketCount: 0,
    dataChannelOtherRtpPacketCount: 0,
    dataChannelNonRtpPacketCount: 0,
    dataChannelRtpGroups: Object.create(null),
    dataChannelHevcNalCounts: Object.create(null),
    dataChannelHevcMarkerCount: 0,
    dataChannelHevcAggregationPacketCount: 0,
    dataChannelHevcFragmentPacketCount: 0,
    dataChannelHevcAccessUnitCount: 0,
    dataChannelHevcLastTimestamp: null,
    dataChannelUnmappedRtpLogged: false,
    dataChannelVideoPacketCount: 0,
    dataChannelVideoBytes: 0,
    dataChannelAudioPacketCount: 0,
    dataChannelErrorSeen: false,
    dataChannelCloseSeen: false,
    streamId: createStreamId(),
    localCandidateQueue: [],
    localCandidateKeys: new Set(),
    localCandidateSentKeys: new Set(),
    remoteCandidateKeys: new Set(),
    candidateQueue: Promise.resolve(),
    offerSubmitted: false,
    statsTimer: 0,
    lastHdMseProgressLogAt: 0,
    lastVideoStatsLogAt: 0,
    lastVideoStatsSnapshot: null,
    lastCandidatePair: "",
    lastAudioStatsLogAt: 0,
  };
  state.sessions.set(camera.id, session);
  setFeedState(session, "Connecting", "Creating a secure connection to the camera.");
  addLog("Starting WebRTC session.", "info", camera.name);
  if (hdProbe && feed.feedCount > 1) {
    addLog("HD H.265 playback is limited to one camera at a time; Multi View uses the regular stream.", "warn", camera.name);
  }
  if (useHdPlayback) {
    addLog(useNativeHdTrackTest
      ? "Native HD H.265 track test requested. The TV will use its WebRTC video track with Tuya's main-stream signaling handshake."
      : "HD H.265 playback requested. The TV will reassemble Tuya's H.265 data-channel packets into fragmented MP4.",
    "info", camera.name);
    session.hdPlaybackCapabilities = hdPlaybackCapabilitySummary();
    addLog(`TV H.265 playback capability probe: ${JSON.stringify(session.hdPlaybackCapabilities)}.`, "info", camera.name);
  }
  addLog(`TV audio receive codecs: ${audioReceiveCodecSummary()}.`, "info", camera.name);
  try {
    if (camera.online === false) throw new BridgeError("camera_offline", 409);
    const config = await api("/tv/api/ice-config", { method: "POST", body: { cameraId: camera.id } });
    if (!Array.isArray(config.iceServers)) throw new BridgeError("invalid_ice_config", 502);
    const hasTurn = config.iceServers.some((server) => /^turns?:/i.test(String(server.urls || "")) && server.username && server.credential);
    addLog(`Tuya returned ${config.iceServers.length} ICE server${config.iceServers.length === 1 ? "" : "s"}${hasTurn ? ", including TURN." : ", without TURN."}.`, hasTurn ? "info" : "warn", camera.name);

    const pc = new RTCPeerConnection({ iceServers: config.iceServers, bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" });
    session.pc = pc;
    const videoTransceiver = pc.addTransceiver("video", { direction: "recvonly" });
    if (useNativeHdTrackTest) {
      const codecs = window.RTCRtpReceiver?.getCapabilities?.("video")?.codecs || [];
      const h265Codecs = codecs.filter((codec) => /^(video\/h265|video\/hevc)$/i.test(String(codec.mimeType || "")));
      const h265CodecSet = new Set(h265Codecs);
      const preferredCodecs = [...h265Codecs, ...codecs.filter((codec) => !h265CodecSet.has(codec))];
      if (h265Codecs.length && typeof videoTransceiver.setCodecPreferences === "function") {
        try {
          videoTransceiver.setCodecPreferences(preferredCodecs);
          addLog(`Native test is prioritizing H.265 while retaining the full receiver codec list (${h265Codecs.length} H.265 profile${h265Codecs.length === 1 ? "" : "s"}).`, "info", camera.name);
        } catch (error) {
          addLog(`TV rejected its H.265 codec preference (${error?.name || "codec_preference_error"}); continuing with the default WebRTC codec order.`, "warn", camera.name);
        }
      } else {
        addLog("Native test found no H.265 receiver preference; continuing with the TV's default WebRTC video offer.", "warn", camera.name);
      }
    }
    if (!VIDEO_ONLY_MODE) pc.addTransceiver("audio", { direction: "recvonly" });
    const remoteStream = new MediaStream();
    session.remoteStream = remoteStream;
    session.video.srcObject = remoteStream;
    session.video.muted = useHdPlayback || session.audioRelayEnabled || state.sessions.size > 1;
      if (useHdProbe) {
      try {
        if (typeof window.TuyaHevcMseRenderer !== "function") throw new Error("mse_player_missing");
        session.hdMseRenderer = new window.TuyaHevcMseRenderer(session.video, (message, level) =>
          addLog(message, level, camera.name));
      } catch (error) {
        addLog(`H.265 MediaSource player could not start (${error.message || "mse_error"}).`, "error", camera.name);
        setFeedState(session, "HD playback unavailable", "The TV could not create an H.265 MediaSource player.", "error");
      }
    }
    if (useHdProbe || useNativeHdTrackTest) initializeTuyaHevcProbe(pc, session);

    pc.addEventListener("track", (event) => {
      if (event.track.kind === "audio") {
        session.directAudioTrack = event.track;
        if (!session.audioEligible) {
          addLog("Ignoring secondary-feed audio to prevent overlapping camera sound.", "info", camera.name);
          return;
        }
        event.track.addEventListener("ended", () => syncAudioButton(session));
      }
      session.remoteTrackKinds.push(event.track.kind);
      if (event.track.kind === "audio" && session.audioRelayEnabled) {
        addLog("Keeping the direct audio track out of the player; the audio relay will provide the Opus track.", "info", camera.name);
        return;
      }
      if (!remoteStream.getTracks().some((track) => track.id === event.track.id)) remoteStream.addTrack(event.track);
      if (event.track.kind === "audio") syncAudioButton(session);
      addLog(`Remote ${event.track.kind} track received.`, "info", camera.name);
      if (session.hdMseRenderer) {
        session.hdMseRenderer.requestPlayback();
        return;
      }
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

    let offer = await pc.createOffer();
    if (useNativeHdTrackTest) {
      const prioritized = prioritizeVideoCodecInSdp(offer.sdp, new Set(["H265", "HEVC"]));
      if (prioritized.changed) {
        offer = { type: offer.type, sdp: prioritized.sdp };
        addLog("Native test reordered the video offer to put H.265 payload types first.", "info", camera.name);
      }
      const offeredCodecs = summarizeOfferedVideoCodecs(offer.sdp);
      const h265Offered = offeredCodecs.some((codec) => codec === "H265" || codec === "HEVC");
      addLog(`Native H.265 offer video codecs: ${offeredCodecs.join(", ") || "none"}; H.265 offered: ${h265Offered ? "yes" : "no"}.`, h265Offered ? "info" : "warn", camera.name);
    }
    await pc.setLocalDescription(offer);
    const complete = await waitForIceGathering(pc, ICE_GATHER_WAIT_MS);
    const localDescription = pc.localDescription;
    if (!localDescription?.sdp) throw new BridgeError("local_offer_missing", 500);
    const candidateTypes = [...new Set([...localCandidateList(localDescription.sdp)].map(parseCandidateType))];
    addLog(`TV offer ready${complete ? " after ICE gathering" : " while gathering continued"}; candidates: ${candidateTypes.join(", ") || "none"}.`, "info", camera.name);
    setFeedState(session, "Sending offer", "Tuya is forwarding the WebRTC offer to the camera.");
    const response = await api("/tv/api/offer", {
      method: "POST",
      body: {
        cameraId: camera.id,
        streamId: session.streamId,
        sdp: localDescription.sdp,
        ...(useNativeHdTrackTest
          ? { videoMode: "hd-h265-native-track-test" }
          : useHdProbe ? { videoMode: "hd-h265-probe" } : {}),
      },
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
    if (useHdPlayback) addLog("Separate audio relay skipped during the HD video test.", "info", camera.name);
    else initializeAudioRelay(session, feed, config.iceServers);
  } catch (error) {
    const reason = error instanceof BridgeError ? error.code : `${error?.name || "Error"}: ${error?.message || "stream_setup_failed"}`;
    const detail = error instanceof BridgeError ? describeError(error) : "The WebRTC session could not start. Open Live errors for the failure stage.";
    setFeedState(session, "Could not start", detail, "error");
    addLog(`Stream setup failed: ${reason}.`, "error", camera.name);
  }
}

function initializeAudioRelay(session, feed, iceServers) {
  if (!feed.audioEligible) return;
  api("/tv/api/audio/config").then((config) => {
    if (!config.enabled || !config.gatewayUrl ||
        state.sessions.get(session.camera.id) !== session) return;
    session.audioRelayEnabled = true;
    session.video.muted = true;
    const existingAudio = session.remoteStream?.getAudioTracks()[0] || null;
    if (existingAudio) {
      session.directAudioTrack = existingAudio;
      session.remoteStream.removeTrack(existingAudio);
    }
    syncAudioButton(session);
    session.audioGatewayUrl = config.gatewayUrl;
    addLog("Starting a separate PCMU-to-Opus audio relay; the existing Tuya video connection stays unchanged.", "info", session.camera.name);
    startAudioRelay(session, iceServers).catch((error) => {
      const reason = error instanceof BridgeError ? error.code : `${error?.name || "Error"}`;
      addLog(`Audio relay did not start (${reason}); leaving the video stream running.`, "warn", session.camera.name);
      if (session.audioPc) {
        try { session.audioPc.close(); } catch { /* best effort */ }
        session.audioPc = null;
      }
      closeAudioRelay(session);
      session.audioRelayEnabled = false;
      session.audioRelayReady = false;
      if (session.directAudioTrack && session.remoteStream &&
          !session.remoteStream.getTracks().some((track) => track.id === session.directAudioTrack.id)) {
        session.remoteStream.addTrack(session.directAudioTrack);
        addLog("Using the camera's direct audio track as fallback.", "info", session.camera.name);
      }
      session.audioButton.hidden = !session.directAudioTrack || session.directAudioTrack.readyState !== "live";
      session.video.muted = state.sessions.size > 1;
      syncAudioButton(session);
    });
  }).catch((error) => {
    if (error?.status !== 404) addLog("Audio relay configuration could not be read; video remains unaffected.", "warn", session.camera.name);
  });
}

function syncAudioButton(session) {
  if (!session.audioButton || !session.video) return;
  const hasAudio = [...(session.remoteStream?.getAudioTracks() || [])].some((track) => track.readyState === "live");
  session.audioButton.hidden = !session.audioEligible || !hasAudio;
  if (!hasAudio) return;
  const muted = session.video.muted;
  const label = displayCameraName(session.camera);
  session.audioButton.dataset.muted = String(muted);
  session.audioButton.setAttribute("aria-pressed", String(!muted));
  session.audioButton.setAttribute("aria-label", `${muted ? "Unmute" : "Mute"} ${label}`);
  session.audioButton.title = muted ? "Unmute audio" : "Mute audio";
  const icon = session.audioButton.querySelector(".control-icon");
  const text = session.audioButton.querySelector(".control-text");
  if (icon) icon.innerHTML = muted
    ? '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 4V5L7 9H3z"></path><path d="m16 9 5 6m0-6-5 6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"></path></svg>'
    : '<svg viewBox="0 0 24 24"><path d="M3 9v6h4l5 4V5L7 9H3z"></path><path d="M16 9a5 5 0 0 1 0 6m3-9a9 9 0 0 1 0 12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"></path></svg>';
  if (text) text.textContent = muted ? "Unmute" : "Mute";
}

async function startAudioRelay(session, iceServers) {
  session.audioStreamId = createStreamId();
  const scopedTicket = await api("/tv/api/audio/ticket", {
    method: "POST",
    body: { cameraId: session.camera.id, streamId: session.audioStreamId },
  });
  if (typeof scopedTicket.ticket !== "string" || !scopedTicket.ticket) {
    throw new BridgeError("audio_ticket_missing", 502);
  }
  const gatewayUrl = new URL(scopedTicket.gatewayUrl);
  if (gatewayUrl.protocol !== "https:") throw new BridgeError("audio_gateway_url_invalid", 502);
  session.audioTicket = scopedTicket.ticket;
  session.audioGatewayUrl = scopedTicket.gatewayUrl;
  if (state.sessions.get(session.camera.id) !== session) {
    await closeAudioRelay(session);
    return;
  }
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: "max-bundle", rtcpMuxPolicy: "require" });
  session.audioPc = pc;
  pc.addTransceiver("audio", { direction: "recvonly" });
  pc.addEventListener("track", (event) => {
    if (event.track.kind !== "audio" || !session.remoteStream) return;
    if (!session.remoteStream.getTracks().some((track) => track.id === event.track.id)) {
      session.remoteStream.addTrack(event.track);
    }
    session.audioRelayReady = true;
    event.track.addEventListener("ended", () => syncAudioButton(session));
    syncAudioButton(session);
    addLog("Transcoded Opus audio track received from the audio gateway.", "info", session.camera.name);
    session.video.play().catch((error) => {
      addLog(`Audio/video playback needs a play action (${error.name || "play_error"}).`, "warn", session.camera.name);
      session.card.querySelector(".feed-play").classList.add("visible");
    });
  });
  pc.addEventListener("iceconnectionstatechange", () => {
    addLog(`Audio relay ICE state: ${pc.iceConnectionState}.`, pc.iceConnectionState === "failed" ? "warn" : "info", session.camera.name);
  });
  pc.addEventListener("connectionstatechange", () => {
    addLog(`Audio relay connection state: ${pc.connectionState}.`, pc.connectionState === "failed" ? "warn" : "info", session.camera.name);
  });

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  const gathered = await waitForIceGathering(pc, ICE_GATHER_WAIT_MS);
  if (!pc.localDescription?.sdp) throw new BridgeError("audio_offer_missing", 502);
  if (!gathered) addLog("Audio ICE gathering timed out; submitting the candidates gathered so far.", "warn", session.camera.name);
  const response = await fetch(`${scopedTicket.gatewayUrl.replace(/\/+$/, "")}/v1/audio/offer`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${scopedTicket.ticket}`,
    },
    body: JSON.stringify({
      cameraId: session.camera.id,
      streamId: session.audioStreamId,
      sdp: pc.localDescription.sdp,
    }),
    cache: "no-store",
  }).catch(() => { throw new BridgeError("audio_gateway_network_error"); });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.type !== "answer" || typeof payload.sdp !== "string") {
    throw new BridgeError(payload.error || "audio_gateway_offer_failed", response.status);
  }
  if (state.sessions.get(session.camera.id) !== session) {
    await closeAudioRelay(session);
    return;
  }
  await pc.setRemoteDescription({ type: "answer", sdp: payload.sdp });
  addLog("Audio gateway accepted the TV offer; waiting for the Opus track.", "info", session.camera.name);
}

function closeAudioRelay(session) {
  if (!session.audioTicket || !session.audioGatewayUrl || !session.audioStreamId) return Promise.resolve(false);
  const request = fetch(`${session.audioGatewayUrl.replace(/\/+$/, "")}/v1/audio/end`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.audioTicket}`,
    },
    body: JSON.stringify({ cameraId: session.camera.id, streamId: session.audioStreamId }),
    cache: "no-store",
  }).then((response) => response.ok).catch(() => false);
  return request;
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

function compactHdMseSnapshot(snapshot) {
  if (!snapshot) return null;
  const fps = snapshot.rtpTimestampSpanSeconds > 0
    ? Math.round((snapshot.accessUnits / snapshot.rtpTimestampSpanSeconds) * 10) / 10
    : 0;
  const arrivalFps = snapshot.sampleArrivalSpanSeconds > 0
    ? Math.round((snapshot.accessUnits / snapshot.sampleArrivalSpanSeconds) * 10) / 10
    : 0;
  return {
    t: snapshot.currentTime,
    sb: snapshot.sourceBufferRanges,
    vd: snapshot.videoRanges,
    dur: snapshot.mediaSourceDuration,
    off: snapshot.sourceBufferTimestampOffset,
    mode: snapshot.sourceBufferMode,
    tu: [snapshot.videoTimeUpdateCount, snapshot.lastVideoTimeUpdate],
    ready: snapshot.readyState,
    paused: snapshot.paused,
    rate: snapshot.playbackRate,
    dim: `${snapshot.videoWidth || snapshot.width || 0}x${snapshot.videoHeight || snapshot.height || 0}`,
    rtpSec: snapshot.rtpTimestampSpanSeconds,
    arrivalSec: snapshot.sampleArrivalSpanSeconds,
    clock: snapshot.timingMode,
    clockRatio: snapshot.timingRatio,
    delta90k: [snapshot.rtpTimestampDeltaMin, snapshot.rtpTimestampDeltaLast, snapshot.rtpTimestampDeltaMax],
    dupTs: snapshot.rtpTimestampZeroDeltaCount,
    au: snapshot.accessUnits,
    auFps: fps,
    arrivalFps,
    key: snapshot.keyframes,
    mp4: [snapshot.samplesSubmitted, snapshot.fragmentsSubmitted],
    queued: snapshot.queuedSamples,
    updating: snapshot.sourceBufferUpdating,
    mseErr: snapshot.sourceBufferErrorCount,
  };
}

function startStats(session) {
  clearInterval(session.statsTimer);
  session.statsTimer = setInterval(async () => {
    if (!session.pc || state.sessions.get(session.camera.id) !== session) return;
    const now = Date.now();
    if (session.hdMseRenderer && now - session.lastHdMseProgressLogAt >= 5000) {
      session.lastHdMseProgressLogAt = now;
      const playback = compactHdMseSnapshot(session.hdMseRenderer.snapshot());
      addLog(`H.265 playback progress: ${JSON.stringify(playback)}.`, playback.mseErr ? "error" : "info", session.camera.name);
    }
    try {
      const stats = await session.pc.getStats();
      let frames = 0;
      let videoRtp = null;
      let selectedPair = null;
      let directAudio = null;
      for (const item of stats.values()) {
        if (item.type === "inbound-rtp" && (item.kind === "video" || item.mediaType === "video")) {
          videoRtp = item;
          frames = Number(item.framesDecoded || item.framesReceived || 0);
        }
        if (item.type === "inbound-rtp" && (item.kind === "audio" || item.mediaType === "audio")) {
          directAudio = item;
        }
        if (item.type === "candidate-pair" && item.state === "succeeded" && (item.selected || item.nominated)) {
          selectedPair = item;
        }
      }
      if (frames > 0) setFeedState(session, "LIVE", "", "live");

      if (videoRtp && now - session.lastVideoStatsLogAt >= 10000) {
        const previous = session.lastVideoStatsSnapshot;
        const elapsed = previous ? Math.max(1, (now - previous.time) / 1000) : 0;
        const bytesReceived = Number(videoRtp.bytesReceived || 0);
        const packetsLost = Number(videoRtp.packetsLost || 0);
        const bitrateKbps = previous && elapsed
          ? Math.max(0, bytesReceived - previous.bytesReceived) * 8 / elapsed / 1000
          : 0;
        const packetLossDelta = previous ? packetsLost - previous.packetsLost : 0;
        const jitterMs = Number.isFinite(Number(videoRtp.jitter)) ? Number(videoRtp.jitter) * 1000 : 0;
        const rttMs = selectedPair && Number.isFinite(Number(selectedPair.currentRoundTripTime))
          ? Number(selectedPair.currentRoundTripTime) * 1000
          : null;
        const resolution = videoRtp.frameWidth && videoRtp.frameHeight
          ? `${videoRtp.frameWidth}x${videoRtp.frameHeight}`
          : "unknown";
        const negotiatedCodec = videoRtp.codecId && typeof stats.get === "function"
          ? stats.get(videoRtp.codecId)?.mimeType
          : "";
        addLog(
          `Video quality stats: ${resolution}, codec=${negotiatedCodec || "unknown"}, ${Number(videoRtp.framesPerSecond || 0).toFixed(1)} fps, ~${bitrateKbps.toFixed(0)} kbps, packets lost=${packetsLost} (Δ${packetLossDelta}), jitter=${jitterMs.toFixed(1)} ms, decoded=${Number(videoRtp.framesDecoded || 0)}, dropped=${Number(videoRtp.framesDropped || 0)}, freezes=${Number(videoRtp.freezeCount || 0)}, ICE RTT=${rttMs === null ? "unknown" : `${rttMs.toFixed(1)} ms`}.`,
          packetLossDelta > 0 || jitterMs > 100 ? "warn" : "info",
          session.camera.name,
        );
        session.lastVideoStatsLogAt = now;
        session.lastVideoStatsSnapshot = { time: now, bytesReceived, packetsLost };
      }

      if (Date.now() - session.lastAudioStatsLogAt >= 10000) {
        session.lastAudioStatsLogAt = Date.now();
        const formatAudioStats = (statsItem) => statsItem
          ? `packets=${Number(statsItem.packetsReceived || 0)}, bytes=${Number(statsItem.bytesReceived || 0)}, samples=${Number(statsItem.totalSamplesReceived || 0)}, level=${Number.isFinite(statsItem.audioLevel) ? statsItem.audioLevel.toFixed(3) : "n/a"}`
          : "no inbound audio RTP report";
        addLog(`Direct Tuya audio RTP: ${formatAudioStats(directAudio)}.`, "info", session.camera.name);

        if (session.audioPc) {
          try {
            const relayStats = await session.audioPc.getStats();
            const relayAudio = [...relayStats.values()].find((item) =>
              item.type === "inbound-rtp" && (item.kind === "audio" || item.mediaType === "audio"));
            addLog(`Opus relay audio RTP: ${formatAudioStats(relayAudio)}.`, "info", session.camera.name);
          } catch (error) {
            addLog(`Opus relay stats unavailable (${error?.name || "stats_error"}).`, "warn", session.camera.name);
          }
        }
      }
    } catch (error) {
      addLog(`WebRTC stats unavailable: ${error.name || "stats_error"}.`, "warn", session.camera.name);
    }
  }, 3000);
}

async function logHdProbeEndSummary(session) {
  const pc = session.pc;
  let inboundVideo = null;
  if (pc?.getStats) {
    try {
      const report = await Promise.race([
        pc.getStats(),
        new Promise((resolve) => setTimeout(() => resolve(null), 300)),
      ]);
      report?.forEach?.((item) => {
        if (item.type !== "inbound-rtp" || (item.kind || item.mediaType) !== "video") return;
        inboundVideo = {
          codec: item.codecId && typeof report.get === "function"
            ? report.get(item.codecId)?.mimeType || "unknown"
            : "unknown",
          packetsReceived: Number(item.packetsReceived) || 0,
          bytesReceived: Number(item.bytesReceived) || 0,
          framesReceived: Number(item.framesReceived) || 0,
          framesDecoded: Number(item.framesDecoded) || 0,
          framesDropped: Number(item.framesDropped) || 0,
          width: Number(item.frameWidth) || 0,
          height: Number(item.frameHeight) || 0,
        };
      });
    } catch { /* Keep the channel and element counters if getStats is unavailable. */ }
  }
  const video = session.video;
  if (session.nativeHdTrackTest) {
    const nativeSummary = {
      mode: "main-h265-native-track-test",
      sig: pc?.signalingState || "unavailable",
      ice: pc?.iceConnectionState || "unavailable",
      pc: pc?.connectionState || "unavailable",
      tracks: [...new Set(session.remoteTrackKinds || [])],
      dc: session.tuyaDataChannel?.readyState || "unavailable",
      dcVideoPackets: session.dataChannelVideoPacketCount || 0,
      dcVideoBytes: session.dataChannelVideoBytes || 0,
      dcError: session.dataChannelErrorSeen === true,
      rtp: inboundVideo ? {
        codec: inboundVideo.codec,
        p: inboundVideo.packetsReceived,
        b: inboundVideo.bytesReceived,
        fr: inboundVideo.framesReceived,
        dec: inboundVideo.framesDecoded,
        drop: inboundVideo.framesDropped,
        w: inboundVideo.width,
        h: inboundVideo.height,
      } : null,
      el: video ? {
        paused: video.paused === true,
        rs: Number(video.readyState) || 0,
        ns: Number(video.networkState) || 0,
        t: Math.round((Number(video.currentTime) || 0) * 10) / 10,
        w: Number(video.videoWidth) || 0,
        h: Number(video.videoHeight) || 0,
        error: Number(video.error?.code) || 0,
      } : null,
    };
    session.hdProbeFinalStats = nativeSummary;
    addLog(`Native HD track test final stats: ${JSON.stringify(nativeSummary)}.`, "info", session.camera.name);
    return;
  }
  const summary = {
    sig: pc?.signalingState || "unavailable",
    ice: pc?.iceConnectionState || "unavailable",
    pc: pc?.connectionState || "unavailable",
    dc: session.tuyaDataChannel?.readyState || "unavailable",
    err: session.dataChannelErrorSeen === true,
    closed: session.dataChannelCloseSeen === true,
    route: session.dataChannelRoute || { videoSsrcPresent: false, audioSsrcPresent: false },
    binP: session.dataChannelBinaryPacketCount || 0,
    binB: session.dataChannelBinaryBytes || 0,
    rtpP: session.dataChannelRtpPacketCount || 0,
    unmappedP: session.dataChannelUnmappedRtpPacketCount || 0,
    nonRtpP: session.dataChannelNonRtpPacketCount || 0,
    otherRtpP: session.dataChannelOtherRtpPacketCount || 0,
    rtpGroups: Object.values(session.dataChannelRtpGroups || {}).slice(0, 4).map((group) =>
      `${group.role[0]}${group.payloadType}@${group.ssrc}:${group.packets}/${group.bytes}`),
    rtpGroupsOmitted: Math.max(0, Object.keys(session.dataChannelRtpGroups || {}).length - 4),
    vidP: session.dataChannelVideoPacketCount || 0,
    vidB: session.dataChannelVideoBytes || 0,
    audP: session.dataChannelAudioPacketCount || 0,
    rtp: inboundVideo ? {
      p: inboundVideo.packetsReceived,
      b: inboundVideo.bytesReceived,
      fr: inboundVideo.framesReceived,
      dec: inboundVideo.framesDecoded,
      drop: inboundVideo.framesDropped,
      w: inboundVideo.width,
      h: inboundVideo.height,
    } : null,
    el: video ? {
      paused: video.paused === true,
      rs: Number(video.readyState) || 0,
      ns: Number(video.networkState) || 0,
      t: Math.round((Number(video.currentTime) || 0) * 10) / 10,
      w: Number(video.videoWidth) || 0,
      h: Number(video.videoHeight) || 0,
      error: Number(video.error?.code) || 0,
    } : null,
  };
  session.hdProbeFinalStats = summary;
  addLog(`HD probe final stats: ${JSON.stringify(summary)}.`, "info", session.camera.name);
  const nalCounts = session.dataChannelHevcNalCounts || {};
  addLog(`HD H.265 payload detail: ${JSON.stringify({
    vps: nalCounts[32] || 0,
    sps: nalCounts[33] || 0,
    pps: nalCounts[34] || 0,
    irap: (nalCounts[16] || 0) + (nalCounts[17] || 0) + (nalCounts[18] || 0) + (nalCounts[19] || 0) + (nalCounts[20] || 0) + (nalCounts[21] || 0),
    fu: session.dataChannelHevcFragmentPacketCount || 0,
    agg: session.dataChannelHevcAggregationPacketCount || 0,
    mark: session.dataChannelHevcMarkerCount || 0,
    accessUnits: session.dataChannelHevcAccessUnitCount || 0,
  })}.`, "info", session.camera.name);
  if (session.hdMseRenderer) {
    addLog(`HD H.265 MediaSource stats: ${JSON.stringify(compactHdMseSnapshot(session.hdMseRenderer.snapshot()))}.`, "info", session.camera.name);
  }
}

async function stopSession(session, sendEnd = true) {
  if (!session) return;
  clearInterval(session.statsTimer);
  if (session.hdProbe) await logHdProbeEndSummary(session);
  session.hdMseRenderer?.stop();
  if (session.pc) {
    try { session.pc.close(); } catch { /* best effort */ }
    session.pc = null;
  }
  if (session.audioPc) {
    try { session.audioPc.close(); } catch { /* best effort */ }
    session.audioPc = null;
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
  if (sendEnd && session.audioTicket && session.audioGatewayUrl && session.audioStreamId) {
    const ended = await closeAudioRelay(session);
    addLog(ended ? "Audio relay session closed." : "Audio relay close confirmation unavailable; gateway timeout cleanup will stop it.", ended ? "info" : "warn", session.camera.name);
  }
}

async function stopAllSessions(sendEnd = true) {
  const sessions = [...state.sessions.values()];
  await Promise.all(sessions.map((session) => stopSession(session, sendEnd)));
  if (sessions.length) addLog("All camera streams stopped.");
}

function isVisible(node) {
  return Boolean(node && !node.hidden && node.getClientRects().length);
}

function restoreFocus() {
  const target = state.returnFocusTarget;
  state.returnFocusTarget = null;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!el("settings-backdrop").hidden || !el("errors-panel").hidden) return;
    if (target?.isConnected && !target.disabled && !target.closest("[hidden]")) {
      target.focus({ preventScroll: true });
    } else if (state.activeView === "player") {
      el("back-button").focus({ preventScroll: true });
    } else if (debugMode && !el("live-errors").hidden) {
      el("live-errors").focus({ preventScroll: true });
    } else {
      el("open-settings").focus({ preventScroll: true });
    }
  }));
}

function showSettings() {
  state.returnFocusTarget = document.activeElement;
  el("settings-backdrop").hidden = false;
  applyPreferences();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!el("settings-backdrop").hidden) el("developer-mode").focus({ preventScroll: true });
  }));
}

function hideSettings() {
  el("settings-backdrop").hidden = true;
  restoreFocus();
}

function showLiveErrors() {
  state.returnFocusTarget = document.activeElement;
  renderErrorLog();
  el("errors-panel").hidden = false;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (el("errors-panel").hidden) return;
    const list = el("error-log");
    list.scrollTop = list.scrollHeight;
    el("close-errors").focus({ preventScroll: true });
  }));
}

function hideLiveErrors() {
  el("errors-panel").hidden = true;
  restoreFocus();
}

async function saveReport() {
  const button = el("save-log");
  button.disabled = true;
  const report = {
    reportId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`,
    product: "Realme Camera Bridge TV app",
    createdAt: new Date().toISOString(),
    userAgent: navigator.userAgent,
    bridgeHost: new URL(state.baseUrl).host,
    cameraStatuses: state.cameras.map((camera) => ({
      name: displayCameraName(camera), online: typeof camera.online === "boolean" ? camera.online : null,
    })),
    activeCameras: [...state.sessions.values()].map((session) => ({
      name: displayCameraName(session.camera),
      signalingState: session.pc?.signalingState || null,
      iceConnectionState: session.pc?.iceConnectionState || null,
      connectionState: session.pc?.connectionState || null,
      hdProbe: session.hdProbe,
      hdPlaybackCapabilities: session.hdPlaybackCapabilities,
      hdMse: session.hdMseRenderer?.snapshot() || null,
      dataChannelState: session.tuyaDataChannel?.readyState || null,
      dataChannelBinaryPacketCount: session.dataChannelBinaryPacketCount,
      dataChannelBinaryBytes: session.dataChannelBinaryBytes,
      dataChannelRoute: session.dataChannelRoute,
      dataChannelRtpPacketCount: session.dataChannelRtpPacketCount,
      dataChannelUnmappedRtpPacketCount: session.dataChannelUnmappedRtpPacketCount,
      dataChannelNonRtpPacketCount: session.dataChannelNonRtpPacketCount,
      dataChannelOtherRtpPacketCount: session.dataChannelOtherRtpPacketCount,
      dataChannelRtpGroups: Object.values(session.dataChannelRtpGroups || {}),
      dataChannelVideoPacketCount: session.dataChannelVideoPacketCount,
      dataChannelVideoBytes: session.dataChannelVideoBytes,
      dataChannelAudioPacketCount: session.dataChannelAudioPacketCount,
      dataChannelErrorSeen: session.dataChannelErrorSeen,
      dataChannelCloseSeen: session.dataChannelCloseSeen,
    })),
    logs: state.logs.map(({ time, message, level, cameraName }) => ({
      time: time.toISOString(), message, level, camera: cameraName ? displayCameraName({ name: cameraName }) : null,
    })),
  };
  el("error-log").textContent = "Sending the diagnostic report to the bridge…";
  try {
    await api("/tv/api/report", { method: "POST", body: { report } });
    addLog("Diagnostic report accepted by the bridge.");
    el("error-log").textContent = "Report sent to the bridge successfully.";
    showToast("Report sent to the bridge.");
  } catch (error) {
    addLog(`Diagnostic report send failed: ${error.code || "network_error"}.`, "error");
    el("error-log").textContent = `Could not send the report: ${error.code || "network_error"}. Pair with the bridge and retry.`;
    showToast("Report send failed. Check the bridge connection.", true);
  } finally {
    button.disabled = false;
  }
}

function visibleFocusable() {
  let root = dashboard;
  if (!el("settings-backdrop").hidden) root = el("settings-backdrop");
  else if (!el("errors-panel").hidden) root = el("errors-panel");
  else if (state.activeView === "player") {
    root = el("player-grid").querySelector(".preview-pane.is-fullscreen") || playerScreen;
  }
  return [...root.querySelectorAll("button,input,[tabindex='0']")]
    .filter((node) => !node.disabled && isVisible(node));
}

function focusTvNode(node) {
  if (!node || node.disabled || !isVisible(node)) return false;
  node.focus({ preventScroll: true });
  return true;
}

function moveFocusByDirection(direction) {
  const controls = visibleFocusable();
  if (!controls.length) return;
  const current = document.activeElement;
  if (!controls.includes(current)) {
    const initial = (direction === "down" || direction === "right") ? controls[0] : controls[controls.length - 1];
    initial.focus({ preventScroll: true });
    return;
  }
  const source = current.getBoundingClientRect();
  const sourceX = source.left + source.width / 2;
  const sourceY = source.top + source.height / 2;
  const vertical = direction === "up" || direction === "down";
  const candidates = controls.filter((node) => node !== current).map((node) => {
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const primary = vertical ? y - sourceY : x - sourceX;
    const cross = vertical ? Math.abs(x - sourceX) : Math.abs(y - sourceY);
    const isAhead = direction === "down" || direction === "right" ? primary > 1 : primary < -1;
    const sameLane = vertical
      ? rect.right >= source.left && rect.left <= source.right
      : rect.bottom >= source.top && rect.top <= source.bottom;
    return { node, rect, primary: Math.abs(primary), cross, isAhead, sameLane };
  });
  const forward = candidates.filter((candidate) => candidate.isAhead);
  const laneForward = forward.filter((candidate) => candidate.sameLane);
  const rankedForward = (laneForward.length ? laneForward : forward)
    .sort((a, b) => laneForward.length
      ? a.primary - b.primary
      : (a.primary + a.cross * 3) - (b.primary + b.cross * 3));
  if (rankedForward.length) {
    rankedForward[0].node.focus({ preventScroll: true });
    return;
  }
  const oppositeEdge = candidates.filter((candidate) => !candidate.isAhead)
    .sort((a, b) => vertical
      ? direction === "down" ? a.rect.top - b.rect.top : b.rect.bottom - a.rect.bottom
      : direction === "right" ? a.rect.left - b.rect.left : b.rect.right - a.rect.right);
  if (oppositeEdge.length) oppositeEdge[0].node.focus({ preventScroll: true });
}

function normalizeRemoteKey(event) {
  const known = { 13: "Enter", 27: "Escape", 37: "ArrowLeft", 38: "ArrowUp", 39: "ArrowRight", 40: "ArrowDown", 10009: "Back", 65385: "ImeCancel", 10252: "MediaPlayPause" };
  if (known[event.keyCode]) return known[event.keyCode];
  const aliases = { Left: "ArrowLeft", Right: "ArrowRight", Up: "ArrowUp", Down: "ArrowDown", OK: "Enter", Select: "Enter", Cancel: "ImeCancel" };
  return aliases[event.key] || event.key || "";
}

function onBack() {
  if (!el("settings-backdrop").hidden) { hideSettings(); return; }
  if (!el("errors-panel").hidden) { hideLiveErrors(); return; }
  const active = document.activeElement;
  if (active instanceof HTMLInputElement && !active.readOnly) {
    deactivateTextField(active);
    active.blur();
    return;
  }
  if (state.activeView === "player") {
    if (exitFullscreenFeed()) return;
    void stopAllSessions(true);
    playerScreen.classList.remove("is-open");
    playerScreen.setAttribute("aria-hidden", "true");
    dashboard.classList.remove("is-hidden");
    state.activeView = "dashboard";
    const card = state.currentPlayerView === "multi" ? el("home-cctv-tile") : el(`${state.currentPlayerView}-card`);
    focusTvNode(card || el("door-card"));
  }
}

function activateTextField(input) {
  if (!input.readOnly) return;
  input.readOnly = false;
  input.dataset.editing = "true";
  input.dataset.preserveEditOnBlur = "true";
  input.blur();
  input.focus();
  delete input.dataset.preserveEditOnBlur;
  if (typeof input.setSelectionRange === "function") {
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }
}

function deactivateTextField(input) {
  if (input?.dataset.editing === "true") {
    input.readOnly = true;
    delete input.dataset.editing;
  }
}

el("connection-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  const pin = String(form.get("pin") || "").trim();
  if (!pin) {
    el("pair-error").textContent = "Enter the one-time pairing code, then select Submit.";
    el("pairing-code").focus();
    return;
  }
  const submitButton = event.currentTarget.querySelector('[type="submit"]');
  submitButton.disabled = true;
  try {
    state.baseUrl = normalizeBridgeUrl(form.get("bridgeUrl"));
    localStorage.setItem(URL_KEY, state.baseUrl);
    el("pair-error").textContent = "Pairing…";
    const result = await api("/tv/api/pair", { method: "POST", body: { pin }, auth: false });
    if (typeof result.access_token !== "string") throw new BridgeError("pair_response_invalid", 502);
    state.token = result.access_token;
    localStorage.setItem(TOKEN_KEY, state.token);
    addLog("TV paired with the bridge.");
    showDashboard();
  } catch (error) {
    const message = error instanceof TypeError ? "Enter a valid HTTPS bridge URL." : describeError(error);
    el("pair-error").textContent = message;
    addLog(`Pairing failed: ${error.code || error.name || "request_error"}.`, "error");
  } finally {
    el("pairing-code").value = "";
    deactivateTextField(el("pairing-code"));
    submitButton.disabled = false;
  }
});

[el("bridge-url"), el("pairing-code")].forEach((input) => {
  input.addEventListener("click", () => activateTextField(input));
  input.addEventListener("focusout", () => {
    if (input.dataset.preserveEditOnBlur !== "true") deactivateTextField(input);
  });
  input.addEventListener("keydown", (event) => {
    const key = normalizeRemoteKey(event);
    if (key === "Enter" && input.readOnly) {
      event.preventDefault();
      event.stopPropagation();
      activateTextField(input);
    } else if (key === "Enter" && input.id === "bridge-url" && !input.readOnly) {
      event.preventDefault();
      deactivateTextField(input);
      input.blur();
    } else if (["Escape", "Back", "ImeCancel"].includes(key) && !input.readOnly) {
      event.preventDefault();
      event.stopPropagation();
      deactivateTextField(input);
      input.blur();
    }
  });
});

el("pair-refresh").addEventListener("click", async () => {
  try {
    state.baseUrl = normalizeBridgeUrl(el("bridge-url").value);
    localStorage.setItem(URL_KEY, state.baseUrl);
    el("pair-error").textContent = "Checking bridge…";
    await refreshCameras({ notify: true });
  } catch (error) {
    el("pair-error").textContent = describeError(error);
    addLog(`Bridge health check failed: ${error.code || "request_error"}.`, "error");
  }
});

el("door-card").addEventListener("click", () => openCameraView("door"));
el("gate-card").addEventListener("click", () => openCameraView("gate"));
el("home-cctv-tile").addEventListener("click", () => openCameraView("multi"));
playerViewTabs.forEach((tab) => tab.addEventListener("click", () => openCameraView(tab.dataset.playerView)));

el("open-settings").addEventListener("click", showSettings);
el("close-settings").addEventListener("click", hideSettings);
el("settings-backdrop").addEventListener("click", (event) => {
  if (event.target === el("settings-backdrop")) hideSettings();
});
el("developer-mode").addEventListener("click", () => {
  developerMode = !developerMode;
  localStorage.setItem(DEVELOPER_MODE_KEY, String(developerMode));
  applyPreferences();
  if (developerMode) {
    el("bridge-url").value = state.baseUrl;
    showToast("Bridge and pairing controls are visible.");
  }
});
el("debug-mode").addEventListener("click", () => {
  debugMode = !debugMode;
  localStorage.setItem(DEBUG_MODE_KEY, String(debugMode));
  applyPreferences();
});
el("hd-probe-mode").addEventListener("click", () => {
  hdProbe = !hdProbe;
  localStorage.setItem(HD_PROBE_KEY, String(hdProbe));
  if (!hdProbe && nativeHdTrackTest) {
    nativeHdTrackTest = false;
    localStorage.setItem(NATIVE_HD_TRACK_KEY, "false");
  }
  applyPreferences();
  showToast(hdProbe
    ? "HD H.265 playback enabled for single-camera views."
    : "HD H.265 playback disabled; normal stream remains selected.");
});
el("native-hd-track-mode").addEventListener("click", () => {
  if (!hdProbe) return;
  nativeHdTrackTest = !nativeHdTrackTest;
  localStorage.setItem(NATIVE_HD_TRACK_KEY, String(nativeHdTrackTest));
  applyPreferences();
  showToast(nativeHdTrackTest
    ? "Native H.265 track test enabled for the next single-camera view."
    : "Using Tuya’s H.265 MediaSource route for the next single-camera view.");
});

el("live-errors").addEventListener("click", showLiveErrors);
el("close-errors").addEventListener("click", hideLiveErrors);
el("errors-panel").addEventListener("click", (event) => {
  if (event.target === el("errors-panel")) hideLiveErrors();
});
el("save-log").addEventListener("click", saveReport);
el("clear-log").addEventListener("click", () => {
  state.logs = [];
  renderErrorLog();
  showToast("Session report cleared.");
});
el("back-button").addEventListener("click", onBack);

// Dialogs and player use the same four-way focus model; tab navigation is kept explicit.
document.body.addEventListener("keydown", (event) => {
  const key = normalizeRemoteKey(event);
  const active = document.activeElement;
  const editing = active instanceof HTMLElement && active.matches("input:not([readonly]),textarea,[contenteditable='true']");
  if (editing && ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) return;
  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(key)) {
    if (state.activeView === "dashboard" &&
        el("settings-backdrop").hidden && el("errors-panel").hidden &&
        active.classList.contains("camera-card") &&
        (key === "ArrowUp" || key === "ArrowDown")) {
      const cardIndex = cameraCards.indexOf(active);
      const nextCard = cameraCards[cardIndex + (key === "ArrowDown" ? 1 : -1)];
      if (nextCard) {
        nextCard.focus({ preventScroll: true });
        event.preventDefault();
        return;
      }
    }
    if (state.activeView === "player" && active.classList.contains("player-view-tab") && ["ArrowLeft", "ArrowRight"].includes(key)) {
      const currentIndex = playerViewTabs.indexOf(active);
      const nextIndex = currentIndex + (key === "ArrowRight" ? 1 : -1);
      if (nextIndex >= playerViewTabs.length) el("back-button").focus();
      else if (nextIndex >= 0) playerViewTabs[nextIndex].focus();
      event.preventDefault();
      return;
    }
    if (state.activeView === "player" && active === el("back-button") && key === "ArrowLeft") {
      playerViewTabs[playerViewTabs.length - 1]?.focus();
      event.preventDefault();
      return;
    }
    moveFocusByDirection({ ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" }[key]);
    event.preventDefault();
    return;
  }
  if (["Escape", "Back", "Backspace", "ImeCancel"].includes(key)) {
    onBack();
    event.preventDefault();
    return;
  }
  if (key === "MediaPlayPause" && state.sessions.size) {
    const main = el("player-grid").querySelector("video");
    if (main) (main.paused ? main.play() : Promise.resolve(main.pause())).catch(() => {});
    event.preventDefault();
  }
});

// Mouse and air-mouse navigation stay available alongside the remote.
document.body.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse") return;
  const control = event.target.closest("button,input");
  if (control && !control.disabled) control.focus();
});

document.addEventListener("fullscreenchange", () => {
  const pane = el("player-grid").querySelector(".preview-pane.is-fullscreen");
  if (pane && document.fullscreenElement !== pane) {
    pane.classList.remove("is-fullscreen");
    const button = pane.querySelector('[data-player-action="fullscreen"]');
    if (button) updateFullscreenButton(button, button.dataset.cameraLabel, false);
  }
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

applyPreferences();
compatibilityCheck();
if (state.token) showDashboard();
else showPairScreen();

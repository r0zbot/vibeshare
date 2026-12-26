import { PeerLink, auth, linkedController, receiveEvents, reconnect, request, signalingPost } from "./rtc.js";
import { createAudioMixer } from "./audio.js";
import { monitorVideo } from "./video-stats.js";

const element = (id) => document.getElementById(id);
const noVideoCap = -1;
const idealCaptureFrameRate = 60;
const resolutionWidths = { 480: 854, 720: 1280, 1080: 1920, 1440: 2560, 2160: 3840 };
const defaultResolution = "source";
const degradationPreferences = { motion: "maintain-framerate", detail: "maintain-resolution" };
const defaultVideoMode = "motion";
const senderUpdates = new WeakMap();
const captureSources = {
  screen: {
    method: "getDisplayMedia",
    label: "Screen",
    prompt: "Choose a screen",
    denied: "Screen sharing was canceled or permission was denied.",
  },
  camera: {
    method: "getUserMedia",
    label: "Camera",
    prompt: "Opening camera",
    denied: "Allow camera access to share video.",
  },
};
const watchPath = window.location.pathname.match(/^\/watch\/([^/]+)$/);
const roomIDPattern = /^[A-Za-z0-9_-]{24}$/;
const namePattern = /^[a-z0-9]([a-z0-9-]{0,21}[a-z0-9])?$/;
const presenterKey = "vibeshare.presenter";
const resolutionKey = "vibeshare.resolution";
const videoModeKey = "vibeshare.videoMode";
const cameraKey = "vibeshare.camera";
const frameRateKey = "vibeshare.frameRate";
const bitrateKey = "vibeshare.bitrateMbps";
const microphoneKey = "vibeshare.microphone";
const shareMicrophoneKey = "vibeshare.shareMicrophone";
const audioLevelsKey = "vibeshare.audioLevels";
const micNoiseKey = "vibeshare.micNoise";
const microphoneConstraints = { echoCancellation: true, noiseSuppression: false };
const obsEnabled = document.body.dataset.obs === "true";
const copyTimers = new WeakMap();
let host;
let watch;
let presenterRoom;
let obsBusy = false;
let preferredResolution = defaultResolution;
let preferredVideoMode = defaultVideoMode;
let cameraListVersion = 0;
let listingCameras = false;
let preferredCamera = "";
let preferredFrameRate;
let preferredBitrate;
let microphoneChoice = "default";
let loadingMicrophones = false;
let pendingStop;

function readState(key, storage = "sessionStorage") {
  try {
    return JSON.parse(window[storage].getItem(key));
  } catch {
    return null;
  }
}

function writeState(key, value, storage = "sessionStorage") {
  try {
    if (value === null) window[storage].removeItem(key);
    else window[storage].setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function readBrowserState(key) {
  return readState(key, "localStorage") ?? readState(key);
}

function writeBrowserState(key, value) {
  const persisted = writeState(key, value, "localStorage");
  writeState(key, persisted ? null : value);
}

function savedPresenter() {
  const room = readBrowserState(presenterKey);
  if (room && typeof room.id === "string" && roomIDPattern.test(room.id)
      && (!room.name || (typeof room.name === "string" && namePattern.test(room.name)))
      && typeof room.token === "string" && /^[A-Za-z0-9_-]{43}$/.test(room.token)
      && (room.source === "obs" || Object.hasOwn(captureSources, room.source))) return room;
  return null;
}

function rememberPresenter(room) {
  presenterRoom = room;
  writeBrowserState(presenterKey, room);
}

function selectSettingsTab(selected) {
  for (const tab of document.querySelectorAll(".settings-tabs [role=tab]")) {
    const active = tab === selected;
    tab.setAttribute("aria-selected", String(active));
    tab.tabIndex = active ? 0 : -1;
    element(tab.getAttribute("aria-controls")).hidden = !active;
  }
}

function setupSettingsTabs() {
  const tabs = Array.from(document.querySelectorAll(".settings-tabs [role=tab]"));
  for (const [index, tab] of tabs.entries()) {
    tab.addEventListener("click", () => selectSettingsTab(tab));
    tab.addEventListener("keydown", (event) => {
      let next;
      switch (event.key) {
        case "ArrowLeft": next = tabs[(index + tabs.length - 1) % tabs.length]; break;
        case "ArrowRight": next = tabs[(index + 1) % tabs.length]; break;
        case "Home": next = tabs[0]; break;
        case "End": next = tabs.at(-1); break;
        default: return;
      }
      event.preventDefault();
      selectSettingsTab(next);
      next.focus();
    });
  }
}

function updateAudioOptions() {
  const mixer = element("use-mixer").checked;
  element("mixer-settings").hidden = !mixer;
  element("mixer-hint").textContent = host
    ? "Restart sharing to change the mixer or select another microphone."
    : "Adjust volume, choose a microphone or enable noise suppression.";
  const microphoneEnabled = mixer ? element("share-microphone").checked : element("include-audio").checked;
  const hint = element("microphone-hint");
  hint.hidden = Boolean(host) || !microphoneEnabled;
  hint.textContent = mixer
    ? "Your microphone stays on when you switch between screen and camera."
    : "Camera shares use your default mic. Enable the mixer to choose a different mic or share video only.";
}

function restoreAudioChoice() {
  const option = element("include-audio");
  option.checked = typeof presenterRoom?.includeAudio === "boolean" ? presenterRoom.includeAudio : option.defaultChecked;
  updateAudioOptions();
}

function cameraMessage(message = "") {
  const notice = element("camera-error");
  notice.textContent = message;
  notice.hidden = !message;
}

function showCameraAccessButton(show) {
  element("list-cameras").hidden = !show;
  element("camera-hint").hidden = !show;
}

function setCameraPickerOpen(open) {
  element("camera-picker").setAttribute("aria-expanded", String(open));
  element("camera-field").hidden = !open;
}

async function refreshCameras() {
  const version = ++cameraListVersion;
  const devices = await navigator.mediaDevices.enumerateDevices().catch(() => []);
  if (version !== cameraListVersion) return;
  const cameras = devices.filter((device) => device.kind === "videoinput" && device.deviceId);
  const list = element("camera-devices");
  list.replaceChildren();
  function addCamera(label, id, disabled = false) {
    const option = document.createElement("button");
    option.type = "button";
    option.textContent = label;
    option.disabled = disabled;
    option.setAttribute("aria-pressed", String(id === preferredCamera));
    option.addEventListener("click", () => changeCamera(id));
    list.append(option);
  }
  addCamera("Default camera", "");
  cameras.forEach(({ deviceId, label }, index) => {
    addCamera(label || "Camera " + (index + 1), deviceId);
  });
  const named = cameras.some((camera) => camera.label);
  if (preferredCamera && !cameras.some((camera) => camera.deviceId === preferredCamera)) {
    // Never silently broadcast a different camera if the saved device disappears.
    addCamera(named ? "Camera unavailable" : "Saved camera", preferredCamera, true);
  }
  showCameraAccessButton(!named);
  if (named && !host) cameraMessage();
  return cameras.length;
}

function setCameraButtonsDisabled(disabled) {
  element("list-cameras").disabled = disabled;
  element("start-camera").disabled = disabled;
  element("camera-picker").disabled = disabled;
}

async function listCameras() {
  listingCameras = true;
  setCameraButtonsDisabled(true);
  cameraMessage();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    // Some browsers only expose device names while capture is active.
    if (await refreshCameras() === 0) {
      cameraMessage("This browser only offers the default camera.");
    }
  } catch (error) {
    cameraMessage(error.name === "NotAllowedError"
      ? "Allow camera access to see your webcams."
      : "Couldn’t open the camera. Check that it’s connected and available.");
  } finally {
    for (const track of stream?.getTracks() ?? []) track.stop();
    listingCameras = false;
    setCameraButtonsDisabled(Boolean(host || obsBusy));
    if (host?.track) updateSourceControls(host);
  }
}

function setupCameraPicker() {
  const devices = navigator.mediaDevices;
  if (!devices?.getUserMedia || !devices.enumerateDevices) return;
  const saved = readBrowserState(cameraKey);
  if (typeof saved === "string") preferredCamera = saved;
  const picker = element("camera-picker");
  const field = element("camera-field");
  picker.hidden = false;
  picker.addEventListener("click", () => setCameraPickerOpen(field.hidden));
  document.addEventListener("click", (event) => {
    if (!field.hidden && !picker.contains(event.target) && !field.contains(event.target)) setCameraPickerOpen(false);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || field.hidden) return;
    setCameraPickerOpen(false);
    picker.focus();
  });
  element("list-cameras").addEventListener("click", listCameras);
  devices.addEventListener("devicechange", refreshCameras);
  refreshCameras();
}

function setCaptureTrack(session, track) {
  session.track = track;
  track.contentHint = preferredVideoMode;
  track.addEventListener("ended", () => {
    if (host === session && session.track === track) stopSharing();
  });
}

function createBlackVideo() {
  // Keep sending black frames so viewers don't freeze on the last webcam image.
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 360;
  const context = canvas.getContext("2d");
  const paint = () => context.fillRect(0, 0, canvas.width, canvas.height);
  const track = canvas.captureStream(2).getVideoTracks()[0];
  paint();
  const timer = setInterval(paint, 500);
  return {
    track,
    stop() {
      clearInterval(timer);
      track.stop();
    },
  };
}

async function blankVideo(session) {
  // Cut capture before waiting for permission or opening another device.
  session.track.enabled = false;
  session.track.stop();
  try {
    session.blank ??= createBlackVideo();
    await replaceVideo(session, session.blank.track);
  } catch {
    if (host !== session) return;
    stopSharing();
    showHostMessage("Sharing stopped because the video couldn’t be blanked for everyone.");
  }
}

async function replaceVideo(session, next) {
  // New viewers use the new track immediately, even during publication.
  session.stream.removeTrack(session.track);
  session.stream.addTrack(next);
  setCaptureTrack(session, next);
  preview(session.stream, captureSources[session.sourceKey].label);

  const updates = [];
  for (const peer of session.peers.values()) {
    const sender = peer.videoSender;
    if (sender) {
      updates.push(sender.replaceTrack(next).catch((error) => {
        if (!peer.closed) throw error;
      }));
    }
  }
  const fallback = session.fallback;
  if (fallback) {
    updates.push(fallback.ready.then(async () => {
      if (session.fallback !== fallback) return;
      for (const publication of fallback.room.localParticipant.videoTrackPublications.values()) {
        await publication.track.replaceTrack(next);
      }
    }));
  }
  const results = await Promise.allSettled(updates);
  if (next.readyState === "ended" || results.some((result) => result.status === "rejected")) {
    throw new Error("Video switch failed");
  }
}

function changeCamera(cameraID) {
  const session = host;
  setCameraPickerOpen(false);
  element("camera-picker").focus();
  if (cameraID === preferredCamera && session?.sourceKey === "camera" && !session.blank) return;
  preferredCamera = cameraID;
  cameraMessage();
  writeBrowserState(cameraKey, cameraID || null);
  if (session?.track) switchSource("camera");
  else refreshCameras();
}

function updateSourceControls(session) {
  const camera = session.sourceKey === "camera";
  element("switch-actions").hidden = false;
  element("switch-screen").hidden = !camera && !session.blank;
  element("switch-camera").hidden = camera && !session.blank;
  element("switch-screen").disabled = Boolean(session.switching);
  element("switch-camera").disabled = Boolean(session.switching);
  element("camera-picker").disabled = Boolean(session.switching || listingCameras);
  element("list-cameras").disabled = Boolean(session.switching || listingCameras);
  setCaptureControlsDisabled(Boolean(session.switching));
}

async function captureSource(session, sourceKey, keepMic = false) {
  const screen = sourceKey === "screen";
  const cameraID = screen ? "" : session.cameraID;
  const options = {
    video: videoConstraints(preferredResolution, preferredFrameRate, sourceKey, cameraID),
    audio: screen ? session.includeAudio : !session.advancedAudio && !keepMic && session.includeAudio && microphoneConstraints,
  };
  if (screen) {
    options.selfBrowserSurface = "exclude";
    if (session.includeAudio) {
      options.systemAudio = "include";
      options.windowAudio = "window";
    }
  }
  return navigator.mediaDevices[captureSources[sourceKey].method](options);
}

async function replaceAudio(session, track) {
  if (session.mixer) {
    session.applicationTrack?.stop();
    session.applicationTrack = track;
    session.mixer.setApplication(track);
    updateAudioLevels();
    track = track || session.hasMicrophone ? session.mixer.track : undefined;
  }
  if (session.stream.getAudioTracks()[0] === track) return;
  for (const old of session.stream.getAudioTracks()) {
    if (old !== session.mixer?.track) old.stop();
    session.stream.removeTrack(old);
  }
  if (track) session.stream.addTrack(track);
  const updates = [];
  for (const peer of session.peers.values()) {
    if (peer.audioSender) {
      updates.push(peer.audioSender.replaceTrack(track ?? null).catch((error) => {
        if (!peer.closed) throw error;
      }));
    }
  }
  const fallback = session.fallback;
  if (fallback) {
    updates.push(fallback.ready.then(() => {
      if (session.fallback === fallback) return fallback.replaceAudio(track, session.sourceKey);
    }));
  }
  const results = await Promise.allSettled(updates);
  if (results.some((result) => result.status === "rejected")) throw new Error("Audio switch failed");
}

async function switchSource(sourceKey) {
  const session = host;
  if (!session?.track || session.switching) return;
  const camera = sourceKey === "camera";
  const keepMic = !session.mixer && (session.hasMicrophone ||
    (camera && session.sourceKey === "camera" && session.stream.getAudioTracks().length > 0));
  session.switching = true;
  setCameraPickerOpen(false);
  if (camera) session.cameraID = preferredCamera;
  updateSourceControls(session);
  cameraMessage();
  showHostMessage("");
  let stream;
  try {
    const blanking = session.blank ? undefined : blankVideo(session);
    const silence = keepMic ? undefined : replaceAudio(session);
    // The browser requires the screen picker to open in the click handler.
    const capture = captureSource(session, sourceKey, keepMic)
      .then((captured) => {
        if (host !== session) captured.getTracks().forEach((track) => track.stop());
        return captured;
      });
    const results = await Promise.allSettled([blanking, silence, capture]);
    stream = results[2].value;
    if (host !== session) return;
    if (results.some((result) => result.status === "rejected")) throw new Error("Capture failed");
    session.sourceKey = sourceKey;
    const audio = stream.getAudioTracks()[0];
    if (keepMic) audio?.stop();
    else await replaceAudio(session, audio);
    if (host !== session) return;
    await replaceVideo(session, stream.getVideoTracks()[0]);
    if (host !== session) return;
    session.blank.stop();
    session.blank = undefined;
    if (session.room) {
      session.room = { ...session.room, source: sourceKey };
      rememberPresenter(session.room);
    }
    if (session.includeAudio && (!camera || !session.advancedAudio) && !session.stream.getAudioTracks().length) {
      showHostMessage("This source is sharing video only.");
    }
  } catch {
    stream?.getTracks().forEach((track) => track.stop());
    if (host !== session) return;
    if (session.track !== session.blank.track) await blankVideo(session);
    if (!keepMic && host === session) await replaceAudio(session).catch(() => {});
    if (host === session) showHostMessage("Video off. Choose a screen or camera to resume.");
  } finally {
    if (host === session) {
      session.switching = false;
      updateSourceControls(session);
      if (navigator.mediaDevices.enumerateDevices) refreshCameras();
    }
  }
}

function selectedName() {
  if (presenterRoom) return presenterRoom.name || "";
  const input = element("custom-name");
  const name = input.value.trim().toLowerCase();
  if (name && !namePattern.test(name)) {
    selectSettingsTab(element("simple-tab"));
    showHostMessage("Use 1–23 letters, digits or hyphens. Start and end with a letter or digit.");
    input.focus();
    return null;
  }
  input.value = name;
  return name;
}

function roomHeaders(room) {
  const headers = auth(room.token);
  if (room.name) headers["X-VibeShare-Name"] = room.name;
  return headers;
}

async function createRoom(name, signal) {
  const headers = name ? { "X-VibeShare-Name": name } : {};
  const response = await request("/api/rooms", { method: "POST", headers, signal });
  return { ...await response.json(), name };
}

function updateAudioLevels(remember = false) {
  const levels = {};
  for (const input of ["application", "microphone"]) {
    const slider = element(input + "-level");
    slider.disabled = Boolean(host?.audioPrepared && !host.mixer)
      || (input === "microphone" && !element("share-microphone").checked);
    levels[input] = slider.valueAsNumber / 100;
    element(input + "-level-value").value = slider.value + "%";
  }
  host?.mixer?.setLevels(levels);
  if (remember) writeBrowserState(audioLevelsKey, levels);
}

function updateMicNoise(remember = false) {
  const session = host;
  const toggle = element("mic-noise");
  const slider = element("mic-noise-strength");
  const strength = slider.valueAsNumber / 100;
  toggle.disabled = !element("share-microphone").checked || Boolean(session?.audioPrepared && !session.hasMicrophone);
  slider.disabled = toggle.disabled || !toggle.checked;
  element("mic-noise-strength-value").value = slider.value + "%";
  if (remember) writeBrowserState(micNoiseKey, { enabled: toggle.checked, strength });

  const feedback = element("mic-noise-status");
  const report = (message) => {
    if (host !== session) return;
    feedback.textContent = message;
    feedback.hidden = !message;
  };
  const amount = session?.hasMicrophone && toggle.checked ? strength : 0;
  if (session?.mixer) session.mixer.setNoiseSuppression(amount, report);
  else report(amount ? "Noise suppression is unavailable in this browser." : "");
}

function showMicrophoneMessage(message) {
  const feedback = element("microphone-message");
  feedback.textContent = message;
  feedback.hidden = !message;
}

async function refreshMicrophones() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const select = element("microphone");
  const microphones = devices.filter(({ kind, deviceId }) =>
    kind === "audioinput" && deviceId && !["default", "communications"].includes(deviceId));
  for (const option of select.querySelectorAll("[data-device]")) option.remove();
  for (const [index, device] of microphones.entries()) {
    const option = new Option(device.label || "Microphone " + (index + 1), "device:" + device.deviceId);
    option.dataset.device = "";
    select.add(option);
  }
  if (microphoneChoice.startsWith("device:") && !Array.from(select.options).some(({ value }) => value === microphoneChoice)) {
    const option = new Option("Previously selected microphone", microphoneChoice);
    option.dataset.device = "";
    select.add(option);
  }
  select.value = microphoneChoice;
  element("show-microphones").hidden = microphones.some(({ label }) => label);
}

async function showMicrophones() {
  if (loadingMicrophones || host || !element("share-microphone").checked) return;
  loadingMicrophones = true;
  const button = element("show-microphones");
  button.disabled = true;
  showMicrophoneMessage("");
  let permissionStream;
  try {
    permissionStream = await navigator.mediaDevices.getUserMedia({ audio: microphoneConstraints });
    await refreshMicrophones();
  } catch {
    showMicrophoneMessage("Allow microphone access to list your devices.");
  } finally {
    permissionStream?.getTracks().forEach((track) => track.stop());
    loadingMicrophones = false;
    updateMicrophoneSelection();
  }
}

function presenterHeaders(session) {
  return { ...roomHeaders(session.room), "X-VibeShare-Presenter": session.presenterID };
}

function status(id, label, state = "") {
  const badge = element(id);
  badge.textContent = label;
  badge.dataset.state = state;
}

function showHostMessage(message) {
  element("host-message").textContent = message;
  element("host-message").hidden = !message;
}

function preview(stream, label) {
  const video = element("preview");
  video.srcObject = stream;
  video.hidden = !stream;
  element("preview-placeholder").hidden = Boolean(stream);
  element("viewers").hidden = !stream;
  showCaptureDetails(stream, label);
}

function showCaptureDetails(stream, label) {
  if (!stream) {
    element("preview-status").textContent = "Video preview";
    return;
  }
  const track = stream.getVideoTracks()[0];
  const blank = host?.blank?.track === track;
  const { width, height } = track.getSettings();
  const hasSize = !blank && width && height;
  element("capture-source").textContent = hasSize ? label + " · " : "";
  element("capture-details").textContent = blank ? "Video off" : hasSize ? width + " × " + height : label;
  element("capture-audio").textContent = stream.getAudioTracks().length ? " · With audio" : "";
}

function videoConstraints(resolution, frameRate, sourceKey, cameraID) {
  const constraints = {
    frameRate: frameRate === noVideoCap ? { ideal: idealCaptureFrameRate } : { ideal: frameRate, max: frameRate },
  };
  if (resolution !== "source") {
    const width = resolutionWidths[resolution];
    const height = Number(resolution);
    constraints.width = { ideal: width, max: width };
    constraints.height = { ideal: height, max: height };
    if (sourceKey === "camera") constraints.resizeMode = { ideal: "crop-and-scale" };
  }
  if (cameraID) constraints.deviceId = { exact: cameraID };
  return constraints;
}

function setCaptureControlsDisabled(disabled) {
  element("share-resolution").disabled = disabled;
  element("frame-rate").disabled = disabled;
}

async function changeCaptureSettings() {
  const resolutionInput = element("share-resolution");
  const frameRateInput = element("frame-rate");
  const resolution = resolutionInput.value;
  const frameRate = frameRateInput.valueAsNumber;
  const feedback = element("capture-error");
  const frameRateError = element("frame-rate-error");
  feedback.hidden = true;
  frameRateError.hidden = validVideoCap(frameRateInput, 1);
  if (!frameRateError.hidden) {
    frameRateInput.value = preferredFrameRate;
    return;
  }

  const session = host;
  if (session?.track && !session.blank) {
    setCaptureControlsDisabled(true);
    setCameraPickerOpen(false);
    element("camera-picker").disabled = true;
    element("switch-screen").disabled = true;
    element("switch-camera").disabled = true;
    try {
      await session.track.applyConstraints(videoConstraints(resolution, frameRate, session.sourceKey));
    } catch {
      if (host === session) {
        resolutionInput.value = preferredResolution;
        frameRateInput.value = preferredFrameRate;
        feedback.textContent = "This source couldn’t use that resolution or frame rate.";
        feedback.hidden = false;
      }
      return;
    } finally {
      if (host === session) {
        updateSourceControls(session);
      }
    }
    if (host !== session) return;
    showCaptureDetails(session.stream, captureSources[session.sourceKey].label);
  }
  preferredResolution = resolution;
  preferredFrameRate = frameRate;
  writeBrowserState(resolutionKey, resolution);
  writeBrowserState(frameRateKey, frameRate);
  updateVideoSenders(session);
}

function videoEncoding() {
  const encoding = {};
  if (preferredBitrate !== noVideoCap) encoding.maxBitrate = Math.round(preferredBitrate * 1_000_000);
  if (preferredFrameRate !== noVideoCap) encoding.maxFramerate = preferredFrameRate;
  return encoding;
}

function validVideoCap(input, minimum) {
  return input.validity.valid && (input.valueAsNumber === noVideoCap || input.valueAsNumber >= minimum);
}

function changeBitrate() {
  const input = element("video-bitrate");
  const feedback = element("bitrate-error");
  feedback.hidden = validVideoCap(input, 0.1);
  if (!feedback.hidden) {
    input.value = preferredBitrate;
    return;
  }
  preferredBitrate = input.valueAsNumber;
  writeBrowserState(bitrateKey, preferredBitrate);
  updateVideoSenders(host);
}

function restoreVideoCap(id, key, minimum) {
  const input = element(id);
  const saved = readBrowserState(key);
  if (typeof saved === "number") input.value = saved;
  if (!validVideoCap(input, minimum)) input.value = input.defaultValue;
  return input.valueAsNumber;
}

function updateVideoSender(sender) {
  // Serialize live changes with the settings applied during viewer setup.
  const previous = senderUpdates.get(sender) ?? Promise.resolve();
  const update = previous.then(() => {
    const parameters = sender.getParameters();
    const encoding = videoEncoding();
    for (const layer of parameters.encodings ?? []) {
      delete layer.maxBitrate;
      delete layer.maxFramerate;
      Object.assign(layer, encoding);
    }
    parameters.degradationPreference = degradationPreferences[preferredVideoMode];
    return sender.setParameters(parameters);
  }).catch(() => {
    // Some browsers reject sender updates or the sender may have closed.
  });
  senderUpdates.set(sender, update);
  return update;
}

function changeVideoMode() {
  preferredVideoMode = element("video-mode").value;
  writeBrowserState(videoModeKey, preferredVideoMode);
  const session = host;
  if (!session?.track) return;
  session.track.contentHint = preferredVideoMode;
  updateVideoSenders(session);
}

function updateVideoSenders(session) {
  if (!session?.track) return;
  for (const peer of session.peers.values()) {
    updateVideoSender(peer.videoSender);
  }
  updateFallbackSenders(session);
}

function updateMicrophoneSelection() {
  const toggle = element("share-microphone");
  element("microphone").disabled = toggle.disabled || !toggle.checked;
  element("show-microphones").disabled = toggle.disabled || !toggle.checked || loadingMicrophones;
}

function setShareActions({ hidden, disabled }) {
  element("share-actions").hidden = hidden;
  element("start-screen").disabled = disabled;
  setCameraButtonsDisabled(disabled || listingCameras);
  const live = Boolean(host?.track);
  element("switch-actions").hidden = !live;
  setCameraPickerOpen(false);
  element(live ? "switch-actions" : "camera-action").append(element("camera-picker"), element("camera-field"));
  if (live) updateSourceControls(host);
  element("start-obs").disabled = disabled;
  element("include-audio").disabled = disabled;
  element("use-mixer").disabled = disabled;
  updateAudioOptions();
  element("custom-name").disabled = disabled;
  element("share-microphone").disabled = disabled;
  updateMicrophoneSelection();
}

function viewerCount(session) {
  const direct = Array.from(session.peers.values()).filter(({ pc }) => pc.connectionState === "connected").length;
  const relayed = session.fallback?.room?.remoteParticipants.size ?? 0;
  const count = direct + relayed;
  element("viewers").textContent = count + (count === 1 ? " viewer" : " viewers");
}

function videoUploads(session) {
  const uploads = [];
  for (const peer of session.peers.values()) {
    if (peer.pc.connectionState === "connected" && peer.videoSender) {
      uploads.push({ label: "Direct " + (uploads.length + 1), endpoint: peer.videoSender });
    }
  }
  const publications = session.fallback?.room?.localParticipant.videoTrackPublications.values() ?? [];
  for (const publication of publications) {
    const sender = publication.track?.sender;
    if (sender) uploads.push({ label: "Relay", endpoint: sender });
  }
  return uploads;
}

function retryable(error) {
  return !error.status || error.status >= 500 || error.status === 408 || error.status === 429;
}

function showShareLink() {
  const copy = element("copy");
  clearTimeout(copyTimers.get(copy));
  const id = presenterRoom?.name || presenterRoom?.id;
  element("link-section").hidden = !id;
  element("name-field").hidden = Boolean(id);
  element("name-hint").hidden = Boolean(id);
  element("viewing-hint").hidden = !id;
  element("resume-hint").hidden = !id || Boolean(host);
  element("share-link").value = id ? new URL("/watch/" + id, window.location.origin).href : "";
  copy.disabled = !id;
  copy.textContent = "Copy";
}

function showOBSSettings(settings) {
  const active = Boolean(settings);
  element("obs-settings").hidden = !active;
  element("stop-obs").hidden = !active;
  element("session-settings").hidden = active;
  element("obs-server").value = settings?.server ?? "";
  element("obs-token").value = settings?.token ?? "";
  element("preview-message").textContent = active ? "Preview your stream in OBS" : "Your video will appear here";
  if (active) {
    setShareActions({ hidden: true, disabled: false });
    status("host-state", "OBS ready", "pending");
    element("preview-status").textContent = "OBS";
    element("new-link").hidden = true;
    showShareLink();
  }
}

function showPresenterIdle(message = "") {
  const paused = Boolean(presenterRoom);
  showOBSSettings(null);
  preview(null);
  status("host-state", paused ? "Paused" : "Idle");
  setShareActions({ hidden: false, disabled: false });
  cameraMessage();
  element("share-resolution").value = preferredResolution;
  element("frame-rate").value = preferredFrameRate;
  element("video-bitrate").value = preferredBitrate;
  setCaptureControlsDisabled(false);
  element("capture-error").hidden = true;
  element("frame-rate-error").hidden = true;
  element("bitrate-error").hidden = true;
  element("start-screen").textContent = presenterRoom?.source === "screen" ? "Resume screen share" : "Share screen";
  element("start-camera").textContent = presenterRoom?.source === "camera" ? "Resume camera share" : "Share camera";
  element("start-obs").hidden = !obsEnabled;
  element("resume-hint").textContent = presenterRoom?.name
    ? "Resume if this name is available. Anyone can claim it while you’re away."
    : "Choose a source to resume with the same viewing link.";
  element("new-link").hidden = !paused;
  element("stop").hidden = true;
  showShareLink();
  showHostMessage(message);
}

function disconnectPresenter(endRoom = false) {
  const session = host;
  host = undefined;
  session?.stopStats?.();
  if (!watchPath) {
    updateAudioLevels();
    updateMicNoise();
  }
  if (endRoom && session?.room) {
    const request = new AbortController();
    const deadline = setTimeout(() => request.abort(), 2000);
    pendingStop = fetch("/api/rooms/" + session.room.id, {
      method: "DELETE",
      headers: presenterHeaders(session),
      signal: request.signal,
      keepalive: true,
    }).catch(() => {}).finally(() => {
      clearTimeout(deadline);
      session.controller.abort();
    });
  } else {
    session?.controller.abort();
  }
  for (const peer of session?.peers.values() ?? []) peer.close();
  session?.blank?.stop();
  if (session) stopFallbackPublisher(session);
  for (const track of session?.stream?.getTracks() ?? []) track.stop();
  for (const track of session?.audioInputs ?? []) track.stop();
  session?.applicationTrack?.stop();
  session?.mixer?.close();
}

function stopSharing() {
  disconnectPresenter(true);
  showPresenterIdle();
}

function useNewLink() {
  if (host || obsBusy || presenterRoom?.obsActive) return;
  rememberPresenter(null);
  element("custom-name").value = "";
  restoreAudioChoice();
  showPresenterIdle();
}

async function startSharing(sourceKey) {
  if (host || obsBusy || presenterRoom?.obsActive) return;
  const name = selectedName();
  if (name === null) return;
  const source = captureSources[sourceKey];
  if (!window.isSecureContext) {
    showHostMessage("Sharing requires HTTPS or localhost.");
    return;
  }
  if (typeof navigator.mediaDevices?.[source.method] !== "function") {
    showHostMessage(source.label + " sharing is unavailable in this browser.");
    return;
  }
  if (!window.RTCPeerConnection) {
    showHostMessage("This browser does not support WebRTC.");
    return;
  }

  const includeAudio = element("include-audio").checked;
  const cameraID = preferredCamera;
  const advancedAudio = element("use-mixer").checked;
  const applicationAudio = sourceKey === "screen" && includeAudio;
  const microphone = advancedAudio && element("share-microphone").checked;
  const session = {
    controller: new AbortController(), peers: new Map(), room: presenterRoom,
    presenterID: crypto.randomUUID(), sourceKey, includeAudio, advancedAudio, name, cameraID,
    mixer: advancedAudio && (includeAudio || microphone) ? createAudioMixer() : null,
    audioInputs: [],
  };
  host = session;
  setShareActions({ hidden: false, disabled: true });
  setCaptureControlsDisabled(true);
  element("capture-error").hidden = true;
  element("new-link").hidden = true;
  showMicrophoneMessage("");
  showHostMessage("");
  status("host-state", source.prompt, "pending");
  try {
    const stream = await captureSource(session, sourceKey);
    if (host !== session) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    session.stream = stream;
    if (navigator.mediaDevices.enumerateDevices) refreshCameras();
    setCaptureTrack(session, stream.getVideoTracks()[0]);
    cameraMessage();
    const notes = advancedAudio
      ? await prepareShareAudio(session, applicationAudio, microphone ? microphoneChoice : null)
      : [];
    if (host !== session) return;
    if (!advancedAudio && sourceKey === "camera" && stream.getAudioTracks()[0]?.getSettings().noiseSuppression) {
      notes.push("Your browser kept microphone noise suppression on.");
    }
    if (!advancedAudio && includeAudio && !stream.getAudioTracks().length) {
      notes.push("No audio was captured. Choose a source that offers audio and enable it in the browser’s sharing picker.");
    }
    session.audioPrepared = true;
    updateAudioLevels();
    updateMicNoise();
    preview(stream, source.label);
    session.stopStats = monitorVideo(element("send-stats"), "outbound", () => videoUploads(session));
    if (notes.length) showHostMessage(notes.join(" "));
    viewerCount(session);
    status("host-state", "Starting", "pending");
    setShareActions({ hidden: true, disabled: true });
    setCaptureControlsDisabled(false);
    element("stop").hidden = false;

    await reconnect(session.controller.signal, (connected) => connectHost(session, connected), (error) => {
      if (host !== session || !retryable(error)) return false;
      status("host-state", "Reconnecting", "pending");
      viewerCount(session);
      return true;
    });
  } catch (error) {
    if (host === session) {
      let message = error.name === "NotAllowedError" ? source.denied : error.message;
      if (sourceKey === "camera" && cameraID && error.constraint === "deviceId") {
        message = "That webcam is unavailable. Choose another webcam or the default camera.";
        refreshCameras();
      } else if (sourceKey === "camera" && error.name === "NotFoundError") {
        message = "Check that your webcam is connected and a microphone is available if you selected audio.";
      } else if (error.name === "OverconstrainedError") {
        message = "This source can’t start at that resolution or frame rate. Try a different setting.";
      } else if (error.status === 404) {
        rememberPresenter(null);
        message = "That share is no longer available. Start a new share to get a new link.";
      } else if (error.status === 410) {
        message = "Sharing stopped. Resume to use the saved link again.";
      } else if (session.stream && retryable(error)) {
        message = presenterRoom
          ? "The connection could not be restored. Resume sharing to use the same link."
          : "The connection could not be restored. Try starting the share again.";
      }
      disconnectPresenter();
      showPresenterIdle(message);
    }
  }
}

async function prepareShareAudio(session, applicationAudio, microphoneSelection) {
  const notes = [];
  const applicationTrack = session.stream.getAudioTracks()[0];
  if (applicationAudio && !applicationTrack) {
    notes.push("No application audio was captured. Enable it in the browser’s sharing picker when available.");
  }
  let microphoneTrack;
  if (microphoneSelection) {
    const deviceId = microphoneSelection.startsWith("device:") ? microphoneSelection.slice(7) : "";
    try {
      const audio = { ...microphoneConstraints };
      if (deviceId) audio.deviceId = { exact: deviceId };
      const microphone = await navigator.mediaDevices.getUserMedia({ audio });
      if (host !== session) {
        microphone.getTracks().forEach((track) => track.stop());
        return notes;
      }
      microphoneTrack = microphone.getAudioTracks()[0];
      if (microphoneTrack.getSettings().noiseSuppression) {
        showMicrophoneMessage("Your browser kept noise suppression on. Adding RNNoise may distort your voice.");
      }
      session.audioInputs.push(microphoneTrack);
      microphoneTrack.addEventListener("ended", () => {
        if (host !== session) return;
        session.hasMicrophone = false;
        updateMicNoise();
        showMicrophoneMessage("The microphone disconnected.");
      });
      refreshMicrophones().catch(() => {});
    } catch {
      notes.push("The selected microphone is unavailable. Check its connection and browser permissions.");
    }
  }

  if (applicationTrack || microphoneTrack || session.mixer) {
    const mixer = session.mixer;
    if (await mixer?.ready) {
      if (host !== session) return notes;
      if (applicationTrack) {
        session.applicationTrack = applicationTrack;
        mixer.setApplication(applicationTrack);
        session.stream.removeTrack(applicationTrack);
      }
      if (microphoneTrack) mixer.connect("microphone", microphoneTrack);
      session.hasMicrophone = Boolean(microphoneTrack);
      if (applicationTrack || microphoneTrack) session.stream.addTrack(mixer.track);
      return notes;
    }
    if (host !== session) return notes;
    if (!applicationTrack && microphoneTrack) session.stream.addTrack(microphoneTrack);
    else if (microphoneTrack) microphoneTrack.stop();
    session.hasMicrophone = Boolean(microphoneTrack && !applicationTrack);
    if (applicationTrack || microphoneTrack) notes.push("Audio mixing is unavailable in this browser. Only one audio source can be shared.");
  }
  session.mixer?.close();
  session.mixer = null;
  return notes;
}

async function setupOBS() {
  if (!obsEnabled || host || obsBusy) return;
  const name = selectedName();
  if (name === null) return;
  obsBusy = true;
  setShareActions({ hidden: false, disabled: true });
  status("host-state", "Setting up OBS", "pending");
  showHostMessage("");
  try {
    await pendingStop;
    const room = presenterRoom ?? await createRoom(name, AbortSignal.timeout(10_000));
    const response = await request("/api/rooms/" + room.id + "/obs", {
      method: "POST", headers: roomHeaders(room), signal: AbortSignal.timeout(12_000),
    });
    const settings = await response.json();
    rememberPresenter({ ...room, source: "obs", obsActive: true });
    showOBSSettings(settings);
  } catch (error) {
    showPresenterIdle(error.message || "Could not set up OBS sharing.");
    if (presenterRoom?.obsActive) {
      element("new-link").hidden = true;
      setShareActions({ hidden: true, disabled: false });
      element("stop-obs").hidden = false;
      element("link-section").hidden = true;
    }
  } finally {
    obsBusy = false;
  }
}

async function stopOBS() {
  if (!presenterRoom?.obsActive || obsBusy) return;
  obsBusy = true;
  const stop = element("stop-obs");
  stop.disabled = true;
  showHostMessage("");
  try {
    await request("/api/rooms/" + presenterRoom.id + "/obs", {
      method: "DELETE", headers: auth(presenterRoom.token), signal: AbortSignal.timeout(12_000),
    });
    rememberPresenter({ ...presenterRoom, obsActive: false });
    showPresenterIdle();
  } catch (error) {
    showHostMessage(error.message || "Could not turn off OBS sharing.");
  } finally {
    obsBusy = false;
    stop.disabled = false;
  }
}

async function connectHost(session, connected) {
  const signal = session.controller.signal;
  await pendingStop;
  if (signal.aborted || host !== session) return;
  if (!session.room) {
    const attempt = linkedController(signal);
    const deadline = setTimeout(() => attempt.abort(), 15_000);
    try {
      const room = await createRoom(session.name, attempt.signal);
      if (host !== session) return;
      session.room = { ...room, source: session.sourceKey, includeAudio: session.includeAudio };
      if (!session.name) rememberPresenter(session.room);
    } finally {
      clearTimeout(deadline);
      attempt.abort();
    }
  }
  const starting = !session.started;
  try {
    await receiveEvents("/api/rooms/" + session.room.id + "/host", {
      method: starting ? "POST" : "GET", headers: presenterHeaders(session), signal,
    }, (event) => {
      if (host !== session) return;
      if (event.type === "ready") {
        connected();
        session.iceServers = event.iceServers ?? [];
        if (starting) {
          session.started = true;
          session.room = { ...session.room, source: session.sourceKey, includeAudio: session.includeAudio };
          rememberPresenter(session.room);
        }
        showShareLink();
        status("host-state", "Live", "live");
      } else if (event.type === "ended") {
        disconnectPresenter();
        showPresenterIdle();
      } else if (event.type === "replaced") {
        disconnectPresenter();
        showPresenterIdle("This share was resumed in another tab.");
      } else if (event.type === "viewer-joined") {
        offerToViewer(session, event.peer).catch(() => removeViewer(session, event.peer));
      } else if (event.type === "viewer-left") {
        removeViewer(session, event.peer);
        const fallback = session.fallback;
        if (fallback?.viewers.delete(event.peer) && !fallback.viewers.size) stopFallbackPublisher(session);
      } else if (event.type === "fallback") {
        removeViewer(session, event.peer);
        startFallbackPublisher(session, event.peer, event.sfu);
      } else {
        session.peers.get(event.peer)?.receive(event).catch(() => removeViewer(session, event.peer));
      }
    });
  } finally {
    for (const peer of session.peers.values()) peer.close();
    session.peers.clear();
    stopFallbackPublisher(session);
  }
}

function removeViewer(session, id) {
  session.peers.get(id)?.close();
  session.peers.delete(id);
  if (host === session) viewerCount(session);
}

function stopFallbackPublisher(session) {
  session.fallback?.controller.abort();
  session.fallback = undefined;
  if (host === session) viewerCount(session);
}

function updateFallbackSenders(session) {
  const publications = session.fallback?.room?.localParticipant.videoTrackPublications.values() ?? [];
  for (const publication of publications) {
    const sender = publication.track?.sender;
    if (sender) updateVideoSender(sender);
  }
}

function startFallbackPublisher(session, viewer, access) {
  if (session.fallback) {
    session.fallback.viewers.add(viewer);
    return;
  }
  const controller = linkedController(session.controller.signal);
  const fallback = { controller, viewers: new Set([viewer]) };
  session.fallback = fallback;
  const onChange = () => { if (host === session) viewerCount(session); };
  fallback.ready = import("./sfu.js").then(({ publishFallback }) =>
    publishFallback(access, controller.signal, session.stream, session.sourceKey, videoEncoding(), onChange),
  ).then(({ room, replaceAudio }) => {
    if (session.fallback !== fallback) return;
    fallback.room = room;
    fallback.replaceAudio = replaceAudio;
    updateFallbackSenders(session);
    onChange();
  }).catch(() => {
    if (session.fallback === fallback) stopFallbackPublisher(session);
  });
}

async function offerToViewer(session, id) {
  const send = signalingPost("/api/rooms/" + session.room.id, session.room.token, id, session.controller.signal);
  const peer = new PeerLink(session.iceServers, send, () => removeViewer(session, id));
  session.peers.set(id, peer);
  const { pc } = peer;
  pc.onconnectionstatechange = () => {
    if (peer.closed) return;
    if (pc.connectionState === "failed") removeViewer(session, id);
    else if (host === session) viewerCount(session);
  };
  const { sender } = pc.addTransceiver(session.track, {
    direction: "sendonly",
    streams: [session.stream],
    sendEncodings: [videoEncoding()],
  });
  peer.videoSender = sender;
  if (session.includeAudio || session.hasMicrophone) {
    const audio = session.stream.getAudioTracks()[0];
    peer.audioSender = pc.addTransceiver(audio ?? "audio", {
      direction: "sendonly", streams: [session.stream],
    }).sender;
  }
  await pc.setLocalDescription(await pc.createOffer());
  await updateVideoSender(sender);
  if (!peer.closed) await peer.publishDescription();
}

async function copyField(inputID, buttonID) {
  const input = element(inputID);
  const button = element(buttonID);
  const value = input.value;
  try {
    await navigator.clipboard.writeText(value);
    if (input.value !== value) return;
    button.textContent = "Copied";
    clearTimeout(copyTimers.get(button));
    copyTimers.set(button, setTimeout(() => { button.textContent = "Copy"; }, 1800));
  } catch {
    input.select();
    showHostMessage("Press Ctrl+C or ⌘C to copy the selected value.");
  }
}

function setTheaterMode(enabled) {
  const player = element("player");
  player.classList.toggle("theater", enabled);
  player.classList.remove("hide-controls");
  element("theater").textContent = enabled ? "Exit theater" : "Theater mode";
  element("theater").disabled = !enabled && !watch?.played;
}

function endWatching(label, message) {
  const session = watch;
  watch = undefined;
  session?.controller.abort();
  session?.peer?.close();
  clearTimeout(session?.deadline);
  session?.stopStats?.();
  const video = element("remote-video");
  video.srcObject = null;
  video.hidden = true;
  mutePlayback(true);
  refreshViewerAudio();
  setTheaterMode(false);
  element("fullscreen").disabled = true;
  if (document.fullscreenElement === element("player")) document.exitFullscreen().catch(() => {});
  element("viewer-placeholder").hidden = false;
  element("viewer-message").textContent = message;
  status("viewer-state", label, label === "Ended" ? "" : "error");
}

async function startWatching() {
  if (watch) return;
  const id = watchPath?.[1];
  if (!id || (!roomIDPattern.test(id) && !namePattern.test(id))) {
    endWatching("Unavailable", "This viewing link is invalid.");
    return;
  }
  if (!window.RTCPeerConnection) {
    endWatching("Unavailable", "This browser does not support WebRTC.");
    return;
  }
  const path = "/api/rooms/" + id;
  const session = { controller: new AbortController() };
  watch = session;
  status("viewer-state", "Connecting", "pending");
  element("viewer-message").textContent = "Connecting to the presenter…";
  try {
    await reconnect(session.controller.signal, (connected) => connectViewer(session, path, connected), (error) => {
      const waiting = error.status === 404 || error.status === 410;
      if (watch !== session || (!retryable(error) && !waiting && error.status !== 409)) return false;
      showViewerWaiting(session, waiting ? "Waiting for the presenter to start sharing…"
        : error.status === 409 ? "This share is full. Waiting for a spot…" : "Trying to reconnect to the presenter…");
      status("viewer-state", waiting ? "Waiting" : "Reconnecting", "pending");
      return true;
    }, Infinity);
  } catch (error) {
    if (watch !== session) return;
    endWatching("Unavailable", error.message);
  }
}

function playRemoteTrack(session, signal, track, receiver, fail) {
  if (signal.aborted) return;
  if (receiver && "jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 25;
  const media = session.media;
  media.addTrack(track);
  if (track.kind === "audio") {
    refreshViewerAudio();
    track.addEventListener("ended", refreshViewerAudio, { signal });
    track.addEventListener("mute", refreshViewerAudio, { signal });
    track.addEventListener("unmute", refreshViewerAudio, { signal });
    return;
  }
  session.videoReceiver = receiver;
  const video = element("remote-video");
  video.srcObject = media;
  video.hidden = false;
  video.play().catch((error) => {
    if (signal.aborted || session.media !== media) return;
    if (error.name === "NotAllowedError" && !video.muted) {
      mutePlayback(true);
      video.play().catch(() => { if (!signal.aborted && session.media === media) fail(); });
    } else {
      fail();
    }
  });
}

function showViewerWaiting(session, message) {
  session.media = new MediaStream();
  const video = element("remote-video");
  video.srcObject = null;
  video.hidden = true;
  session.stopStats?.();
  session.stopStats = undefined;
  session.played = false;
  refreshViewerAudio();
  element("viewer-placeholder").hidden = false;
  element("viewer-message").textContent = message;
  element("theater").disabled = !element("player").classList.contains("theater");
  element("fullscreen").disabled = true;
  status("viewer-state", "Connecting", "pending");
}

async function connectViewer(session, path, connected) {
  const attempt = linkedController(session.controller.signal);
  const signal = attempt.signal;
  session.attemptSignal = signal;
  session.connected = connected;
  session.media = new MediaStream();
  const fail = () => attempt.abort();
  session.deadline = setTimeout(fail, 25_000);
  try {
    const headers = session.owner ? { "X-VibeShare-Owner": session.owner } : {};
    await receiveEvents(path + "/watch", { signal, headers }, async (event) => {
      if (signal.aborted) return;
      if (event.owner) session.owner = event.owner;
      if (event.type === "obs") {
        const waiting = "Waiting for OBS to start streaming…";
        showViewerWaiting(session, waiting);
        import("./sfu.js").then(({ watchSFU }) =>
          watchSFU(event.sfu, signal,
            (track, receiver) => playRemoteTrack(session, signal, track, receiver, fail),
            (track) => {
              if (signal.aborted) return;
              session.media.removeTrack(track);
              if (track.kind === "video") showViewerWaiting(session, waiting);
              else refreshViewerAudio();
            }, fail),
        ).then(() => {
          if (signal.aborted) return;
          clearTimeout(session.deadline);
          connected();
        }).catch(fail);
      } else if (event.type === "ready") {
        const send = signalingPost(path, event.token, event.peer, signal);
        const peer = new PeerLink(event.iceServers ?? [], send, fail);
        session.peer = peer;
        const mediaFailure = () => {
          if (signal.aborted || session.peer !== peer) return;
          if (!event.fallback) {
            fail();
            return;
          }
          peer.close();
          session.peer = undefined;
          showViewerWaiting(session, "Connecting through the media server…");
          clearTimeout(session.deadline);
          session.deadline = setTimeout(fail, 25_000);
          Promise.all([send("fallback", {}).then((response) => response.json()), import("./sfu.js")])
            .then(([access, { watchSFU }]) =>
              watchSFU(access, signal,
                (track, receiver) => playRemoteTrack(session, signal, track, receiver, fail),
                (track) => {
                  if (track.kind === "video" && session.played) fail();
                  if (track.kind === "audio") {
                    session.media.removeTrack(track);
                    refreshViewerAudio();
                  }
                }, fail),
            ).catch(fail);
        };
        clearTimeout(session.deadline);
        session.deadline = setTimeout(mediaFailure, 25_000);
        peer.pc.ontrack = ({ track, receiver }) => {
          if (session.peer === peer) playRemoteTrack(session, signal, track, receiver, fail);
        };
        peer.pc.onconnectionstatechange = () => {
          if (signal.aborted || session.peer !== peer) return;
          const state = peer.pc.connectionState;
          if (state === "failed") mediaFailure();
          if (state === "disconnected" && session.played) {
            status("viewer-state", "Reconnecting", "pending");
            clearTimeout(session.deadline);
            session.deadline = setTimeout(mediaFailure, 12_000);
          }
          if (state === "connected" && session.played) {
            clearTimeout(session.deadline);
            status("viewer-state", "Live", "live");
          }
        };
      } else if (event.type === "ended") {
        throw Object.assign(new Error("The presenter stopped sharing."), { status: 410 });
      } else if (session.peer) {
        const peer = session.peer;
        try {
          await peer.receive(event);
          if (event.type === "offer" && !signal.aborted && session.peer === peer) {
            await peer.pc.setLocalDescription(await peer.pc.createAnswer());
            if (session.peer === peer) await peer.publishDescription();
          }
        } catch (error) {
          if (session.peer === peer && !signal.aborted) throw error;
        }
      }
    });
  } finally {
    attempt.abort();
    clearTimeout(session.deadline);
    session.peer?.close();
    session.peer = undefined;
    session.stopStats?.();
    session.stopStats = undefined;
    session.played = false;
  }
}

function showPlayingVideo() {
  if (!watch || watch.played || watch.attemptSignal?.aborted) return;
  const session = watch;
  const video = element("remote-video");
  session.played = true;
  session.connected();
  clearTimeout(session.deadline);
  element("viewer-placeholder").hidden = true;
  element("theater").disabled = false;
  element("fullscreen").disabled = !element("player").requestFullscreen && !video.webkitEnterFullscreen;
  refreshViewerAudio();
  status("viewer-state", "Live", "live");
  const stopPlayback = measurePlayback(video);
  const stopReceiving = monitorVideo(element("receive-stats"), "inbound", () => [
    { label: session.peer ? "Direct" : "Relay", endpoint: session.videoReceiver },
  ]);
  session.stopStats = () => {
    stopPlayback();
    stopReceiving();
  };
}

function measurePlayback(video) {
  const details = element("playback-details");
  const playback = element("playback-fps");
  details.textContent = video.videoWidth + " × " + video.videoHeight;
  playback.textContent = "";
  let callback;
  let frames = 0;
  let lastFrames;
  let lastTime = performance.now();
  const hasFrameCallback = typeof video.requestVideoFrameCallback === "function";
  if (hasFrameCallback) {
    const count = (_time, metadata) => {
      frames = metadata.presentedFrames;
      callback = video.requestVideoFrameCallback(count);
    };
    callback = video.requestVideoFrameCallback(count);
  }
  const timer = setInterval(() => {
    const now = performance.now();
    if (!hasFrameCallback) {
      const quality = video.getVideoPlaybackQuality?.();
      frames = quality ? quality.totalVideoFrames - quality.droppedVideoFrames : undefined;
    }
    const fps = frames === undefined || lastFrames === undefined || frames < lastFrames
      ? null : Math.round(1000 * (frames - lastFrames) / (now - lastTime));
    const size = video.videoWidth + " × " + video.videoHeight;
    details.textContent = size;
    playback.textContent = fps === null ? "" : "Playback · " + fps + " FPS";
    lastFrames = frames;
    lastTime = now;
  }, 1000);
  return () => {
    if (hasFrameCallback) video.cancelVideoFrameCallback(callback);
    clearInterval(timer);
  };
}

function refreshViewerAudio() {
  const hasAudio = watch?.media.getAudioTracks().some((track) => track.readyState === "live" && !track.muted);
  element("audio-controls").hidden = !watch?.played || !hasAudio;
  element("viewer-audio-status").hidden = !watch?.played || hasAudio;
}

function mutePlayback(muted) {
  const video = element("remote-video");
  video.muted = muted;
  element("audio-controls").classList.toggle("audible", !muted);
  element("toggle-audio").querySelector("span").textContent = muted ? "Unmute" : "Mute";
  if (!muted && video.paused) video.play().catch(() => {});
}

function bindViewerVolume() {
  const video = element("remote-video");
  const volume = element("volume");
  let lastAudibleVolume = volume.valueAsNumber;
  function applyLevel() {
    const level = volume.valueAsNumber;
    if (level > 0) lastAudibleVolume = level;
    volume.style.setProperty("--level", level + "%");
    video.volume = level / 100;
  }
  applyLevel();
  if (video.volume !== lastAudibleVolume / 100) {
    volume.hidden = true;
    element("device-volume").hidden = false;
  }
  element("toggle-audio").addEventListener("click", () => {
    if (video.muted && volume.valueAsNumber === 0) {
      volume.value = lastAudibleVolume;
      applyLevel();
    }
    mutePlayback(!video.muted);
  });
  volume.addEventListener("input", () => {
    applyLevel();
    const muted = volume.valueAsNumber === 0;
    if (video.muted !== muted) mutePlayback(muted);
  });
}

if (watchPath) {
  element("viewer").hidden = false;
  element("remote-video").addEventListener("playing", showPlayingVideo);
  bindViewerVolume();
  const player = element("player");
  element("theater").addEventListener("click", () => {
    setTheaterMode(!player.classList.contains("theater"));
  });
  element("remote-video").addEventListener("click", () => {
    if (player.classList.contains("theater") && !document.fullscreenElement) {
      player.classList.toggle("hide-controls");
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !document.fullscreenElement && player.classList.contains("theater")) {
      setTheaterMode(false);
    }
  });
  element("fullscreen").addEventListener("click", () => {
    if (document.fullscreenElement === player) document.exitFullscreen().catch(() => {});
    else if (player.requestFullscreen) player.requestFullscreen().catch(() => {});
    else element("remote-video").webkitEnterFullscreen?.();
  });
  document.addEventListener("fullscreenchange", () => {
    element("fullscreen").textContent = document.fullscreenElement === player ? "Exit fullscreen" : "Fullscreen";
  });
  window.addEventListener("pagehide", () => endWatching("Disconnected", "The viewer was closed."));
  window.addEventListener("pageshow", ({ persisted }) => {
    if (persisted) startWatching();
  });
  startWatching();
} else {
  element("host").hidden = false;
  setupSettingsTabs();
  setupCameraPicker();
  const savedResolution = readBrowserState(resolutionKey);
  if (savedResolution === "source" || (typeof savedResolution === "string" && Object.hasOwn(resolutionWidths, savedResolution))) {
    preferredResolution = savedResolution;
  }
  const savedVideoMode = readBrowserState(videoModeKey);
  if (typeof savedVideoMode === "string" && Object.hasOwn(degradationPreferences, savedVideoMode)) {
    preferredVideoMode = savedVideoMode;
  }
  element("video-mode").value = preferredVideoMode;
  element("video-mode").addEventListener("change", changeVideoMode);
  preferredFrameRate = restoreVideoCap("frame-rate", frameRateKey, 1);
  preferredBitrate = restoreVideoCap("video-bitrate", bitrateKey, 0.1);
  element("share-resolution").addEventListener("change", changeCaptureSettings);
  element("frame-rate").addEventListener("change", changeCaptureSettings);
  element("video-bitrate").addEventListener("change", changeBitrate);
  element("preview").addEventListener("resize", () => {
    if (host?.stream) showCaptureDetails(host.stream, captureSources[host.sourceKey].label);
  });
  rememberPresenter(savedPresenter());
  restoreAudioChoice();
  element("include-audio").addEventListener("change", updateAudioOptions);
  element("use-mixer").addEventListener("change", updateAudioOptions);
  const savedMicrophone = readBrowserState(microphoneKey);
  if (typeof savedMicrophone === "string" &&
      (savedMicrophone === "default" || savedMicrophone.startsWith("device:"))) {
    microphoneChoice = savedMicrophone;
  }
  const shareMicrophone = element("share-microphone");
  shareMicrophone.checked = readBrowserState(shareMicrophoneKey) === true;
  shareMicrophone.addEventListener("change", () => {
    writeBrowserState(shareMicrophoneKey, shareMicrophone.checked);
    updateAudioOptions();
    updateMicrophoneSelection();
    updateAudioLevels();
    updateMicNoise();
  });
  const microphone = element("microphone");
  if (microphoneChoice.startsWith("device:")) {
    const option = new Option("Previously selected microphone", microphoneChoice);
    option.dataset.device = "";
    microphone.add(option);
  }
  microphone.value = microphoneChoice;
  microphone.addEventListener("change", () => {
    microphoneChoice = microphone.value;
    writeBrowserState(microphoneKey, microphoneChoice);
    showMicrophoneMessage("");
    updateMicNoise();
  });
  if (navigator.mediaDevices?.enumerateDevices) {
    const refresh = () => refreshMicrophones().catch(() => {});
    refresh();
    navigator.mediaDevices.addEventListener("devicechange", refresh);
    element("show-microphones").addEventListener("click", showMicrophones);
  } else {
    element("show-microphones").hidden = true;
  }
  const audioLevels = readBrowserState(audioLevelsKey);
  for (const input of ["application", "microphone"]) {
    const slider = element(input + "-level");
    const value = audioLevels?.[input];
    if (typeof value === "number" && value >= 0 && value <= 1) slider.value = Math.round(value * 100);
    slider.addEventListener("input", () => updateAudioLevels(true));
  }
  updateAudioLevels();
  const micNoise = readBrowserState(micNoiseKey);
  const micNoiseToggle = element("mic-noise");
  const micNoiseStrength = element("mic-noise-strength");
  micNoiseToggle.checked = micNoise?.enabled === true;
  if (typeof micNoise?.strength === "number" && micNoise.strength >= 0 && micNoise.strength <= 1) {
    micNoiseStrength.value = Math.round(micNoise.strength * 100);
  }
  micNoiseToggle.addEventListener("change", () => updateMicNoise(true));
  micNoiseStrength.addEventListener("input", () => updateMicNoise(true));
  updateMicNoise();
  showPresenterIdle();
  element("switch-screen").addEventListener("click", () => switchSource("screen"));
  element("switch-camera").addEventListener("click", () => switchSource("camera"));
  element("start-screen").addEventListener("click", () => startSharing("screen"));
  element("start-camera").addEventListener("click", () => startSharing("camera"));
  element("start-obs").addEventListener("click", setupOBS);
  element("stop-obs").addEventListener("click", stopOBS);
  element("copy-obs-server").addEventListener("click", () => copyField("obs-server", "copy-obs-server"));
  element("copy-obs-token").addEventListener("click", () => copyField("obs-token", "copy-obs-token"));
  element("stop").addEventListener("click", stopSharing);
  element("copy").addEventListener("click", () => copyField("share-link", "copy"));
  element("new-link").addEventListener("click", useNewLink);
  window.addEventListener("storage", ({ key }) => {
    if (key === presenterKey && !host && !obsBusy) {
      presenterRoom = savedPresenter();
      restoreAudioChoice();
      showPresenterIdle();
      if (presenterRoom?.obsActive) setupOBS();
    }
  });
  window.addEventListener("pagehide", () => disconnectPresenter());
  window.addEventListener("pageshow", ({ persisted }) => {
    if (!persisted) return;
    showPresenterIdle();
    if (presenterRoom?.obsActive) setupOBS();
  });
  if (presenterRoom?.obsActive) setupOBS();
}

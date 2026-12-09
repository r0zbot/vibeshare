import { PeerLink, auth, linkedController, receiveEvents, reconnect, request, signalingPost } from "./rtc.js";

const element = (id) => document.getElementById(id);
const captureFPS = 60;
const captureSources = {
  screen: {
    method: "getDisplayMedia",
    label: "Screen",
    prompt: "Choose a screen",
    hint: "detail",
    denied: "Screen sharing was canceled or permission was denied.",
  },
  camera: {
    method: "getUserMedia",
    label: "Camera",
    prompt: "Opening camera",
    hint: "motion",
    denied: "Allow camera access and microphone access if you selected audio.",
  },
};
const watchPath = window.location.pathname.match(/^\/watch\/([^/]+)$/);
let host;
let watch;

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
  const { width, height } = stream?.getVideoTracks()[0].getSettings() ?? {};
  element("capture-details").textContent = width && height
    ? label + " · " + width + " × " + height + (stream.getAudioTracks().length ? " · With audio" : "")
    : label ?? "Video preview";
}

function setShareActions({ hidden, disabled }) {
  element("share-actions").hidden = hidden;
  element("start-screen").disabled = disabled;
  element("start-camera").disabled = disabled;
  element("include-audio").disabled = disabled;
}

function viewerCount(session) {
  const count = Array.from(session.peers.values()).filter(({ pc }) => pc.connectionState === "connected").length;
  element("viewers").textContent = count + (count === 1 ? " viewer" : " viewers");
}

function retryable(error) {
  return !error.status || error.status >= 500 || error.status === 408 || error.status === 429;
}

function stopSharing(message = "") {
  const session = host;
  host = undefined;
  if (session) {
    clearTimeout(session.copyTimer);
    if (session.path) {
      const deadline = setTimeout(() => session.controller.abort(), 2000);
      fetch(session.path, { method: "DELETE", headers: auth(session.token), keepalive: true })
        .catch(() => {})
        .finally(() => {
          clearTimeout(deadline);
          session.controller.abort();
        });
    } else {
      session.controller.abort();
    }
    for (const peer of session.peers.values()) peer.close();
    for (const track of session.stream?.getTracks() ?? []) track.stop();
    if (session.stream) element("include-audio").checked = false;
  }
  preview(null);
  status("host-state", "Idle");
  setShareActions({ hidden: false, disabled: false });
  element("stop").hidden = true;
  element("share-link").value = "";
  element("copy").disabled = true;
  element("copy").textContent = "Copy";
  showHostMessage(message);
}

async function startSharing(source) {
  if (host) return;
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
  const session = { controller: new AbortController(), peers: new Map() };
  host = session;
  setShareActions({ hidden: false, disabled: true });
  showHostMessage("");
  status("host-state", source.prompt, "pending");
  try {
    const options = {
      video: { frameRate: { ideal: captureFPS }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: includeAudio,
    };
    if (source === captureSources.screen) {
      options.selfBrowserSurface = "exclude";
      if (includeAudio) {
        options.systemAudio = "include";
        options.windowAudio = "window";
      }
    }
    const stream = await navigator.mediaDevices[source.method](options);
    if (host !== session) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    session.stream = stream;
    session.track = stream.getVideoTracks()[0];
    session.track.contentHint = source.hint;
    session.track.addEventListener("ended", () => {
      if (host === session) stopSharing();
    });
    preview(stream, source.label);
    if (includeAudio && !stream.getAudioTracks().length) {
      showHostMessage("No audio was captured. Choose a source that offers audio and enable it in the browser’s sharing picker.");
    }
    viewerCount(session);
    status("host-state", "Starting", "pending");
    setShareActions({ hidden: true, disabled: true });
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
      if (session.stream && retryable(error)) message = "The connection could not be restored. Start sharing again to open a new room.";
      stopSharing(message);
    }
  }
}

async function connectHost(session, connected) {
  const signal = session.controller.signal;
  if (!session.path) {
    const attempt = linkedController(signal);
    const deadline = setTimeout(() => attempt.abort(), 15_000);
    try {
      const response = await request("/api/rooms", { method: "POST", signal: attempt.signal });
      const { id, token } = await response.json();
      if (host !== session) return;
      session.id = id;
      session.path = "/api/rooms/" + id;
      session.token = token;
    } finally {
      clearTimeout(deadline);
      attempt.abort();
    }
  }
  try {
    await receiveEvents(session.path + "/host", { headers: auth(session.token), signal }, (event) => {
      if (host !== session) return;
      if (event.type === "ready") {
        connected();
        session.iceServers = event.iceServers ?? [];
        element("share-link").value = new URL("/watch/" + session.id, window.location.origin).href;
        element("copy").disabled = false;
        status("host-state", "Live", "live");
      } else if (event.type === "ended") {
        stopSharing();
      } else if (event.type === "viewer-joined") {
        offerToViewer(session, event.peer).catch(() => removeViewer(session, event.peer));
      } else if (event.type === "viewer-left") {
        removeViewer(session, event.peer);
      } else {
        session.peers.get(event.peer)?.receive(event).catch(() => removeViewer(session, event.peer));
      }
    });
  } finally {
    for (const peer of session.peers.values()) peer.close();
    session.peers.clear();
  }
}

function removeViewer(session, id) {
  session.peers.get(id)?.close();
  session.peers.delete(id);
  if (host === session) viewerCount(session);
}

async function offerToViewer(session, id) {
  const send = signalingPost(session.path, session.token, id, session.controller.signal);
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
    sendEncodings: [{ maxBitrate: 16_000_000 }],
  });
  for (const track of session.stream.getAudioTracks()) {
    pc.addTransceiver(track, { direction: "sendonly", streams: [session.stream] });
  }
  await pc.setLocalDescription(await pc.createOffer());
  const parameters = sender.getParameters();
  parameters.degradationPreference = "maintain-resolution";
  // Older browsers may ignore or reject this preference.
  await sender.setParameters(parameters).catch(() => {});
  if (!peer.closed) await peer.publishDescription();
}

async function copyLink() {
  const session = host;
  const input = element("share-link");
  try {
    await navigator.clipboard.writeText(input.value);
    if (host !== session) return;
    element("copy").textContent = "Copied";
    clearTimeout(session.copyTimer);
    session.copyTimer = setTimeout(() => {
      if (host === session) element("copy").textContent = "Copy";
    }, 1800);
  } catch {
    input.select();
    showHostMessage("Press Ctrl+C or ⌘C to copy the selected link.");
  }
}

function endWatching(label, message, retry = true) {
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
  element("fullscreen").disabled = true;
  if (document.fullscreenElement === element("player")) document.exitFullscreen().catch(() => {});
  element("viewer-placeholder").hidden = false;
  element("viewer-message").textContent = message;
  element("retry").hidden = !retry;
  element("playback-details").textContent = "Waiting for video";
  status("viewer-state", label, label === "Ended" ? "" : "error");
}

async function startWatching() {
  if (watch) return;
  const id = watchPath?.[1];
  if (!id || !/^[A-Za-z0-9_-]{24}$/.test(id)) {
    endWatching("Unavailable", "This viewing link is invalid.", false);
    return;
  }
  if (!window.RTCPeerConnection) {
    endWatching("Unavailable", "This browser does not support WebRTC.", false);
    return;
  }
  const path = "/api/rooms/" + id;
  const session = { controller: new AbortController() };
  watch = session;
  const firstJoinDeadline = performance.now() + 8000;
  status("viewer-state", "Connecting", "pending");
  element("viewer-message").textContent = "Connecting to the presenter…";
  element("retry").hidden = true;
  try {
    await reconnect(session.controller.signal, (connected) => connectViewer(session, path, connected), (error) => {
      const waitingForHost = error.status === 404 && (session.joined || performance.now() < firstJoinDeadline);
      if (watch !== session || (!retryable(error) && !waitingForHost)) return false;
      const video = element("remote-video");
      video.srcObject = null;
      video.hidden = true;
      refreshViewerAudio();
      element("viewer-placeholder").hidden = false;
      element("viewer-message").textContent = "Trying to reconnect to the presenter…";
      element("playback-details").textContent = "Waiting for video";
      status("viewer-state", "Reconnecting", "pending");
      return true;
    });
  } catch (error) {
    if (watch !== session) return;
    if (error.status === 410) endWatching("Ended", "The presenter ended this share.", false);
    else if (!retryable(error) && error.status !== 404) endWatching("Unavailable", error.message);
    else if (!session.joined && error.status === 404) endWatching("Unavailable", error.message);
    else endWatching("Disconnected", "The connection could not be restored.");
  }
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
    await receiveEvents(path + "/watch", { signal }, async (event) => {
      if (signal.aborted) return;
      if (event.type === "ready") {
        session.joined = true;
        const send = signalingPost(path, event.token, event.peer, signal);
        const peer = new PeerLink(event.iceServers ?? [], send, fail);
        session.peer = peer;
        peer.pc.ontrack = ({ track, receiver }) => {
          if (signal.aborted) return;
          if ("jitterBufferTarget" in receiver) receiver.jitterBufferTarget = 25;
          session.media.addTrack(track);
          if (track.kind === "audio") {
            refreshViewerAudio();
            track.addEventListener("ended", refreshViewerAudio);
            return;
          }
          const video = element("remote-video");
          video.srcObject = session.media;
          video.hidden = false;
          video.play().catch((error) => {
            if (signal.aborted) return;
            if (error.name === "NotAllowedError" && !video.muted) {
              mutePlayback(true);
              video.play().catch(fail);
            } else {
              fail();
            }
          });
        };
        peer.pc.onconnectionstatechange = () => {
          if (signal.aborted) return;
          const state = peer.pc.connectionState;
          if (state === "failed") fail();
          if (state === "disconnected" && session.played) {
            status("viewer-state", "Reconnecting", "pending");
            clearTimeout(session.deadline);
            session.deadline = setTimeout(fail, 12_000);
          }
          if (state === "connected" && session.played) {
            clearTimeout(session.deadline);
            status("viewer-state", "Live", "live");
          }
        };
      } else if (event.type === "ended") {
        endWatching("Ended", "The presenter ended this share.", false);
      } else {
        await session.peer.receive(event);
        if (event.type === "offer" && !signal.aborted) {
          const peer = session.peer;
          await peer.pc.setLocalDescription(await peer.pc.createAnswer());
          await peer.publishDescription();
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
  element("fullscreen").disabled = !element("player").requestFullscreen && !video.webkitEnterFullscreen;
  refreshViewerAudio();
  status("viewer-state", "Live", "live");
  session.stopStats = measurePlayback(video);
}

function measurePlayback(video) {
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
    element("playback-details").textContent = fps === null ? size : size + " · " + fps + " FPS";
    lastFrames = frames;
    lastTime = now;
  }, 1000);
  return () => {
    if (hasFrameCallback) video.cancelVideoFrameCallback(callback);
    clearInterval(timer);
  };
}

function refreshViewerAudio() {
  const hasAudio = watch?.media.getAudioTracks().some((track) => track.readyState === "live");
  element("audio-controls").hidden = !watch?.played || !hasAudio;
  element("viewer-audio-status").hidden = !watch?.played || hasAudio;
}

function mutePlayback(muted) {
  const video = element("remote-video");
  video.muted = muted;
  element("toggle-audio").textContent = muted ? "Unmute" : "Mute";
  if (!muted) video.play().catch(() => {});
}

function bindViewerVolume() {
  const video = element("remote-video");
  const volume = element("volume");
  let lastAudibleVolume = Number(volume.value);
  video.volume = lastAudibleVolume / 100;
  if (video.volume !== lastAudibleVolume / 100) {
    element("volume-control").hidden = true;
    element("device-volume").hidden = false;
  }
  element("toggle-audio").addEventListener("click", () => {
    if (video.muted && Number(volume.value) === 0) {
      volume.value = lastAudibleVolume;
      video.volume = lastAudibleVolume / 100;
    }
    mutePlayback(!video.muted);
  });
  volume.addEventListener("input", () => {
    const level = Number(volume.value);
    if (level > 0) lastAudibleVolume = level;
    video.volume = level / 100;
    mutePlayback(level === 0);
  });
}

if (watchPath) {
  element("viewer").hidden = false;
  element("retry").addEventListener("click", startWatching);
  element("remote-video").addEventListener("playing", showPlayingVideo);
  bindViewerVolume();
  element("fullscreen").addEventListener("click", () => {
    const player = element("player");
    if (document.fullscreenElement === player) document.exitFullscreen().catch(() => {});
    else if (player.requestFullscreen) player.requestFullscreen().catch(() => {});
    else element("remote-video").webkitEnterFullscreen?.();
  });
  document.addEventListener("fullscreenchange", () => {
    element("fullscreen").textContent = document.fullscreenElement === element("player") ? "Exit fullscreen" : "Fullscreen";
  });
  window.addEventListener("pagehide", () => endWatching("Disconnected", "The viewer was closed."));
  window.addEventListener("pageshow", ({ persisted }) => {
    if (persisted) startWatching();
  });
  startWatching();
} else {
  element("host").hidden = false;
  element("start-screen").addEventListener("click", () => startSharing(captureSources.screen));
  element("start-camera").addEventListener("click", () => startSharing(captureSources.camera));
  element("stop").addEventListener("click", () => stopSharing());
  element("copy").addEventListener("click", copyLink);
  window.addEventListener("pagehide", () => stopSharing());
}

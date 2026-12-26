import test from "node:test";
import assert from "node:assert/strict";
import { videoSamples, videoSummary } from "../web/video-stats.js";

function report(...entries) {
  return new Map(entries.map((entry) => [entry.id, entry]));
}

test("outbound video uses elapsed time and ignores audio and inactive layers", () => {
  const video = { id: "v", kind: "video", type: "outbound-rtp", remoteId: "remote" };
  const before = report({ ...video, timestamp: 100, framesSent: 12, bytesSent: 500 });
  const after = report(
    { ...video, timestamp: 1600, framesSent: 57, bytesSent: 375500, frameWidth: 1280, frameHeight: 720 },
    { ...video, id: "audio", kind: "audio" },
    { ...video, id: "paused", active: false },
    { id: "remote", type: "remote-inbound-rtp", fractionLost: 0.01, roundTripTime: 0.05 },
  );
  assert.deepEqual(videoSamples(after, before, "outbound"), [
    { fps: 30, bitrate: 2000000, loss: 0.01, rtt: 0.05, size: "1280 × 720" },
  ]);
});

test("inbound bitrate, loss and RTT come from receiver and transport reports", () => {
  const video = { id: "v", kind: "video", type: "inbound-rtp", transportId: "t" };
  const before = report({ ...video, timestamp: 500, bytesReceived: 100, packetsReceived: 10, packetsLost: 1 });
  const after = report(
    { ...video, timestamp: 1500, bytesReceived: 50100, framesPerSecond: 24, packetsReceived: 108, packetsLost: 3 },
    { id: "t", selectedCandidatePairId: "pair" },
    { id: "pair", currentRoundTripTime: 0.025 },
  );
  const samples = videoSamples(after, before, "inbound");
  assert.equal(videoSummary(samples), "24 FPS · 400 kbps");
  assert.equal(samples[0].loss, 0.02);
  assert.equal(samples[0].rtt, 0.025);
});

test("multiple video uploads sum bitrate and show the FPS range", () => {
  const direct = { fps: 30, bitrate: 1200000 };
  const relay = { fps: 25, bitrate: 900000 };
  assert.equal(videoSummary([direct, relay]), "25–30 FPS · 2.10 Mbps");
  assert.equal(videoSummary([direct, direct]), "30 FPS · 2.40 Mbps");
  assert.equal(videoSummary([direct, {}]), "30 FPS · — Mbps");
  assert.equal(videoSummary([]), "— FPS · 0 kbps");
});

test("missing or reset counters are distinct from a measured stall", () => {
  const video = { id: "v", type: "inbound-rtp", kind: "video", framesReceived: 15, bytesReceived: 3000 };
  const now = report({ ...video, timestamp: 2000 });
  const summary = (previous) => videoSummary(videoSamples(now, previous, "inbound"));
  assert.equal(summary(), "— FPS · — Mbps");
  assert.equal(summary(now), "— FPS · — Mbps");
  assert.equal(summary(report({ ...video, timestamp: 1000, framesReceived: 30, bytesReceived: 6000 })), "— FPS · — Mbps");
  assert.equal(summary(report({ ...video, timestamp: 1000 })), "0 FPS · 0 kbps");
});

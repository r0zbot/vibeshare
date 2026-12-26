// Each direct connection and the shared relay have independent RTP counters.
function delta(current, previous) {
  return current >= previous ? current - previous : undefined;
}

export function videoSamples(report, previous, direction) {
  const sending = direction === "outbound";
  const samples = [];
  for (const stat of report.values()) {
    if (stat.type !== direction + "-rtp" || (stat.kind ?? stat.mediaType) !== "video" || stat.active === false) continue;
    const old = previous?.get(stat.id);
    const seconds = (stat.timestamp - old?.timestamp) / 1000;
    const bytes = sending ? delta(stat.bytesSent, old?.bytesSent) : delta(stat.bytesReceived, old?.bytesReceived);
    const frames = sending ? delta(stat.framesSent, old?.framesSent) : delta(stat.framesReceived, old?.framesReceived);
    const remote = report.get(stat.remoteId);
    const transport = report.get(stat.transportId);
    const pair = report.get(transport?.selectedCandidatePairId);
    const rtt = remote?.roundTripTime ?? pair?.currentRoundTripTime;
    let loss = remote?.fractionLost;
    if (!sending) {
      const received = delta(stat.packetsReceived, old?.packetsReceived);
      const lost = delta(stat.packetsLost, old?.packetsLost);
      if (received + lost > 0) loss = lost / (received + lost);
    }
    samples.push({
      fps: seconds > 0 && frames !== undefined ? Math.round(frames / seconds) : stat.framesPerSecond,
      bitrate: seconds > 0 && bytes !== undefined ? bytes * 8 / seconds : undefined,
      size: stat.frameWidth && stat.frameHeight ? stat.frameWidth + " × " + stat.frameHeight : undefined,
      loss, rtt,
    });
  }
  return samples;
}

function formatBitrate(value) {
  if (!Number.isFinite(value)) return "— Mbps";
  return value < 1e6 ? Math.round(value / 1000) + " kbps" : (value / 1e6).toFixed(2) + " Mbps";
}

export function videoSummary(samples) {
  const rates = samples.map(({ fps }) => fps).filter(Number.isFinite);
  const min = Math.min(...rates);
  const max = Math.max(...rates);
  const fps = !rates.length ? "—" : min === max ? min : min + "–" + max;
  // Only display a total when every connection has a usable measurement.
  const total = samples.reduce((sum, sample) => sum + sample.bitrate, 0);
  return fps + " FPS · " + formatBitrate(total);
}

function connectionDetails({ label, size, fps, bitrate, loss, rtt }, multiple) {
  return [
    label, size, multiple && Number.isFinite(fps) && fps + " FPS", multiple && formatBitrate(bitrate),
    Number.isFinite(loss) && (loss * 100).toFixed(1) + "% loss",
    Number.isFinite(rtt) && Math.round(rtt * 1000) + " ms RTT",
  ].filter(Boolean).join(" · ");
}

export function monitorVideo(panel, direction, connections) {
  const summary = panel.querySelector("summary span");
  const details = panel.querySelector(".connections");
  const previous = new WeakMap();
  let stopped = false;
  let timer;

  async function read({ endpoint, label }) {
    try {
      const track = endpoint.track;
      const report = await endpoint.getStats();
      const last = previous.get(endpoint);
      previous.set(endpoint, { report, track });
      const samples = videoSamples(report, last?.track === track ? last?.report : undefined, direction);
      if (samples.length) return samples.map((sample) => ({ ...sample, label }));
    } catch {
      // A connection may close while the browser is gathering its report.
    }
    return [{ label }];
  }

  async function update() {
    const samples = (await Promise.all(connections().map(read))).flat();
    if (stopped) return;
    summary.textContent = videoSummary(samples);
    details.textContent = samples.length
      ? samples.map((sample) => connectionDetails(sample, samples.length > 1)).join("\n")
      : "No outgoing connections";
    panel.hidden = false;
    timer = setTimeout(update, 1000);
  }
  update();
  return () => {
    stopped = true;
    clearTimeout(timer);
    panel.hidden = true;
    panel.open = false;
  };
}

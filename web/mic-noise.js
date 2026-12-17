export function createMicrophoneNoiseFilter(context, source, output) {
  // One buffered 10 ms frame plus two frames of RNNoise analysis and lookahead.
  const delay = context.createDelay();
  delay.delayTime.value = 0.03;
  const dry = context.createGain();
  const wet = context.createGain();
  wet.gain.value = 0;
  source.connect(delay).connect(dry).connect(output);
  wet.connect(output);

  let node;
  let state = "idle";
  let strength = 0;
  let report;

  function update() {
    const mix = state === "ready" ? strength : 0;
    dry.gain.setTargetAtTime(1 - mix, context.currentTime, 0.015);
    wet.gain.setTargetAtTime(mix, context.currentTime, 0.015);
    let message = "";
    if (strength && state === "loading") message = "Loading microphone noise suppression…";
    if (strength && state === "failed") message = "Microphone noise suppression is unavailable.";
    report(message);
  }

  function release() {
    if (!node) return;
    source.disconnect(node);
    node.disconnect();
    node.port.close();
    node = undefined;
  }

  function fail() {
    if (state === "closed" || state === "failed") return;
    state = "failed";
    // Keep microphone audio flowing if the worklet has stopped producing audio.
    dry.gain.cancelScheduledValues(context.currentTime);
    dry.gain.setValueAtTime(1, context.currentTime);
    update();
    release();
  }

  async function load() {
    try {
      await context.audioWorklet.addModule(new URL("./mic-noise-worklet.js", import.meta.url));
      if (state === "closed") return;
      node = new AudioWorkletNode(context, "vibeshare-mic-noise", {
        channelCount: 1,
        channelCountMode: "explicit",
        outputChannelCount: [1],
      });
      node.addEventListener("processorerror", fail);
      node.port.onmessage = ({ data }) => {
        if (state !== "loading") return;
        if (data === "ready") {
          state = "ready";
          update();
        } else {
          fail();
        }
      };
      source.connect(node).connect(wet);
    } catch {
      fail();
    }
  }

  return {
    setStrength(value, onStatus) {
      strength = value;
      report = onStatus;
      if (strength > 0 && state === "idle") {
        state = "loading";
        void load();
      }
      update();
    },
    close() {
      state = "closed";
      release();
    },
  };
}

export function createMicrophoneNoiseFilter(context, source, output, report, fail) {
  // Align the original signal with the buffered frame and RNNoise lookahead.
  const delay = context.createDelay();
  delay.delayTime.value = 0.03;
  const dry = context.createGain();
  const wet = context.createGain();
  dry.gain.value = wet.gain.value = 0;
  const node = new AudioWorkletNode(context, "vibeshare-mic-noise", {
    channelCount: 1,
    channelCountMode: "explicit",
    outputChannelCount: [1],
  });
  let ready = false;
  let strength;

  // Warm both branches while the direct microphone connection stays live.
  node.onprocessorerror = fail;
  node.port.onmessage = ({ data }) => {
    if (data !== "ready") return fail();
    ready = true;
    dry.gain.value = 1 - strength;
    wet.gain.value = strength;
    source.disconnect(output);
    report("");
  };
  source.connect(delay).connect(dry).connect(output);
  source.connect(node).connect(wet).connect(output);

  return {
    setStrength(value) {
      strength = value;
      if (!ready) return;
      dry.gain.setTargetAtTime(1 - value, context.currentTime, 0.015);
      wet.gain.setTargetAtTime(value, context.currentTime, 0.015);
    },
    close() {
      node.onprocessorerror = node.port.onmessage = null;
      if (ready) source.connect(output);
      source.disconnect(delay);
      source.disconnect(node);
      delay.disconnect();
      dry.disconnect();
      wet.disconnect();
      node.disconnect();
      node.port.postMessage("stop");
      node.port.close();
    },
  };
}

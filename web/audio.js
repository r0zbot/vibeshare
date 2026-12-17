import { createMicrophoneNoiseFilter } from "./mic-noise.js";

export function createAudioMixer() {
  const Context = window.AudioContext ?? window.webkitAudioContext;
  if (!Context) return null;
  let context;
  try {
    try {
      context = new Context({ sampleRate: 48000 });
    } catch {
      context = new Context();
    }
    const destination = context.createMediaStreamDestination();
    const gains = new Map();
    let noiseFilter;
    return {
      // Start this during the share button's user gesture.
      ready: context.resume().then(() => true, () => false),
      track: destination.stream.getAudioTracks()[0],
      connect(input, track) {
        const source = context.createMediaStreamSource(new MediaStream([track]));
        const gain = context.createGain();
        gain.connect(destination);
        if (input === "microphone" && context.sampleRate === 48000 && context.audioWorklet && window.AudioWorkletNode) {
          noiseFilter = createMicrophoneNoiseFilter(context, source, gain);
        } else {
          source.connect(gain);
        }
        gains.set(input, gain);
      },
      setNoiseSuppression(strength, report) {
        if (noiseFilter) noiseFilter.setStrength(strength, report);
        else report(strength ? "Noise suppression is unavailable in this browser." : "");
      },
      setLevels(levels) {
        // Reserve headroom for a full-scale signal on each active input.
        const time = context.currentTime;
        for (const [input, node] of gains) {
          node.gain.setTargetAtTime(levels[input] / gains.size, time, 0.015);
        }
      },
      close() {
        noiseFilter?.close();
        destination.stream.getTracks().forEach((track) => track.stop());
        context.close().catch(() => {});
      },
    };
  } catch {
    context?.close().catch(() => {});
    return null;
  }
}

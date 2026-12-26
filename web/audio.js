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
    let microphone;
    let application;
    let modules;
    let active;

    function stopFilter() {
      active?.filter?.close();
      active = undefined;
    }

    async function setNoiseSuppression(strength, report) {
      if (!strength) {
        stopFilter();
        report("");
        return;
      }
      if (!microphone || context.sampleRate !== 48000 || !context.audioWorklet || !window.AudioWorkletNode) {
        report("RNNoise is unavailable in this browser. Sharing microphone audio without it.");
        return;
      }
      if (active) {
        active.strength = strength;
        active.filter?.setStrength(strength);
        return;
      }
      // Disabling, closing or re-enabling can supersede an in-flight load.
      const request = { strength };
      active = request;
      report("Loading RNNoise…");
      function fail() {
        if (active !== request) return;
        stopFilter();
        report("RNNoise failed. Sharing microphone audio without it.");
      }
      try {
        modules ??= Promise.all([
          import("./mic-noise.js"),
          context.audioWorklet.addModule(new URL("./mic-noise-worklet.js", import.meta.url)),
        ]);
        const [{ createMicrophoneNoiseFilter }] = await modules;
        if (active !== request) return;
        request.filter = createMicrophoneNoiseFilter(context, microphone, gains.get("microphone"), report, fail);
        request.filter.setStrength(request.strength);
      } catch {
        modules = undefined;
        fail();
      }
    }

    function connect(input, track) {
      const source = context.createMediaStreamSource(new MediaStream([track]));
      const gain = context.createGain();
      gain.connect(destination);
      source.connect(gain);
      if (input === "microphone") microphone = source;
      else application = source;
      gains.set(input, gain);
    }

    return {
      // Start this during the share button's user gesture.
      ready: context.resume().then(() => true, () => false),
      track: destination.stream.getAudioTracks()[0],
      connect,
      setApplication(track) {
        application?.disconnect();
        gains.get("application")?.disconnect();
        gains.delete("application");
        application = undefined;
        if (track) connect("application", track);
      },
      setNoiseSuppression,
      setLevels(levels) {
        // Reserve headroom for a full-scale signal on each active input.
        const time = context.currentTime;
        for (const [input, node] of gains) {
          node.gain.setTargetAtTime(levels[input] / gains.size, time, 0.015);
        }
      },
      close() {
        stopFilter();
        destination.stream.getTracks().forEach((track) => track.stop());
        context.close().catch(() => {});
      },
    };
  } catch {
    context?.close().catch(() => {});
    return null;
  }
}

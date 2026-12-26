import createRnnoise from "./rnnoise.js";

const frameSamples = 480;
const pcmScale = 32768;

class MicrophoneNoiseProcessor extends AudioWorkletProcessor {
  #module;
  #state;
  #buffer;
  #frame;
  #position = 0;
  #frames = 0;
  constructor() {
    super();
    this.#module = createRnnoise();
    this.#state = this.#module._rnnoise_create(0);
    this.#buffer = this.#module._malloc(frameSamples * Float32Array.BYTES_PER_ELEMENT);
    if (!this.#state || !this.#buffer) throw new Error("Unable to allocate RNNoise state");
    const start = this.#buffer / Float32Array.BYTES_PER_ELEMENT;
    this.#frame = this.#module.HEAPF32.subarray(start, start + frameSamples);
    this.#frame.fill(0);
    this.port.onmessage = ({ data }) => {
      if (data !== "stop" || !this.#state) return;
      this.#module._rnnoise_destroy(this.#state);
      this.#module._free(this.#buffer);
      this.#state = 0;
      this.#frame = this.#module = null;
      this.port.close();
    };
  }

  process(inputs, outputs) {
    if (!this.#state) return false;
    const input = inputs[0][0];
    const output = outputs[0][0];
    for (let i = 0; i < output.length; i++) {
      // Play the previous result as we fill the next frame in the same buffer.
      output[i] = this.#frame[this.#position] / pcmScale;
      this.#frame[this.#position] = (input?.[i] ?? 0) * pcmScale;
      if (++this.#position === frameSamples) {
        this.#module._rnnoise_process_frame(this.#state, this.#buffer, this.#buffer);
        this.#position = 0;
        if (this.#frames < 3 && ++this.#frames === 3) this.port.postMessage("ready");
      }
    }
    return true;
  }
}

registerProcessor("vibeshare-mic-noise", MicrophoneNoiseProcessor);

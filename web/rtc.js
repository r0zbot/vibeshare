export async function request(path, options) {
  const response = await fetch(path, options);
  if (!response.ok) {
    const text = response.headers.get("Content-Type")?.startsWith("text/plain") ? await response.text() : "";
    const error = new Error(text.trim() || "The signaling server is unavailable.");
    error.status = response.status;
    throw error;
  }
  return response;
}

export function auth(token) {
  return { Authorization: "Bearer " + token };
}

export function linkedController(signal) {
  const controller = new AbortController();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener("abort", () => controller.abort(), { signal: controller.signal });
  return controller;
}

export async function reconnect(signal, connect, retry, retryWindow = 90_000) {
  let deadline;
  let delay = 300;
  const connected = () => {
    deadline = undefined;
    delay = 300;
  };
  while (!signal.aborted) {
    try {
      await connect(connected);
      if (signal.aborted) return;
      throw new Error("The connection closed.");
    } catch (error) {
      if (signal.aborted) return;
      deadline ??= performance.now() + retryWindow;
      const timeLeft = deadline - performance.now();
      if (timeLeft <= 0 || !retry(error)) throw error;
      await new Promise((resolve) => {
        const timer = setTimeout(finish, Math.min(timeLeft, delay));
        signal.addEventListener("abort", finish, { once: true });
        function finish() {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        }
      });
      delay = Math.min(delay * 2, 5000);
    }
  }
}

export async function receiveEvents(path, options, handle) {
  const controller = linkedController(options.signal);
  let reader, deadline;
  const expectHeartbeat = () => {
    clearTimeout(deadline);
    deadline = setTimeout(() => controller.abort(), 25_000);
  };
  let buffer = "";
  try {
    expectHeartbeat();
    const response = await request(path, { ...options, cache: "no-store", signal: controller.signal });
    reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    while (true) {
      const { value, done } = await reader.read();
      if (done) return;
      expectHeartbeat();
      buffer += value;
      let end;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const packet = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (packet.startsWith("data: ")) {
          await handle(JSON.parse(packet.slice(6)));
        }
      }
    }
  } finally {
    clearTimeout(deadline);
    controller.abort();
    await reader?.cancel().catch(() => {});
  }
}

export class PeerLink {
  constructor(iceServers, send, onFailure) {
    this.pc = new RTCPeerConnection({ iceServers });
    this.send = send;
    this.localCandidates = [];
    this.remoteCandidates = [];
    this.descriptionSent = false;
    this.closed = false;
    this.onFailure = onFailure;
    this.pc.onicecandidate = ({ candidate }) => {
      if (!candidate?.candidate || this.closed) return;
      const data = candidate.toJSON();
      if (this.descriptionSent) {
        this.sendCandidate(data);
      } else {
        this.localCandidates.push(data);
      }
    };
  }

  publishDescription() {
    const description = this.pc.localDescription.toJSON();
    const sent = this.send(description.type, description);
    this.descriptionSent = true;
    for (const candidate of this.localCandidates.splice(0)) {
      this.sendCandidate(candidate);
    }
    return sent;
  }

  sendCandidate(candidate) {
    if (!this.closed) {
      this.send("candidate", candidate).catch(() => {
        if (!this.closed) this.onFailure();
      });
    }
  }

  async receive({ type, data }) {
    if (type === "candidate") {
      if (this.pc.remoteDescription) {
        await this.pc.addIceCandidate(data);
      } else {
        this.remoteCandidates.push(data);
      }
      return;
    }
    await this.pc.setRemoteDescription(data);
    for (const candidate of this.remoteCandidates.splice(0)) {
      await this.pc.addIceCandidate(candidate);
    }
  }

  close() {
    this.closed = true;
    this.pc.close();
  }
}

export function signalingPost(path, token, peer, signal) {
  return (type, data) => request(path + "/signal", {
    method: "POST",
    headers: { ...auth(token), "Content-Type": "application/json" },
    body: JSON.stringify({ peer, type, data }),
    signal,
  });
}

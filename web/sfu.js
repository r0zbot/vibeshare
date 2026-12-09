import "./livekit.js";

const { Room, RoomEvent, Track } = globalThis.LivekitClient;

async function connect(access, signal, configure) {
  signal.throwIfAborted();
  const room = new Room({ stopLocalTrackOnUnpublish: false });
  signal.addEventListener("abort", () => room.disconnect(false).catch(() => {}), { once: true });
  configure(room);
  try {
    await room.connect(access.url, access.token, { maxRetries: 0, websocketTimeout: 8000, peerConnectionTimeout: 10000 });
    signal.throwIfAborted();
    return room;
  } catch (error) {
    await room.disconnect(false).catch(() => {});
    throw error;
  }
}

export async function publishFallback(access, signal, stream, source, onChange) {
  const room = await connect(access, signal, (room) => {
    room.on(RoomEvent.ParticipantConnected, onChange);
    room.on(RoomEvent.ParticipantDisconnected, onChange);
    room.on(RoomEvent.Disconnected, onChange);
  });
  try {
    const screen = source === "screen";
    const video = {
      source: screen ? Track.Source.ScreenShare : Track.Source.Camera,
      simulcast: false,
      videoEncoding: { maxBitrate: 16_000_000, maxFramerate: 60 },
      screenShareEncoding: { maxBitrate: 16_000_000, maxFramerate: 60 },
    };
    const audio = { source: screen ? Track.Source.ScreenShareAudio : Track.Source.Microphone };
    await Promise.all(stream.getTracks().map((track) =>
      room.localParticipant.publishTrack(track, track.kind === "video" ? video : audio),
    ));
    signal.throwIfAborted();
    return room;
  } catch (error) {
    await room.disconnect(false).catch(() => {});
    throw error;
  }
}

export function watchSFU(access, signal, onTrack, onTrackLost, onDisconnect) {
  return connect(access, signal, (room) => {
    room.on(RoomEvent.TrackSubscribed, (track) => onTrack(track.mediaStreamTrack, track.receiver));
    room.on(RoomEvent.TrackUnsubscribed, (track) => onTrackLost(track.mediaStreamTrack));
    room.on(RoomEvent.Disconnected, onDisconnect);
  });
}

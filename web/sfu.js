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

export async function publishFallback(access, signal, stream, source, encoding, onChange) {
  const room = await connect(access, signal, (room) => {
    room.on(RoomEvent.ParticipantConnected, onChange);
    room.on(RoomEvent.ParticipantDisconnected, onChange);
    room.on(RoomEvent.Disconnected, onChange);
  });
  try {
    const screen = source === "screen";
    // LiveKit presets require a bitrate. The app applies any FPS-only cap to the sender after publishing.
    const preset = encoding.maxBitrate === undefined ? undefined : encoding;
    const video = {
      source: screen ? Track.Source.ScreenShare : Track.Source.Camera,
      simulcast: false,
      videoEncoding: preset,
      screenShareEncoding: preset,
    };
    const participant = room.localParticipant;
    let audio = stream.getAudioTracks()[0];
    const publishAudio = (track, sourceKey) => participant.publishTrack(track, {
      source: sourceKey === "screen" ? Track.Source.ScreenShareAudio : Track.Source.Microphone,
    });
    await Promise.all([
      participant.publishTrack(stream.getVideoTracks()[0], video),
      audio && publishAudio(audio, source),
    ]);
    signal.throwIfAborted();
    return {
      room,
      async replaceAudio(track, sourceKey) {
        if (audio === track) return;
        if (audio) await participant.unpublishTrack(audio, false);
        audio = track;
        if (audio) await publishAudio(audio, sourceKey);
      },
    };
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

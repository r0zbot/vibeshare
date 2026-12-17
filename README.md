# VibeShare

Share a screen, window, tab, or camera live with a link. VibeShare uses Go for signaling and WebRTC for low-latency video and audio. Browsers try a direct peer connection first and fall back to LiveKit when it fails.

[Try VibeShare](https://vibeshare.fly.dev/)

![VibeShare presenter page with screen sharing, camera sharing, and an audio option](docs/vibeshare.png)

## Run locally

Clone the repository and start the server with Go 1.23 or later.

~~~sh
git clone https://github.com/r0zbot/vibeshare.git
cd vibeshare
go run .
~~~

Open [http://localhost:8080](http://localhost:8080). Choose **Share screen** on a supported desktop browser or **Share camera** and grant camera permission. Click **Copy** when the viewing link appears. Open the link in a second browser to test the share.

Open **Video limits** to cap the frame rate or bitrate of browser shares. Both default to `-1`, which leaves the corresponding limit unset. Changes apply during a share and are saved in your browser. The browser can send at a lower bitrate as network conditions change.

With **Audio** closed, VibeShare uses the browser’s screen audio when available or the default microphone for camera shares. Open **Audio** before starting to use the mixer. Enable application audio in the browser’s sharing picker when available. Turn on **Also share microphone** to add your voice, then select a microphone. The mixer’s microphone starts off, and VibeShare saves your choice in your browser. Both level sliders and enhanced microphone noise suppression work during the share. Viewers start muted and can adjust their playback volume after selecting **Unmute**.

### Share from OBS

On the hosted site, select **Share from OBS**. In OBS Studio, open **Settings → Stream**, choose **WHIP**, and paste the server URL and bearer token. Click **Start Streaming** in OBS, then send your VibeShare viewing link. Keep the bearer token private. [OBS WHIP guide](https://obsproject.com/kb/whip-streaming-guide)

OBS controls the resolution, frame rate, video bitrate, and audio. LiveKit forwards the OBS stream directly to viewers. The presenter can close or refresh the website while OBS is streaming. Use **Turn off OBS sharing** to revoke the token and switch sources on the same viewing link.

To build a standalone server with the website embedded, run:

~~~sh
go build .
~~~

## Share over the internet

Run one instance on a machine reachable by both browsers. Open the site on its public HTTPS address before creating the link. Browsers require a secure context for screen and camera capture and treat localhost as one for local testing.

### Fly.io

The Fly configuration runs one shared-CPU Machine in São Paulo. Deploy with `fly deploy --ha=false` so the signaling requests for a room reach the same Machine. Fly provides HTTPS for the app's `fly.dev` hostname. [Fly deploy reference](https://fly.io/docs/flyctl/deploy/)

The signaling Machine stays running for quick session startup and restarts automatically if it exits. The production deployment also has a LiveKit SFU in São Paulo. Its Fly configuration is in [sfu/](sfu/).

After a short connection outage or server restart, the presenter and viewers reconnect automatically while the presenter's capture remains active.

VibeShare saves the last viewing link in the browser profile so it survives refreshes and browser restarts. Choose **Resume screen share** or **Resume camera share** to start capture on that link again. **Stop sharing** ends the current broadcast, and viewers can reopen the same link when the next broadcast starts. Choose **Use a new link** to generate a different URL for your next share.

### Other hosts

For example, point your domain at the server and run VibeShare on its default loopback address. Use this Caddy configuration with your own domain. [Caddy reverse proxy documentation](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

~~~caddyfile
share.example.com {
    reverse_proxy 127.0.0.1:8080
}
~~~

You can also serve HTTPS directly with the server options `-addr`, `-tls-cert`, and `-tls-key`. The signaling connection uses server-sent events and needs a proxy that streams responses as they arrive.

### Peer-to-peer connections

The default STUN server is `stun:stun.l.google.com:19302`. Set `STUN_URLS` to a comma-separated list of your own STUN endpoints, or set it to an empty string to disable STUN.

### SFU fallback

When a viewer's WebRTC connection fails after trying available ICE candidates, they can subscribe to LiveKit on the same viewing link. The presenter starts a single SFU upload on demand and stops it when the last SFU viewer leaves. Working peer connections keep playing. [LiveKit SFU](https://docs.livekit.io/reference/internals/livekit-sfu/)

Both browsers need to be able to reach LiveKit's WebRTC media ports.

Set `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` on VibeShare to enable the fallback. For the Fly setup, deploy one Machine from `sfu` with `fly deploy --ha=false`. Allocate a dedicated public IPv4, set it as `SFU_PUBLIC_IPV4`, and set the matching API key and secret. The production SFU URL is `wss://vibeshare-sfu.fly.dev`.

The VibeShare Docker build bundles the browser SDK. For local SFU testing, run `npm ci`, copy `node_modules/livekit-client/dist/livekit-client.umd.js` to `web/livekit.js`, and restart the Go server.

The Docker build also bundles RNNoise for enhanced microphone noise suppression. When running Go directly, copy `node_modules/@jitsi/rnnoise-wasm/dist/rnnoise-sync.js` to `web/rnnoise.js` after `npm ci` to enable the filter.

OBS setup also requires `OBS_ENABLED=true` on the VibeShare server. The Fly SFU configuration runs LiveKit Ingress on the same Machine and exposes WHIP media over UDP port 7885. Its `WHIP_BASE_URL` points to the public HTTPS ingest endpoint. Create a 1 GB `vibeshare_ingress_data` volume in the SFU's region for Redis to keep OBS credentials across restarts.

## Video performance

The presenter can use **Share resolution** to choose a capture limit from 480p to 4K before or during a share. The default is 1080p, and VibeShare saves the choice in the browser profile. Changing resolution keeps the viewing link and existing connections.

**Video mode** defaults to **Motion**, which lets WebRTC lower resolution to keep playback smooth. Choose **Detail** to preserve sharp text and images when WebRTC needs to reduce frame rate. The presenter can change modes during a share, and VibeShare saves the choice in the browser profile.

Uncapped capture requests 60 FPS as a preference. The viewer displays its playback resolution and measured FPS. Actual picture size and frame rate depend on the capture source, browser, hardware, and network. Use a moving source when measuring screen-sharing FPS because browsers can send fewer frames when the screen is static.

Each viewer on the peer-to-peer path has an independent WebRTC connection, so the host's upload and encoding load increase with each viewer on that path. The server allows four viewers per room. Rooms are held in memory and last while the presenter stays connected.

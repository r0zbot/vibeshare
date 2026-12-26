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

Use the arrow on **Share camera** or **Switch to camera** to choose a webcam. While a camera is live, the picker appears beside **Switch to screen**. If your browser hides the list, click **Show cameras** and allow access. This briefly opens the camera without broadcasting. VibeShare remembers your selection in this browser.

Use **Switch to screen** or **Switch to camera** during a broadcast. Selecting a webcam while sharing your screen also switches to that camera. The previous video stops immediately and viewers see black until the new source opens. If you cancel or the source fails, choose a source to resume video. The viewing link stays active. If VibeShare can’t send black video to everyone, it stops sharing.

Switching webcams keeps the microphone active. With the mixer, your selected microphone stays active across source changes and application audio stops when you leave screen sharing. Without the mixer, switching between screen and camera changes the audio source too.

Open **Advanced** to change **Share resolution** or **Video mode**. The default **Source** leaves width and height up to the browser and capture device. Choose a fixed size to cap both dimensions. Under **Video limits**, the frame rate and bitrate default to `-1` (no cap). Video changes apply during a share and are saved in your browser.

**Include application audio** stays available on either tab. Enable sound in your browser’s sharing picker when available. With audio enabled, camera shares use the default microphone unless you choose **Advanced** → **Use audio mixer** before sharing. In the mixer, turn on **Also share microphone** to add your voice and select a microphone. The mixer’s microphone starts off, and VibeShare saves your choice in your browser. You can switch tabs without changing the audio and adjust both levels during the share. Viewers start muted. Select the speaker icon to toggle sound or drag the volume slider to adjust playback.

**Microphone noise suppression (RNNoise)** is optional. VibeShare requests echo cancellation and asks the browser to disable its own noise suppression. Browser or device processing may still apply. RNNoise loads locally only when enabled at a positive strength on a supported 48 kHz mixer. The slider blends the microphone with the filtered signal, adding about 30 ms of delay while active. Turning it off or setting strength to zero stops processing and bypasses the delay. Application audio never passes through RNNoise.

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

Viewers who keep the page open automatically retry when the stream ends or the connection drops. The delay between attempts grows to five seconds. For a custom link, the page waits for the same presenter.

VibeShare saves the last viewing link in the browser profile so it survives refreshes and browser restarts. Choose **Resume screen share** or **Resume camera share** to start capture on that link again. **Stop sharing** ends the current broadcast, and viewers can reopen the same link when the next broadcast starts. Choose **Use a new link** to generate a different URL for your next share.

### Custom viewing links

Enter a name before starting a share to get a link like `/watch/daniel-demo`. Names use 1–23 letters or digits with optional internal hyphens and are converted to lowercase. Leave the field blank for a random link. Choose **Use a new link** to change a saved name.

The single signaling Machine holds names in RAM. The first presenter to claim an available name gets it. A browser disconnect, **Stop sharing**, **Turn off OBS sharing** or a server restart releases the name. Someone else can then use that URL. Resume attempts to reclaim the name. For OBS, reopen the presenter page after a signaling restart to reconnect the name to the existing ingress.

### Usage metrics

VibeShare logs generated and custom viewing paths on creation, browser host connections, OBS setup, page opens and viewer joins. Anyone with log or metrics access can see the viewing links. Host tokens, OBS keys and query strings are excluded.

Fly scrapes the private listener at `:9091/metrics`. For local use set `METRICS_ADDR=127.0.0.1:9091`. In [Fly Grafana Explore](https://fly-metrics.net/explore), select Prometheus and query:

```promql
vibeshare_url_events_total{app="vibeshare"}
sum by (event) (increase(vibeshare_events_total{app="vibeshare"}[1h]))
vibeshare_viewers{app="vibeshare"}
```

URL series have `url`, `kind` (custom or generated) and `event` (create, host, obs, open or join) labels. Opens count valid watch page requests, including unavailable links. Joins count accepted viewer connections including reconnects. Each scrape covers up to 2,048 distinct paths, evicting the oldest entries first. Aggregate counters cover the whole process lifetime. Additional metrics track connected browser hosts, loaded OBS rooms, SFU fallbacks, name conflicts and viewer rejections.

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

Uncapped capture requests 60 FPS as a preference. Actual picture size and frame rate depend on the capture source, browser, hardware, and network. Use a moving source when measuring screen-sharing FPS because browsers can send fewer frames when the screen is static.

The line below the preview shows resolution, measured outgoing FPS and total video bitrate. Multiple direct connections may send at different frame rates, shown as a range. The shared relay upload counts once. Viewers see what they receive below the video. Expand either readout for connection details, including resolution, packet loss and round-trip time when available. Viewers can also compare the received FPS with actual playback FPS. Rates update about once a second and exclude audio. A dash means a measurement is unavailable or still starting.

Each viewer on the peer-to-peer path has an independent WebRTC connection, so the host's upload and encoding load increase with each viewer on that path. The server allows four viewers per room. Rooms are held in memory and last while the presenter stays connected.

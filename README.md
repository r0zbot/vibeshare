# VibeShare

Share a screen, window, tab, or camera live with a link. VibeShare uses Go for signaling and WebRTC for low-latency video and audio. Browsers connect directly when possible and can fall back to a configured TURN relay.

[Try VibeShare](https://vibeshare.fly.dev/)

![VibeShare presenter page with screen sharing, camera sharing, and an audio option](docs/vibeshare.png)

## Run locally

Clone the repository and start the server with Go 1.23 or later.

~~~sh
git clone https://github.com/r0zbot/vibeshare.git
cd vibeshare
go run .
~~~

Open [http://localhost:8080](http://localhost:8080). Choose **Share screen** on a supported desktop browser or **Share camera** and grant camera permission. Click **Copy** when the viewing link appears. Open the link in a second browser to test the share. **Stop sharing** ends the room and invalidates the link.

To share sound, select **Include audio** before starting. Screen sharing uses tab, window, or system audio when the browser offers it and you enable it in the sharing picker. Camera sharing uses the microphone with your permission. Viewers start muted and can select **Unmute** and adjust **Volume** independently. On devices that manage sound volume themselves, use the device volume controls.

To build a standalone server with the website embedded, run:

~~~sh
go build .
~~~

## Share over the internet

Run one instance on a machine reachable by both browsers. Open the site on its public HTTPS address before creating the link. Browsers require a secure context for screen and camera capture and treat localhost as one for local testing.

### Fly.io

The Fly configuration runs one shared-CPU Machine in São Paulo. Deploy with `fly deploy --ha=false` so the signaling requests for a room reach the same Machine. Fly provides HTTPS for the app's `fly.dev` hostname. [Fly deploy reference](https://fly.io/docs/flyctl/deploy/)

Use Fly secrets for `TURN_URLS` and `TURN_SECRET` if you have a TURN server. The Machine stays running for quick session startup and restarts automatically if it exits.

After a short connection outage or server restart, the presenter and viewers reconnect automatically using the same link while the presenter's capture remains active. If the presenter closes the browser or their capture ends, they need to select a source again.

### Other hosts

For example, point your domain at the server and run VibeShare on its default loopback address. Use this Caddy configuration with your own domain. [Caddy reverse proxy documentation](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)

~~~caddyfile
share.example.com {
    reverse_proxy 127.0.0.1:8080
}
~~~

You can also serve HTTPS directly with the server options `-addr`, `-tls-cert`, and `-tls-key`. The signaling connection uses server-sent events and needs a proxy that streams responses as they arrive.

### TURN fallback

WebRTC uses ICE to prefer a direct connection and automatically fall back to a relay when it cannot establish one. Each viewer negotiates its own path, so direct and relayed viewers can join the same share. [WebRTC peer connections](https://webrtc.org/getting-started/peer-connections)

To enable fallback, run a TURN server reachable by the presenter and viewers. With coturn, enable shared-secret authentication and pass the settings below to VibeShare. Offer a UDP endpoint for low-latency relaying and a TCP/TLS endpoint for networks that block UDP. [coturn configuration documentation](https://github.com/coturn/coturn/blob/master/README.turnserver)

| Environment variable | Value |
| --- | --- |
| `TURN_URLS` | Comma-separated endpoints, e.g. `turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp`. |
| `TURN_SECRET` | The same secret as coturn's `static-auth-secret`. The Go server sends clients temporary credentials. |

The default STUN server is `stun:stun.l.google.com:19302`. Set `STUN_URLS` to a comma-separated list of your own STUN endpoints, or set it to an empty string to disable STUN.

## Video performance

The capture requests 60 FPS and prefers 1080p. Screen shares prioritize sharp text and detail. WebRTC can reduce frame rate under congestion to preserve resolution. The viewer displays its playback resolution and measured FPS. Actual frame rate and latency depend on the capture source, browser, hardware, and network. Use a moving source when measuring screen-sharing FPS because browsers can send fewer frames when the screen is static.

Each viewer has an independent WebRTC connection, so the host's upload and encoding load increase with each viewer. The server allows four viewers per room. Rooms are held in memory and last while the presenter stays connected.

#!/bin/bash
set -eu
umask 077

: "${LIVEKIT_API_KEY:?Set the LiveKit API key}"
: "${LIVEKIT_API_SECRET:?Set the LiveKit API secret}"
: "${SFU_PUBLIC_IPV4:?Set the dedicated public IPv4 address}"
: "${WHIP_BASE_URL:?Set the public WHIP endpoint}"

fly_udp_ip=$(getent hosts fly-global-services | awk 'NR == 1 {print $1}')
: "${fly_udp_ip:?Could not resolve fly-global-services}"

cat > /tmp/livekit.yaml <<EOF
port: 7880
redis:
  address: "127.0.0.1:6379"
ingress:
  whip_base_url: "$WHIP_BASE_URL"
rtc:
  node_ip: "$SFU_PUBLIC_IPV4"
  use_external_ip: false
  enable_loopback_candidate: true
  advertise_internal_ip: true
  udp_port: 7882
  tcp_port: 7881
  ips:
    includes:
      - "$fly_udp_ip/32"
      - "127.0.0.1/32"
room:
  max_participants: 5
keys:
  "$LIVEKIT_API_KEY": "$LIVEKIT_API_SECRET"
EOF

cat > /tmp/ingress.yaml <<EOF
ws_url: "ws://127.0.0.1:7880"
redis:
  address: "127.0.0.1:6379"
health_port: 8090
whip_port: 8080
rtc_config:
  node_ip: "$SFU_PUBLIC_IPV4"
  use_external_ip: false
  enable_loopback_candidate: true
  udp_port: 7885
  ips:
    includes:
      - "$fly_udp_ip/32"
cpu_cost:
  whip_bypass_transcoding_cpu_cost: 0.25
EOF

children=()
cleanup() {
  if (( ${#children[@]} )); then
    kill "${children[@]}" 2>/dev/null || true
    wait "${children[@]}" 2>/dev/null || true
  fi
}
trap cleanup EXIT
trap 'exit 0' TERM INT

redis-server --bind 127.0.0.1 --dir /data --appendonly yes --save "" &
children+=("$!")
for ((attempt=0; attempt<30; attempt++)); do
  if redis-cli ping >/dev/null 2>&1; then break; fi
  sleep 0.2
done
redis-cli ping >/dev/null

/livekit-server --config /tmp/livekit.yaml &
children+=("$!")
INGRESS_CONFIG_FILE=/tmp/ingress.yaml /bin/ingress &
children+=("$!")
nginx -c /opt/livekit/nginx.conf -g 'daemon off;' &
children+=("$!")

wait -n "${children[@]}"
exit 1

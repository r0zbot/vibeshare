FROM livekit/livekit-server:v1.13.11 AS livekit
FROM livekit/ingress:v1.5.0

RUN apt-get update && apt-get install -y --no-install-recommends nginx redis-server \
    && rm -rf /var/lib/apt/lists/*
COPY --from=livekit /livekit-server /livekit-server
COPY start.sh nginx.conf /opt/livekit/
ENTRYPOINT ["/bin/bash", "/opt/livekit/start.sh"]

FROM node:24-alpine AS sdk
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod *.go ./
COPY web/ ./web/
COPY --from=sdk /src/node_modules/livekit-client/dist/livekit-client.umd.js ./web/livekit.js
COPY --from=sdk /src/node_modules/livekit-client/LICENSE ./web/livekit-LICENSE.txt
COPY --from=sdk /src/node_modules/@jitsi/rnnoise-wasm/dist/rnnoise-sync.js ./web/rnnoise.js
COPY --from=sdk /src/node_modules/@jitsi/rnnoise-wasm/LICENSE ./web/rnnoise-wasm-LICENSE.txt
RUN CGO_ENABLED=0 go build -trimpath -o /out/vibeshare .

FROM scratch
COPY --from=build /out/vibeshare /vibeshare
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/vibeshare"]
CMD ["-addr", "0.0.0.0:8080"]

FROM golang:1.26-alpine AS build
WORKDIR /src
COPY go.mod *.go ./
COPY web/ ./web/
RUN CGO_ENABLED=0 go build -trimpath -o /out/vibeshare .

FROM scratch
COPY --from=build /out/vibeshare /vibeshare
USER 65532:65532
EXPOSE 8080
ENTRYPOINT ["/vibeshare"]
CMD ["-addr", "0.0.0.0:8080"]

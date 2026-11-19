# syntax=docker/dockerfile:1

FROM golang:1.25-alpine AS build

WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .

ARG VERSION=dev
RUN CGO_ENABLED=0 GOOS=linux go build \
    -trimpath \
    -ldflags "-s -w -X github.com/media-link/media-link/internal/api.Version=${VERSION}" \
    -o /out/medialink ./cmd/medialink

# Pre-create the data directory with the nonroot UID used by the final image.
RUN mkdir -p /out/data && touch /out/data/.keep

FROM gcr.io/distroless/static-debian12:nonroot

COPY --from=build --chown=65532:65532 /out/medialink /usr/local/bin/medialink
COPY --from=build --chown=65532:65532 /out/data /data

ENV MEDIALINK_DB_DRIVER=sqlite \
    MEDIALINK_DB_DSN=/data/medialink.db \
    MEDIALINK_PORT=8080

WORKDIR /
EXPOSE 8080
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD ["/usr/local/bin/medialink", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/medialink"]
CMD ["serve"]

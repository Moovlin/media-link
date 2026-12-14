# syntax=docker/dockerfile:1

# Media Link application image.
#
# This file lives in deploy/medialink/ rather than at the repository root
# because Aiven Runtime scans a repository for manifest files by name: a
# root-level `Dockerfile` is detected as a standalone single-application
# manifest and offered as the default deployment, ahead of the compose
# manifest that actually describes this stack.
#
# The build context stays the repository root, because the steps below copy
# the Go sources (go.mod, cmd/, internal/, migrations/). The compose files
# therefore use `context: ..` and point `dockerfile:` at
# `deploy/medialink/Dockerfile`, which is resolved relative to the context.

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

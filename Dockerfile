# No "# syntax=docker/dockerfile:1" directive here on purpose.
#
# Aiven Runtime's builder rejects it with
#   Error: reading multiple stages: stage 1 requires a FROM instruction ("")
# because it cannot pull the pinned frontend image, so the first stage parses
# as empty. Every construct below (multi-stage build, COPY --from, COPY
# --chown, a global ARG) works with the classic frontend, so the directive is
# not needed. Re-adding it breaks the Aiven build.
#
# Aiven requires the file to start with a FROM instruction, allowing only
# comments and global ARG instructions before it.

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

# Media Link container image.
#
# Keep this file shaped like the Containerfiles in Aiven's own Runtime examples
# (aiven-runtime-temporal, aiven-runtime-metabase, aiven-runtime-streamlit):
#   - the first FROM comes immediately after the leading comments, with no
#     blank line in between
#   - every base image is pulled from docker.io
#   - no VOLUME instruction
# Aiven Runtime's builder is stricter than BuildKit and rejected earlier
# versions of this file with
#   Error: reading multiple stages: stage 1 requires a FROM instruction ("")
# so do not reformat the header or reintroduce a "# syntax=" directive.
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

FROM alpine:3.20
RUN apk add --no-cache ca-certificates
# Drop privileges: the distroless "nonroot" image used previously is hosted on
# gcr.io, which Aiven's builder does not resolve. Alpine from docker.io does,
# and the nonroot user is created explicitly instead.
RUN addgroup -S -g 65532 medialink && adduser -S -D -u 65532 -G medialink medialink
COPY --from=build --chown=65532:65532 /out/medialink /usr/local/bin/medialink
COPY --from=build --chown=65532:65532 /out/data /data
USER 65532:65532

ENV MEDIALINK_DB_DRIVER=sqlite \
    MEDIALINK_DB_DSN=/data/medialink.db \
    MEDIALINK_PORT=8080

WORKDIR /
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
    CMD ["/usr/local/bin/medialink", "healthcheck"]

ENTRYPOINT ["/usr/local/bin/medialink"]
CMD ["serve"]

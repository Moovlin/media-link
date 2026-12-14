# Aiven Runtime cannot deploy from an `image:` property; it needs a Containerfile
# or Dockerfile. This wraps the upstream Pocket ID image so the service can be
# referenced with `build:` in deploy/compose.aiven.yaml.
#
# The upstream image already sets ENTRYPOINT/CMD, the healthcheck and exposes
# 1411/tcp, so the wrapper only restates the port for Aiven's port detection
# (Aiven parses EXPOSE from the Dockerfile, not from the image metadata).
FROM ghcr.io/pocket-id/pocket-id:v2

EXPOSE 1411

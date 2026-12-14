# Aiven Runtime cannot deploy from an `image:` property; it needs a Containerfile
# or Dockerfile. This wraps the upstream cloudflared image so the service can be
# referenced with `build:` in deploy/compose.aiven.yaml.
#
# The upstream image sets ENTRYPOINT ["cloudflared"], so the compose file's
# `command:` (tunnel --no-autoupdate run --token ...) is passed as arguments to
# it, exactly as with the plain `image:` service it replaces.
#
# cloudflared speaks QUIC/TCP to the Cloudflare edge rather than serving HTTP,
# so there is no EXPOSE to declare; Aiven's HTTP ports do not apply to it.
FROM cloudflare/cloudflared:latest

# Image for the LHDS PHI log scrubber (apps/loom-health-scrubber) - LHDS W2-5.
#
# BUILD CONTEXT IS THE APP DIRECTORY:
#
#   docker build -t loom-health-scrubber apps/loom-health-scrubber
#
# The program has no dependencies, so there is no install step and nothing is downloaded.
# It reads log lines on stdin and writes scrubbed lines on stdout:
#
#   <engine log stream> | docker run -i --rm loom-health-scrubber
#
# On a stamp it runs as the engine pod's `scrubber` sidecar with `--input /var/log/loom/engine.fifo`
# (see README "Wiring"); the same image's init container creates the pipe with mkfifo.
FROM node:22-slim

WORKDIR /app
# The scrubber runs `node src/cli.mjs` and never invokes npm or npx. The npm bundled in the base image carries its own
# dependency tree, and Trivy's CRITICAL gate failed on it (cross-spawn 7.0.6, CVE-2026-137199; build-fiab-images runs
# 46778991589 and 46795067589). Remove it, as apps/loom-health-cp (#5593) and apps/fiab-console do.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm
COPY package.json ./
COPY src ./src

USER node
ENTRYPOINT ["node", "/app/src/cli.mjs"]

# Image for the LHDS DICOMweb gateway (apps/loom-health-dicom-gateway, W3-3).
#
# BUILD CONTEXT IS THIS DIRECTORY (matches loom-health-fhir / -scrubber / -dicom):
#
#   docker build -t loom-health-dicom-gateway apps/loom-health-dicom-gateway
#
# Port 8080. Liveness: GET /healthz. Configuration is environment-only; see the
# README. The image holds no clinical data and no secret: the PDP and the per-tenant
# archives are reached over the cluster network, and the Loom token is verified by
# the PDP, not here. Zero runtime dependencies (node:http only).

# ---- build stage -----------------------------------------------------------
FROM node:22-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime stage ---------------------------------------------------------
FROM node:22-slim AS runtime
WORKDIR /app
# The gateway runs `node dist/main.js` (and a node healthcheck) and never invokes npm or npx. The npm bundled in the
# base image carries its own dependency tree, and Trivy's CRITICAL gate failed on it (cross-spawn 7.0.6,
# CVE-2026-137199; build-fiab-images runs 46778991589 and 46795067589). Remove it, as apps/loom-health-cp (#5593) does.
# The build stage keeps npm: it runs `npm ci` and is not shipped.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /root/.npm
ENV NODE_ENV=production
COPY --from=build /build/package.json ./package.json
COPY --from=build /build/dist ./dist

# Built-in non-root node user.
USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

ENTRYPOINT ["node", "dist/main.js"]

LABEL org.opencontainers.image.title="Loom Health DICOMweb Gateway"
LABEL org.opencontainers.image.source="https://github.com/fgarofalo56/csa-inabox"

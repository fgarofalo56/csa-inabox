# CSA Loom report-subscriptions — in-VNet Container App Job image (WS-C2).
# A one-shot Node entrypoint (dist/src/main.js) run once per scheduled execution
# by modules/admin-plane/report-subscriptions-job.bicep. Managed-identity auth
# only (the console UAMI) — no storage keys, no Functions host.
#
# B-FN migration (C3, 2026-08-06): replaces the Y1 Consumption Function
# packaging. The Function-hosted runtime on this estate executes nothing —
# measured 2026-08-06, FunctionExecutionCount (2026-07-25→08-06, P1D Total) sums
# to ZERO for all seven Function Apps in rg-csa-loom-admin-centralus
# (errorCode=Success, 13/13 datapoints with an explicit total of 0.0, none
# absent), and func-rptsub-… indexes no functions at all, so the retired timer
# had never fired. All scheduled compute runs as an in-VNet ACA job.
# Mirrors azure-functions/secret-expiry-monitor.
#
# Build context: azure-functions/report-subscriptions (self-contained).
FROM node:20-bookworm-slim AS build
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:20-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# SC1 (Trivy CRITICAL gate, #5823): pull patched Debian packages (perl etc.) at build
# time; the floating base tag lags the Debian security feed.
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
# The runtime never runs npm; the copy bundled in the base image carries its own
# cross-spawn/tar that Trivy reports as CRITICAL. Remove it (as lineage-extractor does).
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    && rm -rf /root/.npm
COPY --from=build /app/dist ./dist
# Non-root for least privilege (the base image ships a `node` user).
USER node
CMD ["node", "dist/src/main.js"]

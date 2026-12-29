# CSA Loom Console — Next.js multi-stage Dockerfile
# Public brand: Loom Console; repo-internal: fiab-console
#
# Status: SCAFFOLDED — production image per PRP-03

# Read-only XMLA discovery client. Do not trim: ADOMD uses reflection.
# Put the independent probe first for probe-only legacy Docker builds.
FROM mcr.microsoft.com/dotnet/sdk:8.0-alpine AS aas-probe-builder
WORKDIR /probe
COPY tools/aas-probe/AasProbe.csproj tools/aas-probe/Program.cs ./
RUN dotnet publish AasProbe.csproj -c Release -r linux-musl-x64 \
    --self-contained true -p:PublishTrimmed=false -o /out

# Probe-only smoke target; production inherits these same files and libraries.
FROM node:22-alpine AS aas-probe-runtime
RUN apk add --no-cache ca-certificates libgcc libssl3 libstdc++ zlib tzdata krb5
COPY --from=aas-probe-builder /out /app/tools/aas-probe
ENV DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1

# ============================================================
# Stage 1 — dependencies
# ============================================================
# B-SC1' (loom-apex): node 20 "Iron" went END-OF-LIFE 2026-04-30 (nodejs/Release
# schedule.json) and Docker Hub stopped rebuilding every `node:20*` tag on
# 2026-04-22 — the base OS layer can never receive another security patch. All
# Loom node images are on node 22 "Jod" (LTS, EOL 2027-04-30), the same major
# loom-copilot-maf has already been running in production. Bump deliberately.
FROM node:22-alpine AS deps

WORKDIR /app

# pnpm-workspace.yaml carries the CVE-floor overrides for pnpm 10+. It was
# never copied, so even a future pnpm bump would silently drop the floors.
COPY package.json pnpm-lock.yaml* pnpm-workspace.yaml* ./
# Use --no-frozen-lockfile until pnpm-lock.yaml is committed
# (pnpm install --lockfile-only generates it).
RUN npm install -g pnpm@9 && \
    pnpm install --no-frozen-lockfile

# ============================================================
# Stage 2 — builder
# ============================================================
FROM node:22-alpine AS builder

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY . .

ENV NEXT_TELEMETRY_DISABLED=1
# A1 (loom-apex): re-declare the CI-passed build SHA in the BUILDER stage so it
# is visible to `next build` — next.config.mjs wires it into `deploymentId`
# (deploy-skew / ChunkLoadError protection). Previously the ARG existed only in
# the runner stage, i.e. AFTER the build had already run without it.
ARG LOOM_BUILD_SHA=unknown
ENV LOOM_BUILD_SHA=${LOOM_BUILD_SHA}
# The Next build OOMed in the ACR Tasks container (JS heap out of memory) as the
# app grew — give Node a larger old-space heap. 4096 became the ceiling again on
# 2026-07-02 (run cj9h: Mark-Compact 3.6GB → SIGABRT), so 6144; the default ACR
# Tasks agent has 8 GB RAM. 2026-07-16 (runs cjdq/cjds/cjdt/cjdu): the build
# worker started getting cgroup-SIGKILLed at 6144 — with that much old-space,
# V8 grows past what the 8 GB agent can actually give before it feels GC
# pressure (heap + external/webpack buffers + RSS overhead > ceiling). 5120
# forces earlier GC so the TOTAL stays under the agent limit; paired with
# experimental.webpackMemoryOptimizations (next.config.mjs) to keep the JS
# heap itself inside the lower cap.
# 6656 MiB: the codebase grew enough (Phase-3/4) that the `pnpm build` tsc/next
# step consistently V8-heap-aborts (SIGABRT ~4.5-5GB) at 5120 — two ACR builds
# failed in a row (7eb2ee94, 2eaf8656). Safe headroom on the 16 GB loombuild S3
# pool; this is a V8 heap ceiling, not a cgroup SIGKILL. (memory: csa_loom_acr_build_oom_incident)
# 8192 MiB (2026-09-30): the CI `next build` hit the same V8 abort at 6144
# (5477 MB used / 6193 MB committed, compiler worker, SIGABRT), intermittently;
# 6656 was only 512 MiB above that. Every builder of THIS Dockerfile is a
# 16 GB machine: the ACR S3 agent pool (8 vCPU / 16 GB — Learn "Run an ACR
# task on a dedicated agent pool"; loombuild / loombuild2, created --tier S3
# in every console roll/build workflow) or a GitHub ubuntu-latest runner
# (4 vCPU / 16 GB, docker build). 8192 heap + ~2 GB native + ~1 GB next parent
# + OS/buildkit leaves ~3 GB spare — NOT safe on the 8 GB DEFAULT ACR agent,
# which is why the console must stay on the S3 pool (gov-console-roll's
# `bypass_agent_pool` diagnostic builds there on purpose and is documented as
# EXPECTED to fail — that stays true, and more so, at 8192). Kept EQUAL to
# fiab-console-ci.yml's build step; scripts/ci/__tests__/next-build-heap.test.mjs
# pins the floor, the ceiling and the equality.
ENV NODE_OPTIONS=--max-old-space-size=8192
RUN npm install -g pnpm@9 && \
    pnpm build

# Third-party attribution shipped IN the image (rel-T78). Best-effort so a
# registry/network blip never breaks the deploy-critical build (|| true). Emits
# a machine-readable attribution of the PRODUCTION dependency tree, served at
# /third-party-licenses.json. The human-readable THIRD-PARTY-NOTICES.md + the
# viral-copyleft (GPL/AGPL) allowlist GATE are enforced in CI
# (.github/workflows/license-scan.yml → scripts/ci/check-licenses.mjs).
RUN npx --yes license-checker@0.6.3 --production --json \
      --out /app/public/third-party-licenses.json || true

# ============================================================
# Stage 3 — runner (production)
# ============================================================
FROM node:22-alpine AS runner
# Alpine packages in the base image lag behind their security fixes.
RUN apk upgrade --no-cache

WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Runtime V8 heap ceiling. NODE_OPTIONS above is set only in the BUILDER stage,
# so the runner used Node's default old-space limit (~1048 MB, measured from
# the GC traces of 10 crashes in 26 h on 2026-10-20/21: "FATAL ERROR: Reached
# heap limit ... JavaScript heap out of memory", exit 139, NOT an OOMKill; the
# live set after a full GC was ~990-1000 MB against that ~1048 MB limit).
# 1536 MiB is ~75% of the 2Gi container and leaves ~512 MiB for native memory,
# buffers and the off-heap working set. Raising container memory to 4Gi was
# considered and NOT chosen, to avoid doubling cost on min 2 replicas. This buys
# headroom only; it does not find what retains the ~1 GB (see lib/perf/mem-log.ts).
# Pinned by scripts/ci/__tests__/console-runner-heap.test.mjs.
ENV NODE_OPTIONS=--max-old-space-size=1536

# AAS XMLA probe: same libraries and files as the aas-probe-runtime smoke
# stage above. The runner keeps its own node:22-alpine FROM (the
# preflight/Trivy regression tests pin `FROM node:... AS runner`).
RUN apk add --no-cache ca-certificates libgcc libssl3 libstdc++ zlib tzdata krb5
COPY --from=aas-probe-builder /out /app/tools/aas-probe
ENV DOTNET_SYSTEM_GLOBALIZATION_INVARIANT=1

# B-SC1' (loom-apex): drop the bundled npm/npx from the RUNTIME image.
# The console runs `node server.js` (Next standalone) and never shells out to
# npm or npx — the stdio MCP servers that do use npx run in the SEPARATE
# loom-mcp-bridge image. npm vendors its own copy of node-tar under
# /usr/local/lib/node_modules/npm/node_modules/tar, which is what the Trivy
# CRITICAL gate flagged as CVE-2026-59873 (node-tar gzip-bomb DoS, fixed in
# tar 7.5.19 — first shipped by npm 11.18.0, which no node base image bundles
# yet: node 22.23.1 -> npm 10.9.8 -> tar 7.5.11, node 26.5.0 -> npm 11.17.0 ->
# tar 7.5.16, both verified against registry.npmjs.org). Deleting an unused
# package manager from a production runtime removes the vulnerable code
# outright instead of suppressing the finding, and shrinks the attack surface.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

# Build-time marker — populated by CI from --build-arg LOOM_BUILD_SHA=...
# Embeds the git SHA into the image itself and stamps /public/build-marker.txt
# so deploy-validation can definitively prove which build is serving.
ARG LOOM_BUILD_SHA=unknown
ARG LOOM_BUILD_TIMESTAMP=unknown
ENV LOOM_BUILD_SHA=${LOOM_BUILD_SHA}
ENV LOOM_BUILD_TIMESTAMP=${LOOM_BUILD_TIMESTAMP}

# Optional: bundle the Pylance-grade Python language server (pylsp + pyright)
# into the image for the Data Science notebook variant. Off by default so the
# base Console image stays lean; CI builds the notebook image with
# `--build-arg LOOM_INCLUDE_PYLSP=true`. At runtime the bridge only spawns pylsp
# when LOOM_PYLSP_ENABLED is set (see instrumentation.ts), so an image built
# without this layer simply reports lspAvailable:false and falls back to
# Monaco's built-in completions. pandas/numpy give real member completions for
# `import pandas as pd; pd.read_` via pandas-stubs that pyright reads.
ARG LOOM_INCLUDE_PYLSP=false
RUN if [ "$LOOM_INCLUDE_PYLSP" = "true" ]; then \
      apk add --no-cache python3 py3-pip && \
      pip3 install --no-cache-dir --break-system-packages \
        "python-lsp-server[all]>=1.11.0" \
        "pyright>=1.1.350" \
        "pandas-stubs>=2.2.0" \
        pandas numpy && \
      ln -sf "$(command -v python3)" /usr/local/bin/python3 ; \
    fi
ENV LOOM_PYLSP_PYTHON=python3

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
# Repo-hosted app-bundle sample datasets. They live inside the fiab-console
# package (so they're in the Docker build context) but are NOT part of Next's
# traced standalone output, so copy them explicitly next to server.js. At
# runtime lib/apps/repo-datasets.ts reads them from <cwd>/samples/app-data and
# the install provisioner uploads them into the tenant's own ADLS.
COPY --from=builder --chown=nextjs:nodejs /app/samples ./samples

# In-product Copilot RAG corpus — repo-root docs/ + PRPs/ are OUTSIDE this
# build context, so scripts/csa-loom/stage-copilot-corpus.sh stages a markdown
# copy into ./copilot-corpus BEFORE the build. It's not part of Next's traced
# standalone output, so copy it explicitly next to server.js; lib/azure/
# loom-docs-index.ts reads <cwd>/copilot-corpus to build the loom-docs index.
COPY --from=builder --chown=nextjs:nodejs /app/copilot-corpus ./copilot-corpus

# Bundled compiled ARM template for the user-delegated DLZ deploy. The ~3.4MB
# compiled platform/fiab/bicep/main.json (committed under deploy-templates/) lets
# the Setup Wizard submit the subscription-scoped deployment with the template
# INLINE (properties.template) — no storage account, no templateLink, no SAS,
# which is what Gov ARM requires. It's not part of Next's traced standalone
# output, so copy it explicitly next to server.js; lib/setup/user-arm-deploy.ts
# reads <cwd>/deploy-templates/main.json.
COPY --from=builder --chown=nextjs:nodejs /app/deploy-templates ./deploy-templates

# Overwrite any source-tree marker with one stamped at build time.
# Validator probes /build-marker.txt and grep's for sha=<expected>.
#
# The same step records WHEN this image was built, in ISO-8601 UTC, beside
# server.js (#4798). The brain security graph is committed and baked into the
# image, so a graph in an image built N days ago is at least N days old, and
# lib/brain/security/extract/artifact.ts refuses a graph from an image older
# than 90 days. That refusal is sound; a pass is NOT a freshness proof, because a
# fresh build of an old ref passes. The build-marker written on the same line
# (and server.js) mark this directory as a built image, so a runtime that finds
# them without this date refuses rather than treating itself as a dev run.
# The date is computed HERE, not passed as a build-arg, so every build
# path that uses this Dockerfile gets it with no workflow plumbing, and it is
# never committed (a committed timestamp conflicted between every pair of PRs).
# Written as root before USER, so the runtime user can read it but not rewrite
# it. The file name is pinned by lib/brain/security/extract/build-date.ts.
# A build that reuses a cached layer (same sha AND stamp args) records the
# cached layer's date, which is never LATER than the truth, so a cache hit can
# only make the refusal fire early, never late.
RUN echo "loom-build-marker sha=${LOOM_BUILD_SHA} stamp=${LOOM_BUILD_TIMESTAMP} token=LOOM_LIVE_BUILD" > /app/public/build-marker.txt && \
    chown nextjs:nodejs /app/public/build-marker.txt && \
    date -u +%Y-%m-%dT%H:%M:%SZ > /app/loom-image-built-at.txt

USER nextjs

EXPOSE 3000

ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

CMD ["node", "server.js"]

# Labels for ACR + supply-chain
LABEL org.opencontainers.image.title="Loom Console"
LABEL org.opencontainers.image.description="CSA Loom Console — Microsoft Fabric experience for Azure tenants"
LABEL org.opencontainers.image.source="https://github.com/fgarofalo56/csa-inabox"
LABEL org.opencontainers.image.licenses="MIT"
LABEL csa.loom.component="console"
LABEL csa.loom.version="0.1.0-scaffold"

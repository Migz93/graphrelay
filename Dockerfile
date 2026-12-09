# Pin the Node 22 toolchain. Keep the Debian glibc update until the upstream
# base includes the fix for CVE-2026-136270.
FROM node:22-trixie-slim@sha256:8aab0e10f343ab58893adc2250a47ec2bd1d3bf0d255e2d971a3045abbaea4e1 AS base
RUN apt-get update \
  && apt-get install -y --no-install-recommends --only-upgrade libc6 libc-bin \
  && for package in libc6 libc-bin; do \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge "2.41-12+deb13u6" || exit 1; \
  done \
  && rm -rf /var/lib/apt/lists/*

FROM base AS build
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM base AS runtime
ARG COMMIT_SHA=local
ARG BUILD_CHANNEL=custom
LABEL org.opencontainers.image.revision=$COMMIT_SHA
WORKDIR /app
ENV NODE_ENV=production PORT=9304 DATA_DIR=/config COMMIT_SHA=$COMMIT_SHA BUILD_CHANNEL=$BUILD_CHANNEL
# Require Debian's fixes for CVE-2026-124851, CVE-2026-85091 and CVE-2025-6020.
RUN apt-get update \
  && apt-get install -y --no-install-recommends libzstd1 zlib1g libpam0g libpam-runtime libpam-modules libpam-modules-bin \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' libzstd1)" ge "1.5.7+dfsg-1+deb13u1" \
  && dpkg --compare-versions "$(dpkg-query -W -f='${Version}' zlib1g)" ge "1:1.3.dfsg+really1.3.1-1+deb13u1" \
  && for package in libpam0g libpam-runtime libpam-modules libpam-modules-bin; do \
    dpkg --compare-versions "$(dpkg-query -W -f='${Version}' "$package")" ge "1.7.0-5" || exit 1; \
  done \
  && rm -rf /var/lib/apt/lists/*
# The runtime starts Node directly. Keep package managers in the build stage only.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn-v* \
  && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN mkdir /config && chown node:node /config
USER node
EXPOSE 9304
HEALTHCHECK --interval=15s --timeout=3s CMD node -e 'fetch("http://127.0.0.1:"+process.env.PORT+"/api/health").then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))'
CMD ["node", "dist/server/index.js"]

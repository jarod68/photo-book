FROM node:26-alpine

WORKDIR /app

# Copy manifests first — layer is cached unless dependencies change
COPY package.json package-lock.json ./

# Apply latest OS security patches, install production dependencies only.
# sharp ships a prebuilt musl binary for Alpine — no system libvips needed.
# Remove npm after install: not needed at runtime, eliminates bundled CVEs.
RUN apk upgrade --no-cache \
  && npm ci --omit=dev \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
            /usr/local/lib/node_modules/corepack /usr/local/bin/corepack

# Bundled application — built by `npm run build` before docker build
COPY dist/server.js ./server.js
COPY dist/public/   ./public/

# Build stamp shown in a page corner (utils/build-tag.js), so a tester knows
# which commit they are looking at (QA) before promoting it to prod, and the
# release it follows (GIT_VERSION: "v1.4.0", or "v1.4.0+3" three commits
# later; promote.yml adds public/release.json when it names a release).
ARG GIT_SHA=dev
ARG GIT_VERSION=
RUN printf '{"sha":"%s","version":"%s"}\n' "$GIT_SHA" "$GIT_VERSION" > public/version.json

# Create volume mount points and transfer full ownership to the node user (uid 1000)
# node_modules/ was created by root during npm ci — chown covers it too
RUN mkdir -p photos public/previews public/medium \
  && chown -R node:node /app

# Runs as the unprivileged node user (uid 1000); on Kubernetes the pod's
# securityContext (runAsUser / fsGroup 1000) makes the volumes writable.
USER node

EXPOSE 3000

CMD ["node", "server.js"]

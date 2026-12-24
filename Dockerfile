FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci --no-audit --no-fund
COPY src ./src
RUN npx prisma generate && npm run build
# The client tree compiles alongside the server: `test/lobby-pane.test.js` drives
# the pane and the share panel through their COMPILED output (client/build), the
# same bytes webpack bundles into public/. The runtime stage serves public/ only,
# so this stage's build output never ships - it exists for the suite that runs in
# the runtime stage below.
COPY client/package.json client/package-lock.json client/tsconfig.json ./client/
COPY client/src ./client/src
RUN cd client && npm ci --no-audit --no-fund && npx tsc -p tsconfig.json

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production
# Prisma 7 is Rust-free: there is no query-engine .so to link, so libssl3 is no longer
# what the client needs. It stays because `openssl` the CLI is still present for the
# entrypoint's key generation, and better-sqlite3's prebuilt binding is self-contained.
# curl: absent from the base image, and with no published host ports every check runs inside
# this container. `ps` is NOT available here, which is why the scripts use curl and /proc.
# iproute2 is only a RECOMMENDED dependency of wireguard-tools, so --no-install-recommends
# does not pull it; without `ip`, wg-quick fails.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl openssl wireguard iproute2 \
      libssl3 \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json prisma.config.ts ./
COPY prisma ./prisma
RUN npm ci --omit=dev --no-audit --no-fund
COPY --from=build /app/dist ./dist
# The suite runs inside this image (verify.sh §0), which is the point of it: the container's
# Node is 22.23.3 and the host's is 24.x, and a rules suite is only worth what it proves about
# the runtime that actually ships. Nothing here needs a dev dependency - test/*.test.js requires
# ../dist/* plus node:test, and every module it loads reaches only production dependencies. The
# generated Prisma client and prisma/ itself are already in this stage (the generate step above),
# so a DB-writing test can push its own throwaway schema.
COPY test ./test
COPY public ./public
# The suite's DOM-level tests import the client's compiled modules, so the build
# stage's client output rides along (it is not served: public/ is what ships).
COPY --from=build /app/client/build ./client/build
# about.html (a shipped page) advertises "the design and the wire protocol live in the
# repository" and renders clickable ./docs/*.md links from /about.html, so each resolves to
# /docs/<name>.md. Serve them: a page whose own links 404 is worse than one that never claimed
# they existed. docs/ carries no hostname/IP/secret (checked), so publishing it is safe.
COPY docs ./public/docs
COPY wireguard/wg0.conf.template /etc/wireguard/wg0.conf.template
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
EXPOSE 80
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist/server.js"]

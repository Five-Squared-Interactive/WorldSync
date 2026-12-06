# The WorldSync processes — a rendezvous or an instance — as one image.
#
# Self-contained on purpose. The first deploy templates bind-mounted the
# monorepo checkout and resolved `ws` through the host's node_modules, which
# works only when pnpm's symlinks resolve at the mount path. On a Windows
# checkout they are absolute host paths and the container finds nothing:
#
#   Cannot find package 'ws' imported from /repo/packages/worldsync/bin/instance.mjs
#
# An image that carries its own `ws` runs the same everywhere, and needs no
# node or pnpm on the box at all.
#
# Two stages, as the publish service does: build compiles the engine with its
# dev toolchain, runtime ships dist/, bin/ and exactly one dependency. Which
# process runs is the compose file's `command`.
# ---- build ----------------------------------------------------------------
FROM node:20-alpine AS build
WORKDIR /pkg
COPY package.json tsconfig.json ./
# The compiler and types come from devDependencies; `ws` is an optional peer
# and is installed where it is used, in the runtime stage.
RUN npm install --no-audit --no-fund --ignore-scripts
COPY src/ ./src/
COPY hosts/ ./hosts/
RUN npx tsc -p tsconfig.json
# ---- runtime --------------------------------------------------------------
FROM node:20-alpine
WORKDIR /pkg
# NOT the package's own package.json: that one declares `ws` as an optional
# peer and lists a compiler and a test runner as devDependencies, and the first
# build of this stage installed the seven dev packages and never `ws` — the
# bin then failed with ERR_MODULE_NOT_FOUND inside the very image meant to fix
# that error. A manifest written here says exactly what runs: one dependency.
RUN echo '{"name":"worldsync-process","private":true,"type":"module","dependencies":{"ws":"^8.21.3"}}' > package.json \
 && npm install --no-audit --no-fund --omit=dev
COPY --from=build /pkg/dist/ ./dist/
COPY bin/ ./bin/
# Default to the instance; the rendezvous template overrides `command`.
CMD ["node", "bin/instance.mjs"]

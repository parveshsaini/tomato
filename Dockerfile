# Two images: one for every service but the embedder, and one for the embedder, whose library is
# large. deploy/compose.yaml says which service each container runs.

# The version pnpm installs for this project. A test compares the two.
FROM node:24.24.0-trixie-slim AS base

FROM base AS build
WORKDIR /app
# Takes the pnpm version from package.json.
RUN corepack enable
COPY . .

FROM build AS build-services
# The models may be here already, but only the other image needs them.
RUN rm -rf apps/embedder/models
RUN pnpm install --prod --frozen-lockfile --filter "!@tomato/embedder"

FROM build AS build-embedder
RUN pnpm install --prod --frozen-lockfile --filter "@tomato/embedder..."
# Puts the models inside, so that a container starts without the internet.
RUN node apps/embedder/src/download.ts

FROM base AS run
# Gives this repository's workflows access to the image on GitHub.
LABEL org.opencontainers.image.source=https://github.com/parveshsaini/tomato
WORKDIR /app
ENV NODE_ENV=production HOST=0.0.0.0
USER node

FROM run AS embedder
COPY --from=build-embedder /app .

# The last one is built if nobody names another.
FROM run AS services
COPY --from=build-services /app .

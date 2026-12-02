# Bastion — multi-stage build
# Stage 1: build the Vite React SPA
FROM node:20-alpine AS ui-build
WORKDIR /ui
COPY ui/package*.json ./
RUN npm install
COPY ui/ .
RUN npm run build

# Stage 2: compile TypeScript
FROM node:20-alpine AS ts-build
WORKDIR /app
COPY package*.json ./
RUN npm install
COPY tsconfig.json .
COPY src/ src/
RUN npm run build

# Stage 3: production runtime
FROM node:20-alpine AS runtime
# git runs here ONLY on the Bastion's own repositories: the deployment checkout
# (/bos-src, owned by whoever cloned it — the operator's account under a local
# compose) and the Bastion's mirror of it. Never `safe.directory '*'`: git on a
# user's checkout runs in that user's sandbox (src/user-sandbox.ts), because
# the Bastion is root and a checkout's own .git/config can make git run anything.
RUN apk add --no-cache git && \
    git config --global --add safe.directory /bos-src
WORKDIR /app
COPY package*.json ./
RUN npm install --omit=dev
COPY --from=ts-build /app/dist ./dist
COPY --from=ui-build /ui/dist ./ui/dist

EXPOSE 3000
CMD ["node", "dist/index.js"]

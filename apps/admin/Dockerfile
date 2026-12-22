# Upande Cloud Admin (superadmin panel) — production image (static SPA served by nginx).
#
# This image is RUNTIME-configurable: the API URL is NOT baked at build time.
# At container start, docker-entrypoint.sh writes /usr/share/nginx/html/config.js
# from the UPANDE_API_URL env var, exposing window.__UPANDE_CONFIG__.apiUrl to the
# app. That lets ONE published image serve any domain (set by upandectl / the
# operator), so CI can build a single generic image and push it to a registry.

# ---------- build stage ----------
FROM node:24-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json* ./
# BuildKit cache mount: keeps npm's download cache on the build host between
# builds, so a dependency change only fetches what's new. Not baked into the image.
RUN --mount=type=cache,target=/root/.npm \
    npm install --prefer-offline --no-audit --no-fund
COPY . .
RUN npm run build

# ---------- runtime stage ----------
FROM nginx:1.27-alpine AS runtime
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
COPY docker-entrypoint.sh /docker-entrypoint.d/40-upande-config.sh
RUN chmod +x /docker-entrypoint.d/40-upande-config.sh
EXPOSE 80
# The stock nginx image runs scripts in /docker-entrypoint.d/ before starting,
# so we don't override CMD/ENTRYPOINT.

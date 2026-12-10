# syntax=docker/dockerfile:1
# m-ai-a server image: API + widget bundle + admin console in one process.

FROM node:26-bookworm-slim AS build
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=true
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
# Fixes of dependencies that pnpm applies at install (patchedDependencies in pnpm-workspace.yaml).
COPY patches patches
# Node.js 25+ no longer bundles corepack: install the pnpm that package.json pins.
RUN npm install -g "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1].split('+')[0]")"
COPY packages/protocol/package.json packages/protocol/
COPY packages/widget/package.json packages/widget/
COPY apps/server/package.json apps/server/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages packages
COPY apps apps
COPY scripts/copy-patched.mjs scripts/copy-patched.mjs
# pnpm also links each workspace package into node_modules/.pnpm/node_modules by its path here;
# the server's own link points into /src, which the image does not have: drop links that leave /out.
# `pnpm deploy` copies packages from the store without the fixes pnpm applied at install (patches/): each
# package of patchedDependencies is copied (scripts/copy-patched.mjs) from the install above onto the one the
# server resolves in /out, and the build stops if the HTML parser is not the fixed one.
RUN pnpm -r build \
 && pnpm --filter ./apps/server deploy --prod --legacy /out \
 && node scripts/copy-patched.mjs /src/apps/server /out \
 && node -e "const { parse } = require('/out/node_modules/node-html-parser'); const r = parse('<div><main><section><div><span>x</div><p>y</p></section></main></div>', { closeAllByClosing: true }); if (!r.querySelector('main p')) { console.error('node-html-parser is not patched: see patches/'); process.exit(1); } console.log('patched parser OK');" \
 && find /out -type l -exec sh -c 'case "$(readlink -f "$1")" in /out/*) ;; *) rm "$1" ;; esac' _ {} \; \
 && cp -r packages/widget/dist /out/widget

FROM node:26-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/Kukutx/m-ai-a" \
      org.opencontainers.image.description="Embeddable, model-agnostic AI assistant" \
      org.opencontainers.image.licenses="Apache-2.0"
ENV NODE_ENV=production HOST=0.0.0.0 PORT=8787 WIDGET_DIST_DIR=/app/widget
WORKDIR /app
COPY --from=build --chown=node:node /out /app
USER node
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/main.js"]

# OpenG2P MCP server image.
#
#   docker build -f docker/mcp-server/Dockerfile -t openg2p/openg2p-mcp-server:develop .
#
# Code only — the wiki is NOT baked in. At runtime the Helm chart's init
# container copies a wiki content image (openg2p/openg2p-wiki-content, built from
# the g2p-wiki repo) into /wiki. The embedding model is baked in so the pod
# never downloads anything at runtime.

FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
# Full install: the server runs TypeScript through tsx (a dev dependency).
RUN npm ci --no-audit --no-fund && npm cache clean --force

FROM deps AS model
# Pre-download bge-small-en-v1.5 (~33 MB) used for query embeddings.
RUN node -e "import('@xenova/transformers').then(async ({ pipeline, env }) => { env.cacheDir = '/app/models'; await pipeline('feature-extraction', 'Xenova/bge-small-en-v1.5'); console.log('model cached'); })"

FROM node:22-bookworm-slim
LABEL org.opencontainers.image.title="OpenG2P MCP server" \
      org.opencontainers.image.source="https://github.com/OpenG2P/g2p-advisor" \
      org.opencontainers.image.licenses="MPL-2.0"
WORKDIR /app
ENV NODE_ENV=production \
    MCP_HOST=0.0.0.0 \
    MCP_PORT=3333 \
    MCP_DATA_DIR=/data \
    WIKI_PATH=/wiki \
    WIKI_EMBEDDINGS_PATH=/wiki/embeddings/wiki-embeddings.json \
    TRANSFORMERS_CACHE=/app/models \
    TRANSFORMERS_OFFLINE=1
COPY --from=deps /app/node_modules ./node_modules
COPY --from=model /app/models ./models
COPY package.json tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
RUN mkdir -p /data /wiki && chown -R node:node /data /wiki
USER node
EXPOSE 3333
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:'+process.env.MCP_PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node_modules/.bin/tsx", "--conditions=react-server", "scripts/mcp-server.ts"]

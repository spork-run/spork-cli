# syntax=docker/dockerfile:1
FROM node:24-alpine AS builder
WORKDIR /build
COPY package*.json tsconfig.json ./
COPY src ./src
RUN npm install --no-audit --no-fund && npm run build && npm prune --omit=dev

FROM node:24-alpine

LABEL org.opencontainers.image.title="Spork CLI" \
      org.opencontainers.image.description="CLI for Spork's 8 web and media APIs (screenshots, HTML to PDF, Markdown, JSON, background removal, image transforms, Whisper audio, FLUX.2)." \
      org.opencontainers.image.url="https://spork.run/sdk/cli" \
      org.opencontainers.image.source="https://github.com/spork-run/spork-cli" \
      org.opencontainers.image.licenses="MIT"

WORKDIR /app
COPY --from=builder /build/package.json ./
COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/dist ./dist
RUN chmod +x /app/dist/cli.js && ln -sf /app/dist/cli.js /usr/local/bin/spork

USER node
WORKDIR /work
ENTRYPOINT ["spork"]
CMD ["--help"]

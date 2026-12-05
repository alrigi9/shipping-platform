FROM node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392
WORKDIR /app
COPY --chmod=644 package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=1001:1001 server ./server
COPY --chown=1001:1001 public ./public
USER 1001:1001
EXPOSE 3000
CMD ["node", "server/index.js"]

FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
COPY scripts ./scripts
ENV PORT=8080 HOST=0.0.0.0 DB_PATH=/data/token-observability.db
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK CMD wget -qO- http://127.0.0.1:8080/api/public/health || exit 1
CMD ["node", "server/index.js"]

FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY server ./server
COPY public ./public
COPY scripts ./scripts
# 未设置 DATABASE_URL 时使用嵌入式 PGlite，数据保存在 /data/pglite
ENV PORT=8080 HOST=0.0.0.0 PGLITE_DIR=/data/pglite
VOLUME ["/data"]
EXPOSE 8080
HEALTHCHECK CMD wget -qO- http://127.0.0.1:8080/api/public/health || exit 1
CMD ["node", "server/index.js"]

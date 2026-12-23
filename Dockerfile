# The image already contains Chromium and its system libraries.
# Its version must match "playwright" in package-lock.json.
FROM mcr.microsoft.com/playwright:v1.66.1-noble
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
RUN mkdir /data && chown pwuser /data
USER pwuser
VOLUME /data
EXPOSE 3000
CMD ["node", "--import", "tsx", "src/server.ts"]

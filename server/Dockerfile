FROM mcr.microsoft.com/playwright:v1.48.0-jammy
WORKDIR /app
COPY package.json ./
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install --omit=dev --ignore-scripts && npm rebuild sharp
COPY serializer.js server.js ./
# Extra fonts so captured pages render with sensible fallbacks
RUN apt-get update && apt-get install -y --no-install-recommends fonts-inter fonts-noto-color-emoji fonts-noto-cjk && rm -rf /var/lib/apt/lists/*
ENV PORT=8787
EXPOSE 8787
USER pwuser
CMD ["node", "server.js"]

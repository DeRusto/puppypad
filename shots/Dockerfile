# Version must match playwright-core in package.json
FROM mcr.microsoft.com/playwright:v1.66.0-resolute
WORKDIR /shots
COPY package.json ./
RUN npm install --omit=dev
COPY worker.js ./
USER pwuser
CMD ["node", "worker.js"]

FROM node:22-slim

WORKDIR /app

COPY package.json bun.lock* package-lock.json* ./
RUN npm install

COPY tsconfig.json server.ts favicon.jpg ./
COPY src/ ./src/
COPY face/ ./face/

RUN npm run build \
  && groupadd --system --gid 1001 jarvis \
  && useradd --system --uid 1001 --gid jarvis --no-create-home jarvis \
  && mkdir -p /app/data/vault /app/workspace_files \
  && chown -R jarvis:jarvis /app

ENV NODE_ENV=production
ENV PORT=7860

EXPOSE 7860

USER jarvis

CMD ["npm", "start"]


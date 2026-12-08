FROM node:22-slim

WORKDIR /app

COPY package.json bun.lock* package-lock.json* ./
RUN npm install

COPY tsconfig.json server.ts favicon.jpg ./
COPY src/ ./src/
COPY face/ ./face/

RUN npm run build && mkdir -p /app/workspace_files

ENV NODE_ENV=production
ENV PORT=7860

EXPOSE 7860

CMD ["npm", "start"]

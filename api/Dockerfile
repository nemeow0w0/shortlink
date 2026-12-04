FROM node:26-alpine3.24
RUN apk upgrade --no-cache

WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY index.js ./

ENV PORT=3000
EXPOSE 3000

HEALTHCHECK --interval=10s CMD wget -qO- http://127.0.0.1:3000/health || exit 1


USER node

CMD [ "node", "index.js" ]
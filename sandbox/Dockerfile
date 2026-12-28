FROM node@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498

WORKDIR /app

COPY --chown=node:node --chmod=0444 package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY --chown=node:node --chmod=0444 runner.js ./

USER node

ENTRYPOINT ["node", "runner.js"]

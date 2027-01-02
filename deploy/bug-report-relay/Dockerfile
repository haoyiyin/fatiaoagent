FROM node:24-slim

# Inside a container the service must bind all interfaces so the host port
# mapping (restricted to 127.0.0.1 in docker-compose.yml) can reach it.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4190

WORKDIR /app

COPY --chown=node:node relay.mjs server.mjs ./

USER node

EXPOSE 4190

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '4190') + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.mjs"]

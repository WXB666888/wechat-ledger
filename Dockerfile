# 微信记账机器人（纯出站，无 web 端口，无 docker.sock）
FROM node:24-alpine

WORKDIR /app

# bot.js 使用 Node 内置 fetch / FormData / crypto，无需第三方依赖
COPY src/bot.js ./

ENV NODE_ENV=production \
    TZ=Asia/Shanghai \
    DATA_DIR=/app/data \
    CONFIG_FILE=/app/config.json

RUN mkdir -p /app/data

CMD ["node", "/app/bot.js"]

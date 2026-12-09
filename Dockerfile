# ---- 构建阶段：Node 22 生成可复现图样并构建发布版 ----
FROM node:22-bookworm-slim AS builder
WORKDIR /app

# 依赖安装（使用国内镜像源）
COPY package*.json ./
RUN npm config set registry https://registry.npmmirror.com && npm ci --no-audit --no-fund

# 复制源码与图样生成器
COPY . .
# 生成 3 张 16384×12288 合成图纸及多尺度瓦片（固定随机种子，可复现）
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pil fonts-wqy-zenhei \
    && rm -rf /var/lib/apt/lists/*
RUN python3 scripts/generate_drawings.py

# 发布版构建（tsc + vite build -> /app/dist）
RUN npm run build

# ---- 运行阶段：nginx 托管静态发布版 ----
FROM nginx:1.27-bookworm
COPY --from=builder /app/dist /usr/share/nginx/html
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
EXPOSE 80
# nginx debian 镜像默认不含 wget/curl，用 bash 内置 /dev/tcp 做存活探测
HEALTHCHECK --interval=15s --timeout=3s CMD bash -c 'exec 3<>/dev/tcp/127.0.0.1/80 && printf "GET /tiles/manifest.json HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n" >&3 && grep -q "200 OK" <&3' || exit 1
CMD ["nginx", "-g", "daemon off;"]

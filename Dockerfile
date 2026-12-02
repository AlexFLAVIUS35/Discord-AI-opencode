# Stage 1: Dependencies
FROM node:22-alpine AS deps
WORKDIR /app
COPY package*.json ./
RUN apk add --no-cache python3 make g++ \
    && npm ci --omit=dev

# Stage 2: Build the bot
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN apk add --no-cache python3 make g++ \
    && npm ci
COPY . .
RUN npm run build

# Stage 3: Build local Whisper CPU runtime
FROM node:22-alpine AS whisper-build
RUN apk add --no-cache build-base cmake git ffmpeg-dev ca-certificates
ARG WHISPER_CPP_VERSION=v1.9.6
WORKDIR /tmp
RUN git clone --depth 1 --branch "$WHISPER_CPP_VERSION" https://github.com/ggml-org/whisper.cpp.git
WORKDIR /tmp/whisper.cpp
RUN cmake -B build \
      -DCMAKE_BUILD_TYPE=Release \
      -DBUILD_SHARED_LIBS=OFF \
      -DWHISPER_BUILD_TESTS=OFF \
      -DWHISPER_BUILD_EXAMPLES=ON \
      -DWHISPER_BUILD_SERVER=OFF \
      -DWHISPER_COMMON_FFMPEG=ON \
      -DGGML_NATIVE=OFF \
    && cmake --build build --config Release -j2 --target whisper-cli
RUN mkdir -p /opt/whisper/models \
    && wget -q -O /opt/whisper/models/ggml-tiny.bin https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin \
    && echo "bd577a113a864445d4c299885e0cb97d4ba92b5f  /opt/whisper/models/ggml-tiny.bin" | sha1sum -c -

# Stage 4: Production
FROM node:22-alpine AS production

RUN apk add --no-cache tini libstdc++ libgcc ffmpeg-libs \
    && npm install -g @opencode/cli@2.4.3

RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001 -G nodejs

WORKDIR /app

COPY --from=deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./
COPY --from=whisper-build /tmp/whisper.cpp/build/bin/whisper-cli /usr/local/bin/whisper-cli
COPY --from=whisper-build /opt/whisper/models/ggml-tiny.bin /opt/whisper/models/ggml-tiny.bin

ENV WHISPER_CPP_PATH=/usr/local/bin/whisper-cli \
    WHISPER_MODEL_PATH=/opt/whisper/models/ggml-tiny.bin \
    WHISPER_THREADS=2

RUN mkdir -p /app/data && chown -R nodejs:nodejs /app

USER nodejs

ENTRYPOINT ["/sbin/tini", "-s", "--"]
CMD ["node", "dist/src/cli.js", "start"]

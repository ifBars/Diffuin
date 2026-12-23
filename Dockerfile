FROM oven/bun:1.3.5 AS build
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends g++ make python3 \
    && rm -rf /var/lib/apt/lists/*
# Native packages need real Node: without it, Bun runs the latest node-gyp itself, which breaks.
COPY --from=node:24-trixie-slim /usr/local/bin/node /usr/local/bin/node
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY tsconfig.json ./
COPY src ./src
COPY skills ./skills
RUN bun run build

FROM debian:trixie-slim AS spark
ARG SPARK_VERSION=0.9.1
ARG SPARK_LINUX_X64_SHA256=c18d2235e2b040fea04ce1938f96e8c133da8cd3e19fafd758dced1ad90457c1
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl unzip \
    && rm -rf /var/lib/apt/lists/* \
    && curl --fail --location --retry 3 \
      "https://github.com/ifBars/codex-spark-agent/releases/download/v${SPARK_VERSION}/spark-${SPARK_VERSION}-linux-x64.zip" \
      --output /tmp/spark.zip \
    && echo "${SPARK_LINUX_X64_SHA256}  /tmp/spark.zip" | sha256sum --check --strict \
    && unzip -q /tmp/spark.zip -d /tmp/spark \
    && install -m 0755 /tmp/spark/spark /usr/local/bin/spark

FROM mcr.microsoft.com/dotnet/sdk:8.0-bookworm-slim AS ilspy
RUN dotnet tool install ilspycmd --version 9.1.0.7988 --tool-path /opt/ilspy

FROM mcr.microsoft.com/dotnet/runtime:8.0-bookworm-slim AS dotnet-runtime

FROM node:24-trixie-slim AS runtime
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git ripgrep tini libstdc++6 libssl3t64 zlib1g \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production \
    XDG_DATA_HOME="/data/spark-data" \
    DOTNET_ROOT="/usr/share/dotnet" \
    DOTNET_CLI_TELEMETRY_OPTOUT="1" \
    DOTNET_SYSTEM_GLOBALIZATION_INVARIANT="1" \
    PATH="/opt/ilspy:/usr/share/dotnet:/app/node_modules/.bin:${PATH}"
COPY --from=dotnet-runtime /usr/share/dotnet /usr/share/dotnet
COPY --from=ilspy /opt/ilspy /opt/ilspy
COPY references.json ./references.json
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/skills ./skills
COPY --from=spark /usr/local/bin/spark /usr/local/bin/spark
RUN mkdir -p /data/claude-home /data/codex-home /data/spark-data /data/workspaces \
    && chown -R node:node /app /data \
    && spark --version
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "dist/src/main.js"]

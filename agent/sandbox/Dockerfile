FROM node:24.24.0-bookworm-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends git \
    && rm -rf /var/lib/apt/lists/*
COPY fake-runner.mjs /opt/agent/fake-runner.mjs
WORKDIR /workspace

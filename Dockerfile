FROM node:26-trixie-slim AS build

WORKDIR /app

ARG UJIMU_LLM_WIKI_REPO=https://github.com/kindalus/skills.git
ARG UJIMU_LLM_WIKI_REF=
ARG UJIMU_LLM_WIKI_SUBDIR=skills/llm-wiki
ENV UJIMU_LLM_WIKI_REPO=${UJIMU_LLM_WIKI_REPO}
ENV UJIMU_LLM_WIKI_REF=${UJIMU_LLM_WIKI_REF}
ENV UJIMU_LLM_WIKI_SUBDIR=${UJIMU_LLM_WIKI_SUBDIR}

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
# onnxruntime-node downloads ~316 MB of CUDA providers on linux/x64; Ujimu runs on CPU only.
ENV ONNXRUNTIME_NODE_INSTALL=skip
RUN npm ci

COPY . .
RUN npm run build
# Fails the build when the pinned llm-wiki indexer no longer matches what Ujimu reads and installs.
RUN node scripts/check-llm-wiki-index.mjs config/pi/skills/llm-wiki server/utils/chat/wiki-excerpts.ts config/llm-wiki-index/requirements.txt

FROM node:26-trixie-slim AS wiki-index

# uv is a build-time tool only; the runtime calls the venv Python directly.
COPY --from=ghcr.io/astral-sh/uv:0.13.13@sha256:b22461f453ec935bce4a4c3f81f6a0b108868936a28d19ba268187a561bb27af /uv /bin/
ENV UV_PYTHON_DOWNLOADS=0
ENV UV_COMPILE_BYTECODE=1

RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 \
  && rm -rf /var/lib/apt/lists/*

COPY config/llm-wiki-index/requirements.txt /tmp/llm-wiki-index-requirements.txt
RUN uv venv --python /usr/bin/python3 /opt/llm-wiki-index \
  && uv pip install --require-hashes --no-cache --python /opt/llm-wiki-index/bin/python -r /tmp/llm-wiki-index-requirements.txt

FROM node:26-trixie-slim AS runtime

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV TZ=Africa/Luanda
ENV UJIMU_DATA_DIR=/home/ujimu/.local/share/ujimu
ENV UJIMU_CONFIG_DIR=/home/ujimu/.config/ujimu
ENV UJIMU_PI_BUNDLE_DIR=/app/config/pi

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    coreutils \
    ocrmypdf \
    poppler-utils \
    python3-pil \
    qpdf \
    ripgrep \
    tesseract-ocr \
    tesseract-ocr-eng \
    tesseract-ocr-por \
  && rm -rf /var/lib/apt/lists/* \
  && groupadd --system ujimu \
  && useradd --system --gid ujimu --home-dir /home/ujimu --create-home --shell /usr/sbin/nologin ujimu \
  && mkdir -p /home/ujimu/.config/ujimu /home/ujimu/.local/share/ujimu /app/config \
  && chown -R ujimu:ujimu /home/ujimu /app

WORKDIR /app

COPY --from=build --chown=ujimu:ujimu /app/.output ./.output
COPY --from=build --chown=ujimu:ujimu /app/config ./config
COPY --from=wiki-index /opt/llm-wiki-index /opt/llm-wiki-index
ENV UJIMU_WIKI_INDEX_PYTHON=/opt/llm-wiki-index/bin/python

USER ujimu

# The venv must import as the runtime user, on the Python minor it was built for.
RUN /opt/llm-wiki-index/bin/python -I -c "import sys, numpy, onnxruntime, tokenizers, sqlite_vec; assert sys.version_info[:2]==(3,13)"

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", ".output/server/index.mjs"]

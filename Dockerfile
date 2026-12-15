# Stage 1: Build React Frontend
FROM node:22-bookworm-slim AS frontend-builder
WORKDIR /build
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

# Stage 2: Build fclones binary
FROM rust:1-bookworm AS fclones-builder
ARG FCLONES_VERSION=0.35.0
RUN cargo install fclones --version "${FCLONES_VERSION}" --locked

# Fetch only the official CLI for the target CPU. Check the release digest
# before copying the binary into the runtime. No installer or user profile.
FROM scratch AS pikpak-amd64
ADD --checksum=sha256:5f6af6c9d0823392071558115e4a00d6e90867a109b90fb166484e5b69bb593d https://download.mypikpak.com/cli/release/v0.7.0/pikpak_linux_amd64 /pikpak
FROM scratch AS pikpak-arm64
ADD --checksum=sha256:be5b91c945e870de955abba1d0cc3a60adaad75ea806730440560d68a1fdc67f https://download.mypikpak.com/cli/release/v0.7.0/pikpak_linux_arm64 /pikpak
FROM pikpak-${TARGETARCH} AS pikpak-binary

# Python runtime
FROM python:3.12-slim-bookworm
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    CONFIG_DIR=/config \
    DATA_MOUNT=/data
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg libarchive13 libimage-exiftool-perl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=fclones-builder /usr/local/cargo/bin/fclones /usr/local/bin/fclones
COPY --from=pikpak-binary --chmod=0755 /pikpak /usr/local/bin/pikpak
COPY --from=frontend-builder /build/dist /app/frontend/dist
COPY pyproject.toml /app/pyproject.toml
COPY app /app/app
# Avoid an unnecessary pip upgrade download and tolerate slow package downloads.
RUN PIP_DEFAULT_TIMEOUT=120 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    python -m pip install .
RUN mkdir -p /config /data
EXPOSE 8080
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8080"]

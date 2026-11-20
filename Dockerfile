# Build and package YouTube Archivar
# build python wheel, download and extract ffmpeg, copy into final image

FROM --platform=$BUILDPLATFORM node:24.21.0-alpine AS npm-builder
COPY frontend/package.json frontend/package-lock.json /
RUN npm i

FROM --platform=$BUILDPLATFORM node:24.21.0-alpine AS node-builder

# RUN npm config set registry https://registry.npmjs.org/

COPY --from=npm-builder ./node_modules /frontend/node_modules
COPY ./frontend /frontend
WORKDIR /frontend

RUN npm run build:deploy

WORKDIR /

# First stage to build python wheel
FROM python:3.14.7-slim-trixie AS builder

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential \
        gcc \
        git \
        libldap2-dev \
        libsasl2-dev \
        libssl-dev \
    && rm -rf /var/lib/apt/lists/*

# install requirements
COPY ./backend/requirements.txt /requirements.txt
ENV VIRTUAL_ENV=/opt/venv \
    PATH="/opt/venv/bin:$PATH"

# Empty for reproducible pinned builds; edge CI supplies an exact stable release.
ARG YT_DLP_VERSION=""
RUN python -m venv "$VIRTUAL_ENV" \
    && pip install --no-cache-dir -r /requirements.txt \
    && if [ -n "$YT_DLP_VERSION" ]; then pip install --no-cache-dir "yt-dlp[default]==$YT_DLP_VERSION"; fi \
    && pip check

# build ffmpeg
FROM python:3.14.7-slim-trixie AS ffmpeg-builder

ARG TARGETPLATFORM

COPY docker_assets/ffmpeg_download.py ffmpeg_download.py
RUN python ffmpeg_download.py $TARGETPLATFORM

# build final image
FROM python:3.14.7-slim-trixie AS runtime

ARG APP_BUILD_VERSION="local"
ARG APP_BUILD_REVISION="unknown"
LABEL org.opencontainers.image.version="$APP_BUILD_VERSION" \
    org.opencontainers.image.revision="$APP_BUILD_REVISION"
RUN python -c 'import json,os; os.makedirs("/app",exist_ok=True); json.dump({"version": os.environ["APP_BUILD_VERSION"], "revision": os.environ["APP_BUILD_REVISION"]}, open("/app/build-identity.json", "w"))'
ARG YT_DLP_VERSION=""
LABEL yt-dlp.requested-version="$YT_DLP_VERSION"

ENV PYTHONUNBUFFERED=1 \
    VIRTUAL_ENV=/opt/venv \
    PATH="/opt/venv/bin:$PATH" \
    HOME=/tmp

COPY --from=denoland/deno:bin /deno /usr/local/bin/deno


# copy build requirements
COPY --from=builder /opt/venv /opt/venv

# copy ffmpeg
COPY --from=ffmpeg-builder \
    ./ffmpeg/ffmpeg \
    ./ffprobe/ffprobe \
    /usr/bin/

# install distro packages needed, including PostgreSQL 18 native backup tools
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        atomicparsley \
        tini \
        curl \
        ca-certificates \
        gnupg \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc \
        | gpg --dearmor -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg \
    && gpg --show-keys --with-colons /usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg | awk -F: '$10 == "B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8" {found=1} END {exit !found}' \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.gpg] https://apt.postgresql.org/pub/repos/apt trixie-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client-18 \
    && pg_dump --version | grep -Eq ' 18([.]|$)' \
    && pg_restore --version | grep -Eq ' 18([.]|$)' \
    && mkdir -p /cache /youtube \
    && rm -rf /var/lib/apt/lists/*

# copy application into container
COPY ./backend /app
COPY --chmod=755 \
    ./docker_assets/run.sh \
    ./docker_assets/backend_start.py \
    /app/

COPY --from=node-builder ./frontend/dist /app/static

RUN python /app/manage.py collectstatic --noinput -c

# volumes
VOLUME ["/cache", "/youtube"]

# start
WORKDIR /app
EXPOSE 8000

ENTRYPOINT ["/bin/tini", "--"]
CMD ["./run.sh"]

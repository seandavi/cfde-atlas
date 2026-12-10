# The agent's sandbox (#92): a Cloudflare Container the conversation's Durable Object starts
# on demand. computerd (from @cloudflare/computer) mounts the conversation's /workspace over
# FUSE and syncs it with the Durable Object, so files written here appear in the files panel
# and in the per-answer git versions.
#
# The computerd tag must match the @cloudflare/computer version in package.json (0.10.0):
# the sync protocol between the two is not versioned.
FROM ghcr.io/cloudflare/computer-computerd-linux-x64:0.10.0 AS computerd

FROM python:3.12-slim-trixie

# fuse3/libfuse2t64: computerd's FUSE mount. LibreOffice (no GUI) and poppler-utils: Office and
# PDF conversion for preview_document. chromium: kaleido's renderer for plotly static images.
# Fonts metric-compatible with Calibri/Cambria/Arial/Times, so Office layouts preview true to size.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      fuse3 libfuse2t64 ca-certificates \
      libreoffice-writer-nogui libreoffice-calc-nogui libreoffice-impress-nogui \
      poppler-utils chromium \
      fonts-liberation fonts-dejavu-core fonts-crosextra-carlito fonts-crosextra-caladea fonts-noto-core \
 && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir \
      polars==2.2.0 pandas==3.1.2 pyarrow==26.0.1 numpy==2.5.5 scipy==1.18.1 statsmodels==0.15.0 \
      matplotlib==3.11.2 plotly==7.2.0 kaleido==1.5.2 \
      python-pptx==1.0.2 python-docx==1.2.0 openpyxl==3.1.5 pdfplumber==0.11.11

COPY --from=computerd /usr/local/bin/computerd /usr/local/bin/computerd
COPY --chmod=755 preview-document /usr/local/bin/preview-document

# Caches and profiles go to /tmp, outside the synced /workspace.
ENV HOME=/tmp \
    MPLBACKEND=Agg \
    MPLCONFIGDIR=/tmp/matplotlib \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    BROWSER_PATH=/usr/bin/chromium

# computerd: HTTP+WS on :8080, FUSE mount on MOUNT_POINT. FUSE_MOUNT=auto uses real FUSE on
# Cloudflare Containers and a userspace shim where /dev/fuse is missing (wrangler dev).
ENV PORT=8080 \
    MOUNT_POINT=/workspace \
    FUSE_MOUNT=auto
EXPOSE 8080

ENTRYPOINT ["/usr/local/bin/computerd"]

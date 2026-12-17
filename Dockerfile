FROM node:22-bookworm-slim

ARG PANDOC_VERSION=3.6.4
ARG TARGETARCH

# Moteurs de conversion. Pandoc officiel (celui de Debian casse --sandbox pour docx/odt/epub).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ffmpeg imagemagick libheif1 poppler-utils librsvg2-bin ghostscript \
      tesseract-ocr tesseract-ocr-fra \
      libreoffice-writer libreoffice-calc libreoffice-impress libreoffice-draw \
      fonts-dejavu fonts-liberation fonts-noto-core fonts-noto-color-emoji \
      ca-certificates curl tini \
 && arch="${TARGETARCH:-$(dpkg --print-architecture)}" \
 && curl -fsSL "https://github.com/jgm/pandoc/releases/download/${PANDOC_VERSION}/pandoc-${PANDOC_VERSION}-linux-${arch}.tar.gz" \
    | tar xz --strip-components=2 -C /usr/local/bin "pandoc-${PANDOC_VERSION}/bin/pandoc" \
 && apt-get purge -y curl && apt-get autoremove -y \
 && rm -rf /var/lib/apt/lists/*

# Politique ImageMagick durcie (aucun accès réseau, pas de MVG/MSL/PS, limites de ressources).
COPY deploy/imagemagick-policy.xml /etc/ImageMagick-6/policy.xml

WORKDIR /app
COPY package.json package-lock.json ./
# ONNX Runtime (amélioration d'image) : version CPU seule ; on retire les bibliothèques CUDA/TensorRT
# et celles des autres systèmes (≈ 500 Mo inutiles).
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
RUN npm ci --omit=dev && npm cache clean --force \
 && ort=node_modules/onnxruntime-node/bin/napi-v6 \
 && rm -rf "$ort/darwin" "$ort/win32" "$ort"/linux/arm64 "$ort"/linux/x64/libonnxruntime_providers_cuda.so "$ort"/linux/x64/libonnxruntime_providers_tensorrt.so
COPY server ./server
COPY public ./public
COPY models ./models

RUN mkdir -p /data /tmp/convertor && chown node:node /data /tmp/convertor
USER node

ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    TMP_DIR=/tmp/convertor \
    PANDOC_BIN=/usr/local/bin/pandoc

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "server/index.js"]

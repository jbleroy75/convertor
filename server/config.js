'use strict';

const path = require('path');
const os = require('os');

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function num(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new Error(`Variable ${name} invalide : ${v}`);
  return n;
}

const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '..', 'data'));

module.exports = {
  port: num('PORT', 3000),
  host: process.env.HOST || '0.0.0.0',
  // Nombre de proxies de confiance devant l'app (Caddy = 1).
  trustProxy: num('TRUST_PROXY', 1),
  publicUrl: (process.env.PUBLIC_URL || 'https://convertor.jbleroy.fr').replace(/\/$/, ''),

  dataDir,
  tmpDir: path.resolve(process.env.TMP_DIR || path.join(os.tmpdir(), 'convertor')),

  convert: {
    maxFileBytes: num('CONVERT_MAX_FILE_MB', 1024) * MiB,
    maxFiles: num('CONVERT_MAX_FILES', 20),
    timeoutMs: num('CONVERT_TIMEOUT_S', 900) * 1000,
    concurrency: num('CONVERT_CONCURRENCY', Math.max(1, Math.min(4, os.cpus().length - 1))),
  },

  transfer: {
    // Taille d'un bloc chiffré côté client (doit correspondre à public/js/crypto.js).
    chunkBytes: 8 * MiB,
    maxTransferBytes: num('TRANSFER_MAX_GB', 50) * GiB,
    maxStorageBytes: num('TRANSFER_STORAGE_GB', 200) * GiB,
    maxExpirySeconds: 30 * 24 * 3600,
    expiryChoices: [3600, 86400, 3 * 86400, 7 * 86400, 30 * 86400],
    maxDownloadsChoices: [1, 2, 5, 10, 50, 100],
    // Upload non finalisé : supprimé au bout de…
    incompleteTtlMs: 24 * 3600 * 1000,
    // Ticket de téléchargement : durée de validité.
    ticketTtlMs: 12 * 3600 * 1000,
    // Au-delà, le transfert est détruit (anti brute-force du mot de passe).
    maxFailedAuth: 10,
  },

  request: {
    // Durée pendant laquelle une demande accepte des dépôts.
    openChoices: [86400, 7 * 86400, 30 * 86400],
    // Conservation de chaque fichier déposé (à partir du dépôt).
    depositExpiry: 30 * 86400,
    maxDeposits: num('REQUEST_MAX_DEPOSITS', 200),
    // Une demande expirée reste consultable (pour récupérer les dépôts) jusqu'à…
    keepAfterCloseMs: 31 * 24 * 3600 * 1000,
  },

  push: {
    // Notifications Web Push : le conteneur doit pouvoir joindre les services de push
    // (fcm.googleapis.com, web.push.apple.com, updates.push.services.mozilla.com…).
    enabled: process.env.PUSH_ENABLED !== '0',
    subject: process.env.PUSH_SUBJECT || 'https://convertor.jbleroy.fr',
    maxSubscriptions: 5,
  },

  upscale: {
    // Amélioration d'image par IA (Real-ESRGAN via ONNX Runtime, sur le serveur).
    threads: num('UPSCALE_THREADS', Math.max(1, Math.min(4, os.cpus().length - 1))),
    maxInputPixels: num('UPSCALE_MAX_INPUT_MPX', 4) * 1e6,
    maxOutputPixels: num('UPSCALE_MAX_OUTPUT_MPX', 64) * 1e6,
  },

  ocr: {
    // OCR standard (Tesseract) : gratuit, sur le serveur.
    langs: process.env.OCR_LANGS || 'fra+eng',
    maxPages: num('OCR_MAX_PAGES', 100),
    // OCR IA : Qwen-VL-OCR (Alibaba Cloud Model Studio, API compatible OpenAI), payé par paquets de pages.
    // Actif seulement si QWEN_API_KEY et STRIPE_SECRET_KEY sont définies.
    qwenKey: process.env.QWEN_API_KEY || '',
    qwenBase: (process.env.QWEN_BASE_URL || 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1').replace(/\/$/, ''),
    qwenModel: process.env.QWEN_OCR_MODEL || 'qwen-vl-ocr',
    maxSide: num('OCR_AI_MAX_SIDE', 2400),
    parallel: num('OCR_AI_PARALLEL', 4),
    stripeKey: process.env.STRIPE_SECRET_KEY || '',
    stripeApi: (process.env.STRIPE_API_BASE || 'https://api.stripe.com').replace(/\/$/, ''),
    // Paquets « pages:prix en centimes », séparés par des virgules.
    packs: process.env.OCR_PACKS || '100:199,500:599',
  },

  sign: {
    // « Remplir et signer » : PDF jusqu'à…
    maxFileBytes: num('SIGN_MAX_FILE_MB', 100) * MiB,
    maxPages: num('SIGN_MAX_PAGES', 200),
    // Aperçu des pages envoyé à l'éditeur : plus grand côté en pixels.
    previewPx: num('SIGN_PREVIEW_PX', 1200),
    // Autorités d'horodatage RFC 3161 (niveau PAdES B-T), essayées dans l'ordre ; « off » pour aucune.
    tsaUrls: (process.env.SIGN_TSA_URLS ?? 'http://timestamp.digicert.com,http://ts.ssl.com')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^https?:\/\//.test(s)),
    tsaTimeoutMs: num('SIGN_TSA_TIMEOUT_S', 8) * 1000,
  },

  ai: {
    // Texte extrait (PDF, OCR, documents) affiché sur la page lue par l'IA.
    maxExtractBytes: num('AI_EXTRACT_MAX_MB', 200) * MiB,
    maxTextChars: 400_000,
    ocrMaxPages: num('AI_OCR_MAX_PAGES', 30),
    ocrLangs: process.env.AI_OCR_LANGS || 'fra+eng',
  },
};

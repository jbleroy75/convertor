'use strict';

/*
 * Liens « lisibles par une IA » : /ia/<id>/<clé>
 *
 * Un assistant IA (ChatGPT, Claude, Gemini, Perplexity…) qui ouvre un lien n'exécute pas
 * le JavaScript de la page et ne reçoit jamais le fragment (#clé) : il ne peut donc pas lire
 * un lien de transfert classique. Pour les envois où l'expéditeur l'a explicitement autorisé,
 * la clé voyage dans le chemin et le serveur déchiffre à la volée :
 *   - fichier seul      → le fichier lui-même, affiché « inline » (PDF, image, texte…) ;
 *   - archive ZIP       → une page HTML simple listant les fichiers, chacun lisible par un lien,
 *                         plus l'archive complète.
 * Rien n'est écrit en clair sur le disque, et la clé n'est conservée nulle part. En contrepartie,
 * ce n'est plus du chiffrement de bout en bout : le serveur voit le contenu au moment où il le sert.
 */

const express = require('express');
const fsp = require('fs/promises');
const zlib = require('zlib');
const { Readable, pipeline } = require('stream');
const C = require('../../public/js/crypto.js');
const config = require('../config');
const { rateLimit, sha256, safeEqual, b64 } = require('../security');
const { isExhausted } = require('../transfers/store');
const { plaintextBytes } = require('./transfers');

const T = config.transfer;
const MAX_CENTRAL_DIR = 32 * 1024 * 1024;
const MAX_LISTED = 5000;

const MIME = {
  pdf: 'application/pdf',
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', yaml: 'text/plain', yml: 'text/plain', log: 'text/plain', rtf: 'application/rtf',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  heic: 'image/heic', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', flac: 'audio/flac', opus: 'audio/opus',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation', epub: 'application/epub+zip', zip: 'application/zip',
};
// Code et balisage : servis en texte brut (lisible par une IA, jamais exécuté par un navigateur sur ce domaine).
const AS_TEXT = /^(html?|xhtml|svg|xml|js|mjs|cjs|ts|tsx|jsx|css|scss|py|rb|php|java|kt|go|rs|c|h|cpp|hpp|cs|swift|sh|bash|zsh|ps1|sql|ini|toml|conf|cfg|env|tex|rst|vue|svelte|r|m|pl|lua|dart|scala|ipynb)$/;
const RISKY_TYPE = /html|svg|xml|javascript|ecmascript|x-sh/i;

function contentType(name, declared) {
  const ext = (/\.([A-Za-z0-9]{1,10})$/.exec(name || '') || [])[1]?.toLowerCase() || '';
  let type;
  if (AS_TEXT.test(ext)) type = 'text/plain';
  else if (declared && /^[\w.+-]+\/[\w.+-]+$/.test(declared) && !RISKY_TYPE.test(declared)) type = declared;
  else type = MIME[ext] || (declared && RISKY_TYPE.test(declared) ? 'text/plain' : 'application/octet-stream');
  return /^text\/|json/.test(type) ? `${type}; charset=utf-8` : type;
}

const disposition = (name) => {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return `inline; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(name)}`;
};

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function formatBytes(n) {
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) (n /= 1024), i++;
  return `${n.toLocaleString('fr-FR', { maximumFractionDigits: i === 0 ? 0 : 1 })} ${units[i]}`;
}

// --- Lecture déchiffrée d'une plage d'octets (les blocs se déchiffrent indépendamment) ---

async function* plainRange(store, t, fileKey, start, end) {
  const P = T.chunkBytes;
  for (let i = Math.floor(start / P); i < t.chunkCount && i * P < end; i++) {
    const cipher = await fsp.readFile(store.chunkPath(t.id, i));
    const plain = await C.decryptChunk(fileKey, i, i === t.chunkCount - 1, new Uint8Array(cipher.buffer, cipher.byteOffset, cipher.length));
    const s = Math.max(0, start - i * P);
    const e = Math.min(plain.length, end - i * P);
    if (e > s) yield Buffer.from(plain.buffer, plain.byteOffset + s, e - s);
  }
}

async function readBytes(store, t, fileKey, start, end) {
  const parts = [];
  for await (const p of plainRange(store, t, fileKey, start, end)) parts.push(p);
  return Buffer.concat(parts);
}

// --- ZIP : lecture du répertoire central -----------------------------------------------

async function readZipDirectory(store, t, fileKey) {
  const size = plaintextBytes(t);
  const tailLen = Math.min(size, 22 + 0xffff);
  const tail = await readBytes(store, t, fileKey, size - tailLen, size);
  let p = -1;
  for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { p = i; break; }
  if (p < 0) throw new Error('Archive ZIP illisible');
  let count = tail.readUInt16LE(p + 10);
  let cdSize = tail.readUInt32LE(p + 12);
  let cdOffset = tail.readUInt32LE(p + 16);
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || count === 0xffff) {
    // ZIP64 : le localisateur précède l'enregistrement de fin classique.
    const loc = size - tailLen + p - 20;
    const locator = await readBytes(store, t, fileKey, loc, loc + 20);
    if (locator.readUInt32LE(0) !== 0x07064b50) throw new Error('Archive ZIP64 illisible');
    const at = Number(locator.readBigUInt64LE(8));
    const rec = await readBytes(store, t, fileKey, at, at + 56);
    count = Number(rec.readBigUInt64LE(32));
    cdSize = Number(rec.readBigUInt64LE(40));
    cdOffset = Number(rec.readBigUInt64LE(48));
  }
  if (cdSize > MAX_CENTRAL_DIR || cdOffset + cdSize > size) throw new Error('Répertoire de l’archive trop grand ou abîmé');
  const cd = await readBytes(store, t, fileKey, cdOffset, cdOffset + cdSize);
  const entries = [];
  for (let o = 0; o + 46 <= cd.length && entries.length < count; ) {
    if (cd.readUInt32LE(o) !== 0x02014b50) break;
    const nameLen = cd.readUInt16LE(o + 28);
    const extraLen = cd.readUInt16LE(o + 30);
    const commentLen = cd.readUInt16LE(o + 32);
    const e = {
      method: cd.readUInt16LE(o + 10),
      compSize: cd.readUInt32LE(o + 20),
      size: cd.readUInt32LE(o + 24),
      offset: cd.readUInt32LE(o + 42),
      name: cd.toString('utf8', o + 46, o + 46 + nameLen),
    };
    // Champ supplémentaire ZIP64 (0x0001) : tailles / position sur 64 bits.
    const extra = cd.subarray(o + 46 + nameLen, o + 46 + nameLen + extraLen);
    for (let x = 0; x + 4 <= extra.length; ) {
      const id = extra.readUInt16LE(x);
      const len = extra.readUInt16LE(x + 2);
      if (id === 0x0001) {
        let y = x + 4;
        const next = () => { const v = Number(extra.readBigUInt64LE(y)); y += 8; return v; };
        if (e.size === 0xffffffff) e.size = next();
        if (e.compSize === 0xffffffff) e.compSize = next();
        if (e.offset === 0xffffffff) e.offset = next();
      }
      x += 4 + len;
    }
    entries.push(e);
    o += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

// --- Routeur -------------------------------------------------------------------------

function aiRouter(store) {
  const router = express.Router();
  router.use(rateLimit({ windowMs: 15 * 60_000, max: 300, name: 'lien IA' }));

  const notFound = (res) =>
    res.status(404).type('text/plain; charset=utf-8').send('Fichier introuvable : le lien a expiré, a été supprimé, ou n’autorise pas la lecture par une IA.');

  /** Vérifie la clé du lien et déchiffre les métadonnées. */
  async function unlock(req, res) {
    res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow, noarchive' });
    const t = store.getAvailable(req.params.id);
    const secret = b64(req.params.key, 32);
    if (!t || !t.aiAccess || isExhausted(t) || !secret) return void notFound(res);
    const keys = await C.deriveKeys({ secret: new Uint8Array(secret), hkdfSalt: new Uint8Array(b64(t.hkdfSalt)) });
    if (!safeEqual(sha256(Buffer.from(keys.authToken)), Buffer.from(t.authHash, 'base64url'))) {
      t.failedAuth = (t.failedAuth || 0) + 1;
      if (t.failedAuth >= T.maxFailedAuth) {
        console.warn(`[transfer] ${t.id} détruit après ${t.failedAuth} échecs d'authentification`);
        await store.destroy(t.id);
      } else await store.save(t);
      return void notFound(res);
    }
    const meta = await C.decryptMeta(keys.metaKey, new Uint8Array(b64(t.encMeta)));
    return { t, keys, meta, base: `${req.protocol}://${req.get('host')}/ia/${t.id}/${req.params.key}` };
  }

  async function countDownload(t) {
    t.downloads++;
    await store.save(t);
  }

  function send(req, res, { name, type, length, source }) {
    res.set({ 'Content-Type': contentType(name, type), 'Content-Disposition': disposition(name), 'Accept-Ranges': 'none' });
    if (length !== undefined) res.set('Content-Length', String(length));
    if (req.method === 'HEAD') return res.end();
    pipeline(...source, res, (err) => err && !res.destroyed && res.destroy());
  }

  const wrap = (fn) => (req, res, next) => fn(req, res).catch(next);

  // Fichier seul : le fichier lui-même. Archive : la liste de ses fichiers.
  router.get('/:id/:key', wrap(async (req, res) => {
    const u = await unlock(req, res);
    if (!u) return;
    const { t, keys, meta, base } = u;
    if (!meta.zipped) {
      if (req.method !== 'HEAD') await countDownload(t);
      return send(req, res, { name: meta.name, type: meta.type, length: meta.size, source: [Readable.from(plainRange(store, t, keys.fileKey, 0, meta.size))] });
    }
    const entries = (await readZipDirectory(store, t, keys.fileKey)).map((e, n) => ({ ...e, n })).filter((e) => !e.name.endsWith('/'));
    const href = (e) => `${base}/f/${e.n}/${e.name.split('/').map(encodeURIComponent).join('/')}`;
    const rows = entries.slice(0, MAX_LISTED).map((e) => `<li><a href="${escapeHtml(href(e))}">${escapeHtml(e.name)}</a> <small>(${formatBytes(e.size)})</small></li>`);
    res.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${escapeHtml(meta.name)} — Convertor</title>
<link rel="stylesheet" href="/css/style.css"></head>
<body class="receive"><main class="receive-main">
<h1>${escapeHtml(meta.name)}</h1>
<p>Archive ZIP de ${entries.length} fichier(s), ${formatBytes(meta.size)}. Chaque lien ci-dessous ouvre directement le contenu d’un fichier
(lisible par un navigateur comme par un assistant IA). Lien disponible jusqu’au ${escapeHtml(new Date(t.expiresAt).toISOString().slice(0, 16).replace('T', ' '))} UTC.</p>
<ul>
${rows.join('\n')}
</ul>
${entries.length > MAX_LISTED ? `<p>… et ${entries.length - MAX_LISTED} autres fichiers (voir l’archive complète).</p>` : ''}
<p><a href="${escapeHtml(`${base}/zip`)}">Télécharger l’archive ZIP complète</a></p>
</main></body></html>`);
  }));

  router.get('/:id/:key/zip', wrap(async (req, res) => {
    const u = await unlock(req, res);
    if (!u) return;
    const { t, keys, meta } = u;
    if (req.method !== 'HEAD') await countDownload(t);
    send(req, res, { name: meta.name, type: meta.type, length: meta.size, source: [Readable.from(plainRange(store, t, keys.fileKey, 0, meta.size))] });
  }));

  // Un fichier de l'archive, extrait à la volée (seuls les blocs qui le contiennent sont déchiffrés).
  router.get('/:id/:key/f/:n/*name', wrap(async (req, res) => {
    const u = await unlock(req, res);
    if (!u) return;
    const { t, keys, meta } = u;
    if (!meta.zipped || !/^\d+$/.test(req.params.n)) return notFound(res);
    const e = (await readZipDirectory(store, t, keys.fileKey))[Number(req.params.n)];
    if (!e || e.name.endsWith('/') || ![0, 8].includes(e.method)) return notFound(res);
    const local = await readBytes(store, t, keys.fileKey, e.offset, e.offset + 30);
    if (local.length < 30 || local.readUInt32LE(0) !== 0x04034b50) throw new Error('Archive ZIP abîmée');
    const start = e.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
    const raw = Readable.from(plainRange(store, t, keys.fileKey, start, start + e.compSize));
    if (req.method !== 'HEAD') await countDownload(t);
    send(req, res, {
      name: e.name.split('/').pop(),
      length: e.size,
      source: e.method === 8 ? [raw, zlib.createInflateRaw()] : [raw],
    });
  }));

  return router;
}

module.exports = aiRouter;

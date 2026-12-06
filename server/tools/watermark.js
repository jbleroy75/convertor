'use strict';

// Filigrane : texte ajouté sur chaque page d'un PDF, ou de tous les PDF d'un ZIP.
// Tout se fait en JavaScript (pdf-lib + fflate), sans commande externe : le texte saisi
// n'est jamais transmis à un programme. Ce module tourne dans un thread à part
// (watermark-worker.js) pour ne pas bloquer le serveur pendant les gros fichiers.

const fs = require('fs');
const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
const { inflateSync, Zip, ZipPassThrough, ZipDeflate } = require('fflate');

/** Erreur à montrer telle quelle à l'utilisateur. */
class WatermarkError extends Error {
  /** `fatal` : limite globale dépassée, tout le traitement s'arrête. */
  constructor(message, { fatal = false } = {}) {
    super(message);
    this.user = true;
    this.fatal = fatal;
  }
}

const COLORS = {
  gray: rgb(0.45, 0.45, 0.45),
  red: rgb(0.8, 0.1, 0.1),
  blue: rgb(0.1, 0.25, 0.7),
  black: rgb(0, 0, 0),
};
const LAYOUTS = ['diagonal', 'tile', 'footer'];

// Limites d'un ZIP (contre les « bombes ZIP ») : volume décompressé total et nombre d'entrées.
const ZIP_LIMITS = { maxBytes: 2 * 1024 ** 3, maxEntries: 5000, maxDepth: 3 };

// --- Texte ---------------------------------------------------------------------

// Caractères de la police standard Helvetica (codage WinAnsi) : latin-1 + ceux de Windows-1252.
const WIN_ANSI_EXTRA = '€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ';
const unsupportedChars = (text) => [...new Set([...text].filter((c) => !/[ -~ -ÿ]/.test(c) && !WIN_ANSI_EXTRA.includes(c)))];

/** Texte du filigrane validé : une ligne, 1 à 80 caractères affichables par la police. */
function cleanText(value) {
  const text = String(value ?? '')
    .normalize('NFC')
    .replace(/[\s ]+/g, ' ')
    .trim();
  if (!text) throw new WatermarkError('Indiquez le texte du filigrane');
  if ([...text].length > 80) throw new WatermarkError('Texte du filigrane trop long (80 caractères au plus)');
  const bad = unsupportedChars(text);
  if (bad.length) throw new WatermarkError(`Caractère(s) non pris en charge dans le filigrane : ${bad.slice(0, 5).join(' ')}`);
  return text;
}

// --- Dessin --------------------------------------------------------------------

const rad = (deg) => (deg * Math.PI) / 180;
const rotate = ([x, y], deg) => {
  const c = Math.cos(rad(deg));
  const s = Math.sin(rad(deg));
  return [x * c - y * s, x * s + y * c];
};

/**
 * Ajoute le filigrane à chaque page. Les calculs se font dans le repère « visible » de la page
 * (zone de recadrage, après /Rotate) puis sont ramenés dans le repère du PDF : le texte est donc
 * toujours dans le bon sens, même sur une page tournée ou décalée.
 */
async function watermarkPdf(bytes, opts) {
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { updateMetadata: false });
  } catch (e) {
    // Chiffré (mot de passe d'ouverture ou simples restrictions) : on ne peut pas le modifier proprement.
    // (pdf-lib est compilé en ES5 : `instanceof EncryptedPDFError` ne marche pas, d'où le message.)
    if (/is encrypted/i.test(e?.message || '')) throw new WatermarkError('PDF protégé par mot de passe');
    throw new WatermarkError('PDF illisible ou abîmé');
  }
  const pages = doc.getPages();
  if (!pages.length) throw new WatermarkError('PDF sans page');
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  const color = COLORS[opts.color] || COLORS.gray;
  const opacity = opts.opacity / 100;
  const width1 = font.widthOfTextAtSize(opts.text, 1);

  for (const page of pages) {
    const box = page.getCropBox();
    const r = ((Math.round((page.getRotation().angle || 0) / 90) * 90) % 360 + 360) % 360;
    const [vw, vh] = r % 180 ? [box.height, box.width] : [box.width, box.height];
    if (!(vw > 0 && vh > 0)) continue;

    // Repère visible → repère du PDF (rotation de r degrés + décalage de la zone de recadrage).
    const toPage = ([X, Y]) => {
      if (r === 90) return [box.x + box.width - Y, box.y + X];
      if (r === 180) return [box.x + box.width - X, box.y + box.height - Y];
      if (r === 270) return [box.x + Y, box.y + box.height - X];
      return [box.x + X, box.y + Y];
    };
    // Texte centré sur le point visible `center`, incliné de `angle` degrés.
    const draw = (center, angle, size) => {
      const [dx, dy] = rotate([(width1 * size) / 2, size * 0.36], angle);
      const [x, y] = toPage([center[0] - dx, center[1] - dy]);
      page.drawText(opts.text, { x, y, size, font, color, opacity, rotate: degrees(angle + r) });
    };

    const short = Math.min(vw, vh);
    if (opts.layout === 'footer') {
      const size = Math.min(Math.max(short * 0.018, 7), 14, (vw * 0.9) / width1);
      draw([vw / 2, Math.max(12, size * 1.6)], 0, size);
    } else if (opts.layout === 'tile') {
      const angle = 30;
      const size = Math.min(Math.max(short * 0.04, 8), (short * 0.8) / width1);
      let stepU = width1 * size + size * 3;
      let stepV = size * 5;
      const half = Math.hypot(vw, vh) / 2 + width1 * size;
      // Pages très allongées : on espace pour rester sous ~1 500 textes par page.
      const estimate = ((2 * half) / stepU) * ((2 * half) / stepV);
      if (estimate > 1500) {
        const k = Math.sqrt(estimate / 1500);
        stepU *= k;
        stepV *= k;
      }
      const margin = width1 * size;
      let row = 0;
      for (let v = -half; v <= half; v += stepV, row++) {
        for (let u = -half - (row % 2 ? stepU / 2 : 0); u <= half; u += stepU) {
          const [ox, oy] = rotate([u, v], angle);
          const p = [vw / 2 + ox, vh / 2 + oy];
          if (p[0] < -margin || p[0] > vw + margin || p[1] < -margin || p[1] > vh + margin) continue;
          draw(p, angle, size);
        }
      }
    } else {
      const angle = (Math.atan2(vh, vw) * 180) / Math.PI;
      const size = Math.min((Math.hypot(vw, vh) * 0.75) / width1, short * 0.35);
      draw([vw / 2, vh / 2], angle, size);
    }
  }
  return doc.save();
}

// --- Lecture d'un ZIP ----------------------------------------------------------

// Page de code OEM 850 (Europe de l'Ouest) : celle des ZIP de l'Explorateur Windows en français
// quand les noms ne sont pas marqués UTF-8 (« été.pdf » y est codé 82 74 82).
const CP850 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜø£Ø×ƒáíóúñÑªº¿®¬½¼¡«»░▒▓│┤ÁÂÀ©╣║╗╝¢¥┐└┴┬├─┼ãÃ╚╔╩╦╠═╬¤ðÐÊËÈıÍÎÏ┘┌█▄¦Ì▀ÓßÔÒõÕµþÞÚÛÙýÝ¯´­±‗¾¶§÷¸°¨·¹³²■ ';

function decodeName(raw, utf8Flag) {
  if (utf8Flag) return Buffer.from(raw).toString('utf8');
  const asUtf8 = Buffer.from(raw).toString('utf8');
  // Non marqué mais valide en UTF-8 (macOS, Linux) : on le garde.
  if (!asUtf8.includes('�')) return asUtf8;
  return Array.from(raw, (b) => (b < 0x80 ? String.fromCharCode(b) : CP850[b - 0x80])).join('');
}

/** Chemin propre : séparateurs « / », ni racine, ni « .. », ni caractères de contrôle. */
function cleanPath(name) {
  return name
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.replace(/[\u0000-\u001f\u007f]/g, '_').trim())
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
}

function dosDate(time, date) {
  const d = new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2);
  return Number.isNaN(d.getTime()) || d.getFullYear() < 1980 ? undefined : d;
}

/** Entrées du répertoire central (sans rien décompresser). */
function listZip(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const u16 = (o) => view.getUint16(o, true);
  const u32 = (o) => view.getUint32(o, true);
  const u64 = (o) => Number(view.getBigUint64(o, true));
  const bad = () => new WatermarkError('ZIP illisible ou abîmé');

  // Fin du répertoire central : dans les 22 + 65 535 derniers octets.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (u32(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw bad();
  let count = u16(eocd + 10);
  let offset = u32(eocd + 16);
  // ZIP64.
  if ((count === 0xffff || offset === 0xffffffff) && eocd >= 20 && u32(eocd - 20) === 0x07064b50) {
    const z = u64(eocd - 12);
    if (z + 56 > buf.length || u32(z) !== 0x06064b50) throw bad();
    count = u64(z + 32);
    offset = u64(z + 48);
  }
  if (count > ZIP_LIMITS.maxEntries) throw new WatermarkError(`ZIP trop grand (plus de ${ZIP_LIMITS.maxEntries} fichiers)`, { fatal: true });

  const entries = [];
  for (let i = 0, o = offset; i < count; i++) {
    if (o + 46 > buf.length || u32(o) !== 0x02014b50) throw bad();
    const flags = u16(o + 8);
    const method = u16(o + 10);
    const [time, date] = [u16(o + 12), u16(o + 14)];
    let size = u32(o + 20);
    let originalSize = u32(o + 24);
    const [nameLen, extraLen, commentLen] = [u16(o + 28), u16(o + 30), u16(o + 32)];
    let local = u32(o + 42);
    if (o + 46 + nameLen + extraLen > buf.length) throw bad();
    const raw = buf.subarray(o + 46, o + 46 + nameLen);
    // Champ ZIP64 : tailles et position réelles quand elles valent 0xFFFFFFFF.
    for (let e = o + 46 + nameLen, end = e + extraLen; e + 4 <= end; e += 4 + u16(e + 2)) {
      if (u16(e) !== 1) continue;
      let p = e + 4;
      if (originalSize === 0xffffffff) (originalSize = u64(p)), (p += 8);
      if (size === 0xffffffff) (size = u64(p)), (p += 8);
      if (local === 0xffffffff) local = u64(p);
    }
    entries.push({ name: decodeName(raw, flags & 0x800), encrypted: !!(flags & 1), method, size, originalSize, local, mtime: dosDate(time, date) });
    o += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

/** Contenu décompressé d'une entrée (taille bornée par celle annoncée). */
function readEntry(buf, entry) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const o = entry.local;
  if (o + 30 > buf.length || view.getUint32(o, true) !== 0x04034b50) throw new WatermarkError('ZIP illisible ou abîmé');
  const start = o + 30 + view.getUint16(o + 26, true) + view.getUint16(o + 28, true);
  if (start + entry.size > buf.length) throw new WatermarkError('ZIP illisible ou abîmé');
  const data = buf.subarray(start, start + entry.size);
  if (entry.method === 0) return data;
  if (entry.method !== 8) throw new WatermarkError('méthode de compression non prise en charge');
  // Tampon de sortie à la taille annoncée : fflate ne l'agrandit pas (pas de bombe possible).
  const out = inflateSync(data, { out: new Uint8Array(entry.originalSize) });
  if (out.length !== entry.originalSize) throw new WatermarkError('fichier abîmé dans le ZIP');
  return out;
}

// --- Réécriture d'un ZIP -------------------------------------------------------

const isJunk = (name) => /(^|\/)__MACOSX\//.test(name) || /(^|\/)(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(name);
const STORE = /\.(pdf|zip|jpe?g|png|gif|webp|heic|avif|mp[34]|m4a|aac|ogg|opus|webm|mkv|mov|avi|docx|xlsx|pptx|od[tsp]|epub|7z|rar|gz|xz|bz2)$/i;

/**
 * Recopie le ZIP en filigranant chaque PDF (et ceux des ZIP qu'il contient, sur 3 niveaux).
 * Les autres fichiers sont recopiés tels quels. Un PDF impossible à traiter (protégé, abîmé)
 * n'est PAS recopié sans filigrane : il est signalé dans `failed`.
 * `write(chunk)` reçoit le ZIP produit, morceau par morceau.
 */
async function watermarkZipBuffer(buf, opts, write, state, prefix = '', depth = 1) {
  const entries = listZip(buf);
  const used = new Set();
  let zipError;
  const zip = new Zip((err, chunk) => {
    if (err) zipError = err;
    else write(chunk);
  });
  const add = (name, data, entry) => {
    let unique = name;
    for (let i = 2; used.has(unique.toLowerCase()); i++) unique = name.replace(/(\.[^./]*)?$/, (ext) => ` (${i})${ext || ''}`);
    used.add(unique.toLowerCase());
    const file = STORE.test(unique) || data.length < 64 ? new ZipPassThrough(unique) : new ZipDeflate(unique, { level: 6 });
    if (entry?.mtime) file.mtime = entry.mtime;
    zip.add(file);
    file.push(data, true);
    if (zipError) throw zipError;
  };

  for (const entry of entries) {
    const name = cleanPath(entry.name);
    if (!name || entry.name.endsWith('/') || isJunk(name)) continue;
    const label = prefix + name;
    const isPdf = /\.pdf$/i.test(name);
    const isZip = /\.zip$/i.test(name) && depth < ZIP_LIMITS.maxDepth;
    if (entry.encrypted) {
      state.failed.push(`${label} : protégé par mot de passe dans le ZIP, non recopié`);
      continue;
    }
    state.bytes += entry.originalSize;
    if (state.bytes > ZIP_LIMITS.maxBytes) throw new WatermarkError(`ZIP trop volumineux une fois décompressé (plus de ${ZIP_LIMITS.maxBytes / 1024 ** 3} Go)`, { fatal: true });
    let data;
    try {
      data = readEntry(buf, entry);
    } catch (e) {
      if (!e.user) throw e;
      state.failed.push(`${label} : ${e.message}, non recopié`);
      continue;
    }
    if (isPdf) {
      try {
        add(name, await watermarkPdf(data, opts), entry);
        state.done++;
      } catch (e) {
        if (!e.user) throw e;
        state.failed.push(`${label} : ${e.message}, non recopié (aucun filigrane possible)`);
      }
    } else if (isZip) {
      // ZIP dans le ZIP : traité aussi, sinon ses PDF sortiraient sans filigrane.
      const before = { done: state.done, failed: state.failed.length };
      const chunks = [];
      try {
        await watermarkZipBuffer(data, opts, (c) => chunks.push(c), state, `${label} › `, depth + 1);
        add(name, Buffer.concat(chunks), entry);
      } catch (e) {
        if (!e.user || e.fatal) throw e;
        state.done = before.done;
        state.failed.length = before.failed;
        state.failed.push(`${label} : ${e.message}, non recopié`);
      }
    } else {
      add(name, data, entry);
    }
  }
  if (state.failed.length && depth === 1) {
    const report = `Ces fichiers ne sont pas dans le ZIP : aucun filigrane n'a pu y être ajouté.\r\n\r\n${state.failed.join('\r\n')}\r\n`;
    add('FILIGRANE-ERREURS.txt', Buffer.from(report, 'utf8'));
  }
  zip.end();
  if (zipError) throw zipError;
}

/** Point d'entrée du thread : un PDF ou un ZIP, du disque vers le disque. */
async function watermarkFile({ input, output, kind, opts }) {
  const buf = await fs.promises.readFile(input);
  if (kind === 'pdf') {
    await fs.promises.writeFile(output, await watermarkPdf(buf, opts));
    return { done: 1, failed: [] };
  }
  const state = { done: 0, failed: [], bytes: 0 };
  const fd = fs.openSync(output, 'w');
  try {
    await watermarkZipBuffer(buf, opts, (chunk) => fs.writeSync(fd, chunk), state);
  } finally {
    fs.closeSync(fd);
  }
  if (!state.done) throw new WatermarkError(state.failed.length ? 'aucun PDF de ce ZIP n’a pu recevoir de filigrane (protégés ou abîmés)' : 'aucun PDF dans ce ZIP');
  return { done: state.done, failed: state.failed };
}

module.exports = { watermarkFile, watermarkPdf, cleanText, listZip, decodeName, cleanPath, WatermarkError, LAYOUTS, COLORS, ZIP_LIMITS };

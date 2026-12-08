'use strict';

/*
 * Extraction du texte d'un fichier pour la page lue par une IA :
 *   texte / code / CSV      → lu tel quel
 *   PDF                     → pdftotext, puis OCR (tesseract) si c'est un scan
 *   images                  → OCR
 *   DOCX / ODT / EPUB / RTF → pandoc
 *   tableurs                → LibreOffice → CSV ;  présentations / DOC → LibreOffice → PDF → texte
 * Le fichier déchiffré n'existe sur disque que le temps de l'extraction, dans un dossier privé
 * (0700) supprimé aussitôt après.
 */

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { pipeline } = require('stream/promises');
const config = require('../config');
const { run, slots } = require('../convert/run');
const { which, resolveCommand } = require('../convert/binaries');

const A = config.ai;
const TEXT_EXT = /^(txt|md|markdown|csv|tsv|json|ya?ml|xml|html?|svg|log|ini|toml|conf|cfg|env|tex|rst|js|mjs|cjs|ts|tsx|jsx|css|scss|py|rb|php|java|kt|go|rs|c|h|cpp|hpp|cs|swift|sh|bash|sql|r|lua|dart|scala|vue|svelte|ipynb|srt|vtt)$/;
const OCR_EXT = /^(jpe?g|png|tiff?|bmp|webp|gif|heic|heif|avif)$/;
const PANDOC_EXT = { docx: 'docx', odt: 'odt', epub: 'epub', rtf: 'rtf' };
const SHEET_EXT = /^(xlsx?|ods)$/;
const SLIDES_EXT = /^(pptx?|odp|doc)$/;

const has = (cmd) => !!which(resolveCommand(cmd));
const extOf = (name) => (/\.([A-Za-z0-9]{1,10})$/.exec(name || '') || [])[1]?.toLowerCase() || '';

/** Le format peut-il donner du texte ? (sinon inutile de déchiffrer le fichier pour rien) */
function canExtract(name, type) {
  const ext = extOf(name);
  return TEXT_EXT.test(ext) || /^text\//.test(type || '') || ext === 'pdf' || OCR_EXT.test(ext) || ext in PANDOC_EXT || SHEET_EXT.test(ext) || SLIDES_EXT.test(ext);
}

const clip = (s) => (s.length > A.maxTextChars ? `${s.slice(0, A.maxTextChars)}\n\n[… texte tronqué à ${A.maxTextChars.toLocaleString('fr-FR')} caractères]` : s);
const meaningful = (s) => (s || '').replace(/\s+/g, '').length >= 20;

async function readText(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min((await fh.stat()).size, A.maxTextChars * 4));
    await fh.read(buf, 0, buf.length, 0);
    return buf.toString('utf8').replace(/�+$/, '');
  } finally {
    await fh.close();
  }
}

async function ocrImage(img, dir, i = 0) {
  const base = path.join(dir, `ocr-${i}`);
  await run('tesseract', [img, base, '-l', A.ocrLangs], { cwd: dir, timeoutMs: 120_000 });
  return readText(`${base}.txt`);
}

async function pdfText(file, dir) {
  const out = path.join(dir, 'pdf.txt');
  await run('pdftotext', ['-layout', '-enc', 'UTF-8', file, out], { cwd: dir, timeoutMs: 120_000 });
  const text = await readText(out);
  if (meaningful(text) || !has('tesseract')) return { text, method: 'pdf' };
  // Pas de couche texte : document scanné → OCR des premières pages.
  await run('pdftoppm', ['-r', '200', '-gray', '-png', '-l', String(A.ocrMaxPages), file, path.join(dir, 'page')], { cwd: dir, timeoutMs: 300_000 });
  const pages = (await fsp.readdir(dir)).filter((f) => /^page-\d+\.png$/.test(f)).sort((a, b) => parseInt(a.slice(5)) - parseInt(b.slice(5)));
  const parts = [];
  for (const [i, p] of pages.entries()) parts.push(`--- Page ${i + 1} ---\n${(await ocrImage(path.join(dir, p), dir, i)).trim()}`);
  return { text: parts.join('\n\n'), method: 'ocr', pages: pages.length };
}

async function office(file, dir, to) {
  const profile = path.join(dir, '.lo-profile');
  await run('soffice', ['--headless', '--norestore', '--nolockcheck', '--nodefault', `-env:UserInstallation=file://${profile}`, '--convert-to', to, '--outdir', dir, file], { cwd: dir, timeoutMs: 180_000 });
  return path.join(dir, `${path.basename(file, path.extname(file))}.${to.split(':')[0]}`);
}

/**
 * @param {{name: string, type?: string, size: number, open: () => import('stream').Readable}} file
 * @returns {Promise<{text: string, method: string, pages?: number} | null>}
 */
async function extractText(file) {
  const ext = extOf(file.name);
  if (!canExtract(file.name, file.type) || file.size > A.maxExtractBytes) return null;
  await fsp.mkdir(config.tmpDir, { recursive: true, mode: 0o700 });
  const dir = await fsp.mkdtemp(path.join(config.tmpDir, 'ai-'));
  try {
    const input = path.join(dir, `in.${ext || 'bin'}`);
    await pipeline(file.open(), fs.createWriteStream(input, { mode: 0o600 }));
    return await slots.use(async () => {
      let r = null;
      if (TEXT_EXT.test(ext) || /^text\//.test(file.type || '')) r = { text: await readText(input), method: 'text' };
      else if (ext === 'pdf' && has('pdftotext')) r = await pdfText(input, dir);
      else if (OCR_EXT.test(ext) && has('tesseract')) {
        let img = input;
        if (/^(heic|heif|avif|gif|webp)$/.test(ext) && has('convert')) {
          img = path.join(dir, 'img.png');
          await run('convert', [`${input}[0]`, img], { cwd: dir, timeoutMs: 120_000 });
        }
        r = { text: await ocrImage(img, dir), method: 'ocr' };
      } else if (ext in PANDOC_EXT && has('pandoc')) {
        const out = path.join(dir, 'doc.txt');
        await run(resolveCommand('pandoc'), ['--sandbox', '-f', PANDOC_EXT[ext], '-t', 'plain', '--wrap=none', '-o', out, input], { cwd: dir, timeoutMs: 120_000 });
        r = { text: await readText(out), method: 'document' };
      } else if (SHEET_EXT.test(ext) && has('soffice')) {
        r = { text: await readText(await office(input, dir, 'csv:Text - txt - csv (StarCalc):44,34,76,1')), method: 'tableur (1re feuille)' };
      } else if (SLIDES_EXT.test(ext) && has('soffice') && has('pdftotext')) {
        r = { ...(await pdfText(await office(input, dir, 'pdf'), dir)), method: 'document' };
      }
      if (!r || !meaningful(r.text)) return null;
      return { ...r, text: clip(r.text.trim()) };
    });
  } catch (e) {
    console.warn('[ai] extraction impossible :', e.message);
    return null;
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { extractText, canExtract };

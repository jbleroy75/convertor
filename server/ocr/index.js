'use strict';

/*
 * OCR : lire le texte d'images et de PDF scannés.
 *   standard : Tesseract, sur le serveur, gratuit → texte (.txt) ou PDF avec texte sélectionnable
 *   ia       : Qwen-VL-OCR (Alibaba Cloud Model Studio, API compatible OpenAI) → Markdown ou texte,
 *              tableaux, mise en page et écriture manuscrite bien mieux lus ; payé à la page.
 */

const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');
const { run } = require('../convert/run');

const O = () => config.ocr;

/** Pages du fichier, en images prêtes pour l'OCR. */
async function pageImages(file, source, ext, dir, { dpi, maxSide }) {
  const pagesDir = path.join(dir, 'pages');
  await fsp.mkdir(pagesDir);
  if (ext === 'pdf') {
    const { stdout } = await run('pdfinfo', [file], { cwd: dir });
    const total = Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1] || 0);
    if (!total) throw new OcrError('PDF illisible');
    if (total > O().maxPages) throw new OcrError(`document trop long (${total} pages, maximum ${O().maxPages})`);
    await run('pdftoppm', ['-r', String(dpi), '-png', file, path.join(pagesDir, 'p')], { cwd: dir, timeoutMs: config.convert.timeoutMs });
  } else {
    await run('convert', [source, '-auto-orient', '-strip', '-colorspace', 'sRGB', `png:${path.join(pagesDir, 'p-1.png')}`], { cwd: dir });
  }
  const num = (f) => Number(/-(\d+)\.png$/.exec(f)[1]);
  const pages = (await fsp.readdir(pagesDir)).filter((f) => /^p-\d+\.png$/.test(f)).sort((a, b) => num(a) - num(b));
  if (!pages.length) throw new OcrError('aucune page à lire');
  if (maxSide) {
    // Bornes de taille pour l'API (et le coût) : côté le plus long réduit si besoin, JPEG de bonne qualité.
    const out = [];
    for (const p of pages) {
      const jpg = path.join(pagesDir, p.replace(/\.png$/, '.jpg'));
      await run('convert', [path.join(pagesDir, p), '-resize', `${maxSide}x${maxSide}>`, '-background', 'white', '-alpha', 'remove', '-quality', '90', `jpg:${jpg}`], { cwd: dir });
      out.push(jpg);
    }
    return out;
  }
  return pages.map((p) => path.join(pagesDir, p));
}

class OcrError extends Error {}
/** Le service d'OCR IA a échoué (pages déjà recréditées). */
class ServiceError extends Error {}

const joinPages = (texts) => (texts.length === 1 ? texts[0].trim() : texts.map((t, i) => `--- Page ${i + 1} ---\n\n${t.trim()}`).join('\n\n')) + '\n';

async function standard({ file, source, ext, dir, output }) {
  const pages = await pageImages(file, source, ext, dir, { dpi: 300 });
  const langs = O().langs;
  if (output === 'pdf') {
    const list = path.join(dir, 'pages.txt');
    await fsp.writeFile(list, pages.join('\n') + '\n');
    const base = path.join(dir, 'ocr');
    await run('tesseract', [list, base, '-l', langs, 'pdf'], { cwd: dir, timeoutMs: config.convert.timeoutMs });
    return { path: `${base}.pdf`, ext: 'pdf', pages: pages.length };
  }
  const texts = [];
  for (const [i, p] of pages.entries()) {
    const base = path.join(dir, `t${i}`);
    await run('tesseract', [p, base, '-l', langs], { cwd: dir, timeoutMs: 300_000 });
    texts.push(await fsp.readFile(`${base}.txt`, 'utf8'));
  }
  const out = path.join(dir, 'ocr.txt');
  await fsp.writeFile(out, joinPages(texts));
  return { path: out, ext: 'txt', pages: pages.length };
}

const PROMPT =
  'Read all the text in the image, in reading order, and output it as Markdown: keep headings, lists, ' +
  'tables (as Markdown tables) and paragraphs. Keep the original language and spelling. Output only the text, no comments.';

async function qwenPage(jpg) {
  const image = (await fsp.readFile(jpg)).toString('base64');
  const res = await fetch(`${O().qwenBase}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${O().qwenKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: O().qwenModel,
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${image}` } }, { type: 'text', text: PROMPT }] }],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Qwen OCR ${res.status} : ${body?.error?.message || body?.message || 'réponse invalide'}`);
  const text = body?.choices?.[0]?.message?.content;
  if (typeof text !== 'string') throw new Error('Qwen OCR : réponse sans texte');
  // Le modèle entoure parfois sa réponse d'un bloc ```markdown … ``` : on le retire.
  return text.replace(/^\s*```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/i, '$1');
}

/** Markdown → texte brut lisible (tableaux gardés en colonnes séparées par des tabulations). */
function markdownToText(md) {
  return md
    .split('\n')
    .filter((l) => !/^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l))
    .map((l) => (/^\s*\|.*\|\s*$/.test(l) ? l.trim().slice(1, -1).split('|').map((c) => c.trim()).join('\t') : l))
    .map((l) => l.replace(/^#{1,6}\s+/, '').replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1'))
    .join('\n');
}

/**
 * OCR IA. `pay(n)` retire n pages des crédits (et rend de quoi les recréditer) ; appelé une fois
 * le nombre de pages connu, avant tout envoi à l'API. Les pages non lues sont recréditées.
 */
async function ai({ file, source, ext, dir, output, pay, refund }) {
  const pages = await pageImages(file, source, ext, dir, { dpi: 200, maxSide: O().maxSide });
  const taken = await pay(pages.length);
  const texts = [];
  try {
    // Quelques pages en parallèle : l'API répond en quelques secondes par page.
    const results = new Array(pages.length);
    let next = 0;
    const worker = async () => {
      while (next < pages.length) {
        const i = next++;
        results[i] = await qwenPage(pages[i]);
      }
    };
    await Promise.all(Array.from({ length: Math.min(O().parallel, pages.length) }, worker));
    texts.push(...results);
  } catch (e) {
    await refund(taken);
    throw new ServiceError(e.message);
  }
  const md = joinPages(texts);
  const out = path.join(dir, `ocr.${output}`);
  await fsp.writeFile(out, output === 'md' ? md : markdownToText(md));
  return { path: out, ext: output, pages: pages.length };
}

module.exports = { standard, ai, OcrError, ServiceError, markdownToText };

'use strict';

// Filigrane : n'a besoin d'aucun outil système (pdf-lib + fflate), sauf deux tests
// facultatifs (pdftotext pour relire le texte, Ghostscript pour chiffrer un PDF).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PDFDocument, PDFName, PageSizes, degrees } = require('pdf-lib');
const { zipSync, unzipSync, strFromU8 } = require('fflate');
const { startServer, root, needs, sh: run } = require('./helpers');
const { cleanText, decodeName, cleanPath, listZip } = require('../server/tools/watermark');

const fx = path.join(root, 'watermark-fixtures');
fs.mkdirSync(fx, { recursive: true });

/** PDF de `n` pages ; la 2e est tournée de 90°, la 3e a une zone de recadrage décalée. */
async function makePdf(n = 3) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < n; i++) {
    const page = doc.addPage(PageSizes.A4);
    page.drawText(`Page ${i + 1}`, { x: 50, y: 780, size: 18 });
    if (i === 1) page.setRotation(degrees(90));
    if (i === 2) page.setCropBox(100, 100, 300, 400);
  }
  return Buffer.from(await doc.save());
}

/** Polices Helvetica-Bold utilisées par chaque page (= filigrane posé). */
async function watermarkedPages(bytes) {
  const doc = await PDFDocument.load(bytes);
  return doc.getPages().map((page) => {
    const fonts = page.node.Resources().lookup(PDFName.of('Font'));
    if (!fonts) return false;
    return fonts.keys().some((k) => String(doc.context.lookup(fonts.get(k)).get(PDFName.of('BaseFont'))) === '/Helvetica-Bold');
  });
}

let srv;
let pdf;
test.before(async () => {
  pdf = await makePdf();
  srv = await startServer();
});
test.after(() => srv?.close());

async function watermark(files, options) {
  const form = new FormData();
  form.append('options', JSON.stringify(options));
  for (const [name, data] of Object.entries(files)) form.append('files', new Blob([data]), name);
  const res = await fetch(`${srv.base}/api/tools/pdf-watermark`, { method: 'POST', body: form });
  const buf = Buffer.from(await res.arrayBuffer());
  const info = res.headers.get('x-convertor-info');
  return { res, buf, info: info && JSON.parse(decodeURIComponent(info)) };
}

test('texte du filigrane : nettoyé et validé', () => {
  assert.equal(cleanText('  Copie   pour\tM. Été  '), 'Copie pour M. Été');
  assert.equal(cleanText('Œuvre — 2 € « test »'), 'Œuvre — 2 € « test »');
  assert.throws(() => cleanText('   '), /Indiquez le texte/);
  assert.throws(() => cleanText('x'.repeat(81)), /trop long/);
  assert.throws(() => cleanText('Confidentiel 🔒'), /non pris en charge/);
});

test('noms de fichiers des ZIP : UTF-8, Windows (CP850) et chemins dangereux', () => {
  assert.equal(decodeName(Buffer.from('été.pdf'), 0x800), 'été.pdf');
  assert.equal(decodeName(Buffer.from('été.pdf'), 0), 'été.pdf');
  assert.equal(decodeName(Buffer.from([0x82, 0x74, 0x82, 0x2e, 0x70, 0x64, 0x66]), 0), 'été.pdf');
  assert.equal(cleanPath('../../etc/passwd'), 'etc/passwd');
  assert.equal(cleanPath('/abs\\win\\./a.pdf'), 'abs/win/a.pdf');
});

test('un PDF : filigrane sur chaque page (pages tournées et recadrées comprises)', async () => {
  for (const layout of ['diagonal', 'tile', 'footer']) {
    const { res, buf, info } = await watermark({ 'contrat.pdf': pdf }, { text: 'CONFIDENTIEL — Été 2026', layout, opacity: 30, color: 'red' });
    assert.equal(res.status, 200, layout);
    assert.match(res.headers.get('content-disposition'), /contrat-filigrane\.pdf/);
    assert.deepEqual(await watermarkedPages(buf), [true, true, true], layout);
    assert.equal(info.pdfs, 1);
    fs.writeFileSync(path.join(fx, `out-${layout}.pdf`), buf);
  }
});

test('le texte du filigrane se relit dans le PDF', needs('pdftotext'), () => {
  const text = run(fx, 'pdftotext', ['-f', '1', '-l', '1', 'out-footer.pdf', '-']);
  assert.match(text, /CONFIDENTIEL — Été 2026/);
});

test('ZIP : tous les PDF filigranés, le reste recopié, arborescence conservée', async () => {
  const nested = zipSync({ 'c.pdf': pdf });
  const zip = zipSync({
    'a.pdf': pdf,
    'dossier/sous-dossier/B.PDF': pdf,
    'dossier/notes.txt': Buffer.from('bonjour'),
    'abime.pdf': Buffer.from('ceci n’est pas un PDF'),
    '__MACOSX/._a.pdf': Buffer.from('ressource macOS'),
    'archives/ancien.zip': nested,
    'dossier vide/': new Uint8Array(0),
  });
  const { res, buf, info } = await watermark({ 'lot.zip': zip }, { text: 'COPIE' });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /lot-filigrane\.zip/);
  assert.equal(info.pdfs, 3);
  assert.equal(info.notices.length, 1);

  const out = unzipSync(buf);
  assert.deepEqual(Object.keys(out).sort(), ['FILIGRANE-ERREURS.txt', 'a.pdf', 'archives/ancien.zip', 'dossier/notes.txt', 'dossier/sous-dossier/B.PDF']);
  assert.deepEqual(await watermarkedPages(out['a.pdf']), [true, true, true]);
  assert.deepEqual(await watermarkedPages(out['dossier/sous-dossier/B.PDF']), [true, true, true]);
  assert.equal(strFromU8(out['dossier/notes.txt']), 'bonjour');
  assert.deepEqual(await watermarkedPages(unzipSync(out['archives/ancien.zip'])['c.pdf']), [true, true, true]);
  // Le PDF abîmé n'est jamais rendu sans filigrane : il est listé à part.
  assert.match(strFromU8(out['FILIGRANE-ERREURS.txt']), /abime\.pdf : PDF illisible/);
});

test('plusieurs fichiers (PDF + ZIP) : résultat regroupé', async () => {
  const { res, buf } = await watermark({ 'un.pdf': pdf, 'lot.zip': zipSync({ 'x.pdf': pdf }) }, { text: 'BROUILLON', layout: 'tile' });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(unzipSync(buf)).sort(), ['lot-filigrane.zip', 'un-filigrane.pdf']);
});

test('ZIP sans PDF, PDF abîmé et options invalides : refus clair', async () => {
  let r = await watermark({ 'docs.zip': zipSync({ 'a.txt': Buffer.from('x') }) }, { text: 'X' });
  assert.equal(r.res.status, 422);
  assert.match(JSON.parse(r.buf).error, /aucun PDF dans ce ZIP/);

  r = await watermark({ 'faux.zip': Buffer.from('pas un zip') }, { text: 'X' });
  assert.equal(r.res.status, 422);
  assert.match(JSON.parse(r.buf).error, /ZIP illisible/);

  r = await watermark({ 'faux.pdf': Buffer.from('pas un pdf') }, { text: 'X' });
  assert.equal(r.res.status, 422);
  assert.match(JSON.parse(r.buf).error, /PDF illisible/);

  r = await watermark({ 'a.pdf': pdf }, { text: '' });
  assert.equal(r.res.status, 422);
  r = await watermark({ 'a.pdf': pdf }, { text: 'X', layout: 'n’importe quoi' });
  assert.equal(r.res.status, 422);
  r = await watermark({ 'a.pdf': pdf }, { text: 'X', opacity: 500 });
  assert.equal(r.res.status, 422);
});

test('ZIP : limites anti « bombe ZIP » lues sans rien décompresser', () => {
  const entries = listZip(zipSync({ 'a.txt': new Uint8Array(1000) }));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].originalSize, 1000);
  assert.ok(entries[0].size < 1000);
});

test('PDF protégé par mot de passe : signalé, jamais recopié sans filigrane', { timeout: 60_000, ...needs('gs') }, async () => {
  fs.writeFileSync(path.join(fx, 'clair.pdf'), pdf);
  run(fx, 'gs', ['-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=pdfwrite', '-sOwnerPassword=proprio', '-sUserPassword=secret', '-sOutputFile=protege.pdf', 'clair.pdf']);
  const locked = fs.readFileSync(path.join(fx, 'protege.pdf'));
  const { res, buf, info } = await watermark({ 'lot.zip': zipSync({ 'protege.pdf': locked, 'ok.pdf': pdf }) }, { text: 'COPIE' });
  assert.equal(res.status, 200);
  const out = unzipSync(buf);
  assert.deepEqual(Object.keys(out).sort(), ['FILIGRANE-ERREURS.txt', 'ok.pdf']);
  assert.match(strFromU8(out['FILIGRANE-ERREURS.txt']), /protege\.pdf : PDF protégé par mot de passe/);
  assert.equal(info.notices.length, 1);
});

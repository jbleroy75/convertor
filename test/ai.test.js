'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fflate = require('fflate');
const C = require('../public/js/crypto.js');
const { startServer } = require('./helpers');

let srv;
test.before(async () => (srv = await startServer()));
test.after(() => srv.close());

const json = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });

/** Simule le navigateur expéditeur (option « lisible par une IA »). */
async function upload(data, meta, { aiAccess = true, maxDownloads = 1 } = {}) {
  const secret = C.randomBytes(32);
  const hkdfSalt = C.randomBytes(16);
  const keys = await C.deriveKeys({ secret, hkdfSalt });
  const res = await fetch(
    `${srv.base}/api/transfers`,
    json({ v: 1, expiresIn: 3600, maxDownloads, aiAccess, hkdfSalt: C.b64urlEncode(hkdfSalt), authHash: C.b64urlEncode(await C.sha256(keys.authToken)) })
  );
  assert.equal(res.status, 201);
  const { id, ownerToken } = await res.json();
  const auth = { Authorization: `Bearer ${ownerToken}` };
  const n = Math.max(1, Math.ceil(data.length / C.CHUNK_BYTES));
  for (let i = 0; i < n; i++) {
    const body = await C.encryptChunk(keys.fileKey, i, i === n - 1, data.subarray(i * C.CHUNK_BYTES, (i + 1) * C.CHUNK_BYTES));
    assert.equal((await fetch(`${srv.base}/api/transfers/${id}/chunks/${i}`, { method: 'PUT', headers: auth, body })).status, 204);
  }
  const encMeta = C.b64urlEncode(await C.encryptMeta(keys.metaKey, { size: data.length, ...meta }));
  assert.equal((await fetch(`${srv.base}/api/transfers/${id}/complete`, json({ chunkCount: n, encMeta }, auth))).status, 200);
  return { id, url: `${srv.base}/ia/${id}/${C.b64urlEncode(secret)}`, auth };
}

/** Crée un ZIP comme le navigateur (flux, descripteurs de données, entrées stockées ou compressées). */
function browserZip(files) {
  const out = [];
  const zip = new fflate.Zip((err, d) => {
    if (err) throw err;
    out.push(d);
  });
  for (const [name, data] of files) {
    const entry = /\.(bin|jpg)$/.test(name) ? new fflate.ZipPassThrough(name) : new fflate.ZipDeflate(name, { level: 6 });
    zip.add(entry);
    entry.push(data, true);
  }
  zip.end();
  return Buffer.concat(out);
}

test('fichier seul : lisible directement, sans JavaScript ni fragment, autant de fois que voulu', async () => {
  const text = Buffer.from('Rapport trimestriel\nChiffre d’affaires : 42 k€\n');
  const { url, id, auth } = await upload(text, { name: 'rapport.txt', type: 'text/plain', zipped: false }, { maxDownloads: 1 });
  for (let i = 0; i < 3; i++) {
    const res = await fetch(url);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/plain; charset=utf-8/);
    assert.match(res.headers.get('content-disposition'), /^inline;.*rapport\.txt/);
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow, noarchive');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), text);
  }
  const status = await (await fetch(`${srv.base}/api/transfers/${id}/status`, { headers: auth })).json();
  assert.equal(status.downloads, 3);
  assert.equal(status.maxDownloads, 0);
});

test('gros fichier sur plusieurs blocs : flux déchiffré intact', { timeout: 60_000 }, async () => {
  const data = crypto.randomBytes(2 * C.CHUNK_BYTES + 777);
  const { url } = await upload(data, { name: 'video.mp4', type: 'video/mp4', zipped: false });
  const res = await fetch(url);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(res.headers.get('content-length'), String(data.length));
  assert.ok(Buffer.from(await res.arrayBuffer()).equals(data));
});

test('HTML et SVG servis en texte brut (jamais exécutés sur le domaine)', async () => {
  const { url } = await upload(Buffer.from('<script>alert(1)</script>'), { name: 'page.html', type: 'text/html', zipped: false });
  const res = await fetch(url);
  assert.match(res.headers.get('content-type'), /^text\/plain/);
});

test('archive ZIP : liste des fichiers, puis chaque fichier extrait à la volée', { timeout: 60_000 }, async () => {
  const big = crypto.randomBytes(C.CHUNK_BYTES + 5000); // à cheval sur deux blocs
  const files = [
    ['notes/lisez-moi.md', Buffer.from('# Bonjour\n\nContenu à analyser.\n'.repeat(200))],
    ['donnees.bin', big],
    ['tableau é.csv', Buffer.from('a;b\n1;2\n')],
  ];
  const zip = browserZip(files);
  const { url } = await upload(zip, { name: 'dossier.zip', type: 'application/zip', zipped: true });

  const index = await fetch(url);
  assert.equal(index.status, 200);
  assert.match(index.headers.get('content-type'), /^text\/html/);
  const html = await index.text();
  const links = [...html.matchAll(/href="([^"]+\/f\/\d+\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, '&'));
  assert.equal(links.length, 3);
  for (const [i, [name, data]] of files.entries()) {
    assert.ok(html.includes(name), name);
    const res = await fetch(links[i]);
    assert.equal(res.status, 200, name);
    assert.ok(Buffer.from(await res.arrayBuffer()).equals(data), name);
  }
  assert.match((await fetch(links[0])).headers.get('content-type'), /^text\/markdown/);

  const whole = await fetch(`${url}/zip`);
  assert.ok(Buffer.from(await whole.arrayBuffer()).equals(zip));
});

test('refusé : mauvaise clé, envoi sans l’option IA, IA + mot de passe', async () => {
  const { id } = await upload(Buffer.from('x'), { name: 'a.txt', zipped: false });
  assert.equal((await fetch(`${srv.base}/ia/${id}/${C.b64urlEncode(C.randomBytes(32))}`)).status, 404);

  const normal = await upload(Buffer.from('secret'), { name: 'a.txt', zipped: false }, { aiAccess: false, maxDownloads: 5 });
  assert.equal((await fetch(normal.url)).status, 404);

  const keys = await C.deriveKeys({ secret: C.randomBytes(32), hkdfSalt: C.randomBytes(16) });
  const res = await fetch(
    `${srv.base}/api/transfers`,
    json({
      v: 1, expiresIn: 3600, maxDownloads: 5, aiAccess: true, hasPassword: true, pwSalt: C.b64urlEncode(C.randomBytes(16)), pwIter: 600000,
      hkdfSalt: C.b64urlEncode(C.randomBytes(16)), authHash: C.b64urlEncode(await C.sha256(keys.authToken)),
    })
  );
  assert.equal(res.status, 400);
});

test('l’expéditeur peut couper l’accès IA ; le lien chiffré classique reste valable', async () => {
  const { id, url, auth } = await upload(Buffer.from('abc'), { name: 'a.txt', zipped: false });
  assert.equal((await fetch(url)).status, 200);
  assert.equal((await fetch(`${srv.base}/api/transfers/${id}/ai`, { method: 'DELETE' })).status, 404);
  assert.equal((await fetch(`${srv.base}/api/transfers/${id}/ai`, { method: 'DELETE', headers: auth })).status, 204);
  assert.equal((await fetch(url)).status, 404);
  assert.equal((await fetch(`${srv.base}/api/transfers/${id}/params`)).status, 200);
});

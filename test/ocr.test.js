'use strict';

// OCR standard (Tesseract) et OCR IA payant : Stripe et Qwen sont remplacés par un faux serveur local.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { startServer, root, needs, sh: run } = require('./helpers');
const config = require('../server/config');
const { markdownToText } = require('../server/ocr');

const fx = fs.mkdtempSync(path.join(root, 'ocr-'));
const sh = (cmd, args) => run(fx, cmd, args);

// --- Faux Stripe + faux Qwen ---------------------------------------------------
const fake = { sessions: {}, qwenCalls: 0, qwenFail: false, lastQwen: null, lastCheckout: null };
const SESSION = 'cs_test_a1B2c3D4e5F6g7H8i9J0';
const UNPAID = 'cs_test_zzzzzzzzzzzzzzzzzzzz';
fake.sessions[SESSION] = { id: SESSION, payment_status: 'paid', metadata: { app: 'convertor-ocr', pages: '100' } };
fake.sessions[UNPAID] = { id: UNPAID, payment_status: 'unpaid', metadata: { app: 'convertor-ocr', pages: '100' } };

const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const send = (status, obj) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(obj));
    if (req.headers.authorization === 'Bearer sk_test_x' && req.method === 'POST' && req.url === '/v1/checkout/sessions') {
      fake.lastCheckout = new URLSearchParams(body);
      return send(200, { id: 'cs_test_new', url: 'https://checkout.stripe.com/c/pay/cs_test_new' });
    }
    const m = /^\/v1\/checkout\/sessions\/([^/?]+)$/.exec(req.url);
    if (m && req.method === 'GET') return fake.sessions[m[1]] ? send(200, fake.sessions[m[1]]) : send(404, { error: { message: 'No such checkout.session' } });
    if (req.url === '/qwen/chat/completions' && req.headers.authorization === 'Bearer qk') {
      fake.qwenCalls++;
      fake.lastQwen = JSON.parse(body);
      if (fake.qwenFail) return send(500, { error: { message: 'boom' } });
      return send(200, { choices: [{ message: { content: '```markdown\n# Facture\n\n| Article | Prix |\n| --- | --- |\n| Café | 2 € |\n```' } }] });
    }
    send(404, { error: { message: 'inconnu' } });
  });
});

let srv;
let mockBase;
test.before(async () => {
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  mockBase = `http://127.0.0.1:${mock.address().port}`;
  srv = await startServer();
});
test.after(() => {
  mock.close();
  return srv?.close();
});

function enableAi(on) {
  Object.assign(config.ocr, on ? { stripeKey: 'sk_test_x', qwenKey: 'qk', stripeApi: mockBase, qwenBase: `${mockBase}/qwen` } : { stripeKey: '', qwenKey: '' });
}

const post = async (url, body) => {
  const res = await fetch(`${srv.base}${url}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { res, json: await res.json() };
};

async function ocr(names, options) {
  const form = new FormData();
  form.append('options', JSON.stringify(options));
  for (const n of names) form.append('files', new Blob([fs.readFileSync(path.join(fx, n))]), n);
  const res = await fetch(`${srv.base}/api/tools/ocr`, { method: 'POST', body: form });
  const buf = Buffer.from(await res.arrayBuffer());
  const info = res.headers.get('x-convertor-info') && JSON.parse(decodeURIComponent(res.headers.get('x-convertor-info')));
  return { res, buf, info };
}

test('OCR standard : image → texte, PDF scanné → PDF cherchable', { ...needs('tesseract', 'convert', 'pdftoppm', 'pdftotext', 'convert:pdf'), timeout: 120_000 }, async () => {
  sh('convert', ['-size', '1400x200', 'xc:white', '-fill', 'black', '-pointsize', '64', '-annotate', '+40+120', 'Facture 2026 total 1250 euros', 'scan.png']);
  sh('convert', ['scan.png', 'scan.png', 'scan.pdf']);

  const txt = await ocr(['scan.png'], { engine: 'standard', output: 'txt' });
  assert.equal(txt.res.status, 200);
  assert.match(txt.res.headers.get('content-disposition'), /scan\.txt/);
  assert.match(txt.buf.toString(), /Facture 2026/);
  assert.deepEqual(txt.info, { ocr: { pages: 1 } });

  const pdf = await ocr(['scan.pdf'], { engine: 'standard', output: 'pdf' });
  assert.equal(pdf.res.status, 200);
  assert.match(pdf.res.headers.get('content-disposition'), /scan-ocr\.pdf/);
  assert.equal(pdf.info.ocr.pages, 2);
  fs.writeFileSync(path.join(fx, 'out.pdf'), pdf.buf);
  const text = sh('pdftotext', ['out.pdf', '-']);
  assert.equal((text.match(/Facture 2026/g) || []).length, 2);

  // Sortie Markdown réservée au mode IA ; format non accepté.
  assert.equal((await ocr(['scan.png'], { engine: 'standard', output: 'md' })).res.status, 422);
});

test('OCR IA désactivé tant que les clés manquent', async () => {
  enableAi(false);
  const offer = await (await fetch(`${srv.base}/api/ocr/offer`)).json();
  assert.deepEqual(offer, { enabled: false, packs: [] });
  assert.equal((await post('/api/ocr/checkout', { pack: 'p100' })).res.status, 503);
});

test('OCR IA : achat (Apple Pay via Stripe Checkout), crédit, lecture, remboursement si échec', { ...needs('convert'), timeout: 60_000 }, async () => {
  enableAi(true);
  sh('convert', ['-size', '600x200', 'xc:white', 'page.png']);

  const offer = await (await fetch(`${srv.base}/api/ocr/offer`)).json();
  assert.equal(offer.enabled, true);
  assert.deepEqual(offer.packs.map((p) => [p.id, p.pages, p.cents]), [['p100', 100, 199], ['p500', 500, 599]]);
  assert.match(offer.packs[0].price, /1,99/);

  // Paiement : session Stripe Checkout (aucun moyen de paiement imposé → Apple Pay / Google Pay / carte).
  const checkout = await post('/api/ocr/checkout', { pack: 'p100' });
  assert.equal(checkout.json.url, 'https://checkout.stripe.com/c/pay/cs_test_new');
  assert.equal(fake.lastCheckout.get('line_items[0][price_data][unit_amount]'), '199');
  assert.equal(fake.lastCheckout.get('metadata[pages]'), '100');
  assert.equal(fake.lastCheckout.get('payment_method_types[0]'), null);
  assert.match(fake.lastCheckout.get('success_url'), /\?ocr_session=\{CHECKOUT_SESSION_ID\}#outils$/);
  assert.equal((await post('/api/ocr/checkout', { pack: 'p7' })).res.status, 400);

  // Retour de Stripe : session payée → jeton ; réclamer deux fois ne double pas le crédit.
  const claim = await post('/api/ocr/claim', { session: SESSION });
  assert.equal(claim.res.status, 200);
  assert.equal(claim.json.pages, 100);
  const again = await post('/api/ocr/claim', { session: SESSION });
  assert.equal(again.json.token, claim.json.token);
  assert.equal(again.json.remaining, 100);
  assert.equal((await post('/api/ocr/claim', { session: UNPAID })).res.status, 402);
  assert.equal((await post('/api/ocr/claim', { session: 'cs_test_inconnuinconnu' })).res.status, 400);
  assert.equal((await post('/api/ocr/claim', { session: '../../etc' })).res.status, 400);

  // Jeton falsifié : ignoré.
  const forged = `${SESSION}.${'A'.repeat(43)}`;
  assert.equal((await post('/api/ocr/balance', { tokens: [forged] })).json.remaining, 0);

  // Lecture IA : 1 page débitée, Markdown rendu sans le bloc ```.
  const token = claim.json.token;
  const md = await ocr(['page.png'], { engine: 'ia', output: 'md', credits: [token] });
  assert.equal(md.res.status, 200);
  assert.match(md.res.headers.get('content-disposition'), /page\.md/);
  assert.equal(md.buf.toString(), '# Facture\n\n| Article | Prix |\n| --- | --- |\n| Café | 2 € |\n');
  assert.deepEqual(md.info, { ocr: { pages: 1, remaining: 99 } });
  assert.match(fake.lastQwen.messages[0].content[0].image_url.url, /^data:image\/jpeg;base64,/);
  assert.equal(fake.lastQwen.model, 'qwen-vl-ocr');

  const txt = await ocr(['page.png'], { engine: 'ia', output: 'txt', credits: [token] });
  assert.equal(txt.buf.toString(), 'Facture\n\nArticle\tPrix\nCafé\t2 €\n');

  // Échec du service : rien n'est décompté.
  fake.qwenFail = true;
  const failed = await ocr(['page.png'], { engine: 'ia', output: 'md', credits: [token] });
  assert.equal(failed.res.status, 422);
  assert.match(JSON.parse(failed.buf).error, /pas été décomptées/);
  fake.qwenFail = false;
  assert.equal((await post('/api/ocr/balance', { tokens: [token] })).json.remaining, 98);

  // Sans crédit : refusé avant tout appel au service.
  const calls = fake.qwenCalls;
  const none = await ocr(['page.png'], { engine: 'ia', output: 'md', credits: [] });
  assert.equal(none.res.status, 422);
  assert.match(JSON.parse(none.buf).error, /aucun crédit/);
  assert.equal(fake.qwenCalls, calls);
  enableAi(false);
});

test('Markdown → texte brut', () => {
  assert.equal(markdownToText('## Titre\n**gras**\n| a | b |\n|:--|--:|\n| 1 | 2 |'), 'Titre\ngras\na\tb\n1\t2');
});

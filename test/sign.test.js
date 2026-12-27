'use strict';

// « Remplir et signer » : remplissage, mise à jour incrémentale, signature PAdES (CMS vérifiée ici
// avec le module crypto de Node), horodatage RFC 3161 (autorité simulée), plusieurs signataires.
// Sans outil système, sauf l'aperçu (pdftoppm) et un contrôle facultatif par pdfsig.

process.env.SIGN_TSA_URLS = 'off';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts, degrees, PDFName } = require('pdf-lib');
const { startServer, root, needs, sh } = require('./helpers');
const der = require('../server/sign/der');
const { Authority, fetchTimestamp, OID } = require('../server/sign/pki');
const { inspect, fillAndSign, pdfText, frame, SignError } = require('../server/sign/pdf');

const dir = path.join(root, 'sign-fixtures');
fs.mkdirSync(dir, { recursive: true });

const PNG =
  'data:image/png;base64,' +
  // 4×2 px, encre bleue opaque.
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAAB/qH1jAAAAE0lEQVR42mPkN573nwEJMDGgAQA5uQHj8y5kWwAAAABJRU5ErkJggg==';

async function makePdf({ objectStreams = false } = {}) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([595, 842]);
  p1.drawText('Contrat', { x: 50, y: 780, size: 20, font });
  const form = doc.getForm();
  form.createTextField('nom').addToPage(p1, { x: 50, y: 700, width: 200, height: 20 });
  form.createCheckBox('accord').addToPage(p1, { x: 50, y: 660, width: 14, height: 14 });
  const p2 = doc.addPage([595, 842]);
  p2.setRotation(degrees(90));
  return Buffer.from(await doc.save({ useObjectStreams: objectStreams }));
}

let authority;
async function getAuthority() {
  authority ??= await Authority.load(path.join(dir, 'autorite'));
  return authority;
}

/** Vérifie la signature n° `index` : plages, empreinte, signature CMS, chaîne vers l'autorité. */
function verifySignature(pdf, index = 0) {
  const s = pdf.toString('latin1');
  const ranges = [...s.matchAll(/\/ByteRange \[(\d+) (\d+) (\d+) (\d+)\]/g)].map((m) => m.slice(1).map(Number));
  const [a, b, c, d] = ranges[index];
  assert.equal(a, 0);
  const hex = s.slice(b + 1, c - 1);
  assert.match(s.slice(b, b + 1) + s.slice(c - 1, c), /^<>$/);
  const reserved = Buffer.from(hex, 'hex');
  const cms = Buffer.from(der.read(reserved).raw);
  const digest = crypto.createHash('sha256').update(pdf.subarray(a, b)).update(pdf.subarray(c, c + d)).digest();

  const ci = der.children(cms, der.read(cms));
  assert.equal(der.decodeOid(ci[0].content), OID.signedData);
  const sd = der.children(cms, der.children(cms, ci[1])[0]);
  const certs = der.children(cms, sd[3]).map((n) => new crypto.X509Certificate(Buffer.from(n.raw)));
  const signerInfo = der.children(cms, der.children(cms, sd[4])[0]);
  const signedAttrsNode = signerInfo[3];
  assert.equal(signedAttrsNode.tag, 0xa0);
  const signedAttrs = Buffer.concat([Buffer.from([0x31]), signedAttrsNode.raw.subarray(1)]);
  const attrs = Object.fromEntries(der.children(cms, signedAttrsNode).map((attr) => {
    const [id, values] = der.children(cms, attr);
    return [der.decodeOid(id.content), der.children(cms, values)[0]];
  }));
  assert.ok(attrs[OID.contentType] && attrs[OID.signingCertV2], 'attributs PAdES présents');
  assert.ok(!attrs['1.2.840.113549.1.9.5'], 'pas de signing-time (PAdES baseline)');
  assert.deepEqual(attrs[OID.messageDigest].content, digest, 'empreinte des plages signées');
  const leaf = certs[0];
  assert.ok(crypto.verify('sha256', signedAttrs, leaf.publicKey, signerInfo[5].content), 'signature CMS valide');
  assert.ok(leaf.verify(certs[1].publicKey), 'certificat émis par l’autorité');
  const unsigned = signerInfo[6] ? der.children(cms, signerInfo[6]).map((n) => der.decodeOid(der.children(cms, n)[0].content)) : [];
  return { leaf, ranges, end: c + d, timestamped: unsigned.includes(OID.timeStampToken) };
}

test('texte PDF : accents gardés, le reste translittéré ou remplacé', () => {
  assert.equal(pdfText('Éléonore œuvre 5 € ’'), 'Éléonore œuvre 5 € ’');
  assert.equal(pdfText('Łukasz 漢'), 'Lukasz ?');
});

test('repère de page : affichage ⇄ PDF pour chaque rotation', async () => {
  const doc = await PDFDocument.create();
  for (const r of [0, 90, 180, 270]) {
    const page = doc.addPage([300, 500]);
    page.setRotation(degrees(r));
    const f = frame(page);
    assert.deepEqual([f.width, f.height], r % 180 ? [500, 300] : [300, 500]);
    const [X, Y] = f.toUser(20, 40);
    assert.deepEqual(f.fromUser(X, Y), [20, 40]);
  }
});

test('inspect : pages, champs à remplir, aucune signature', async () => {
  const info = await inspect(await makePdf());
  assert.deepEqual(info.pages, [{ width: 595, height: 842 }, { width: 842, height: 595 }]);
  assert.deepEqual(info.fields.map((f) => [f.name, f.type, f.page]), [['nom', 'text', 0], ['accord', 'checkbox', 0]]);
  assert.deepEqual(info.fields[0].rect, { x: 49.5, y: 121.5, w: 201, h: 21 });
  assert.equal(info.signatures, 0);
  await assert.rejects(inspect(Buffer.from('pas un pdf')), SignError);
});

test('remplir sans signature électronique : mise à jour incrémentale, original intact', async () => {
  for (const objectStreams of [false, true]) {
    const src = await makePdf({ objectStreams });
    const { pdf, info } = await fillAndSign(src, {
      fields: { nom: 'Camille Martin', accord: true },
      images: [PNG],
      items: [
        { type: 'text', page: 0, x: 50, y: 300, size: 12, text: 'Lu et approuvé\n27/12/2026' },
        { type: 'image', role: 'signature', page: 0, x: 300, y: 600, w: 160, h: 80, img: 0 },
        { type: 'check', page: 1, x: 100, y: 100, w: 14, h: 14 },
      ],
    });
    assert.equal(info.filledFields, 2);
    assert.ok(pdf.subarray(0, src.length).equals(src), 'octets d’origine conservés');
    const tail = pdf.subarray(src.length).toString('latin1');
    assert.match(tail, objectStreams ? /\/Type \/XRef/ : /\nxref\n/);
    assert.match(tail, /\/Prev \d+/);
    const doc = await PDFDocument.load(pdf);
    assert.equal(doc.getForm().getTextField('nom').getText(), 'Camille Martin');
    assert.equal(doc.getForm().getCheckBox('accord').isChecked(), true);
    assert.equal(doc.getPageCount(), 2);
  }
});

test('signature électronique PAdES : CMS valide, page de preuve, certificat au nom du signataire', async () => {
  const src = await makePdf();
  const { pdf, info } = await fillAndSign(
    src,
    {
      images: [PNG],
      items: [{ type: 'image', role: 'signature', page: 0, x: 300, y: 600, w: 160, h: 80, img: 0 }],
      esign: { enabled: true, signer: 'Camille Martin', email: 'camille@exemple.fr', reason: 'Lu et approuvé', location: 'Lyon' },
    },
    { authority: await getAuthority(), fileName: 'contrat.pdf' }
  );
  assert.equal(info.esign, true);
  assert.equal(info.timestamped, false);
  const v = verifySignature(pdf);
  assert.equal(v.end, pdf.length, 'la signature couvre tout le fichier');
  assert.match(v.leaf.subject, /CN=Camille Martin/);
  assert.match(v.leaf.subject, /camille@exemple\.fr/);
  const s = pdf.toString('latin1');
  assert.match(s, /\/SubFilter \/ETSI\.CAdES\.detached/);
  assert.match(s, /\/SigFlags 3/);
  const doc = await PDFDocument.load(pdf);
  assert.equal(doc.getPageCount(), 3, 'page « Certificat de signature » ajoutée');
  const sig = doc.getForm().getFields().find((f) => f.constructor.name === 'PDFSignature');
  assert.ok(sig, 'champ de signature présent');
  fs.writeFileSync(path.join(dir, 'signe.pdf'), pdf);
});

test('deux signataires successifs : la première signature reste valide, pas de page ajoutée', async () => {
  const auth = await getAuthority();
  const first = (await fillAndSign(await makePdf(), { esign: { enabled: true, signer: 'Camille Martin' } }, { authority: auth })).pdf;
  const { pdf, info } = await fillAndSign(first, { images: [PNG], items: [{ type: 'image', role: 'signature', page: 0, x: 300, y: 700, w: 100, h: 50, img: 0 }], esign: { enabled: true, signer: 'Dominique Petit' } }, { authority: auth });
  assert.equal(info.proofSkipped, true);
  assert.ok(pdf.subarray(0, first.length).equals(first));
  const a = verifySignature(pdf, 0);
  const b = verifySignature(pdf, 1);
  assert.equal(a.end, first.length);
  assert.equal(b.end, pdf.length);
  assert.match(b.leaf.subject, /CN=Dominique Petit/);
  assert.equal((await inspect(pdf)).signatures, 2);
  assert.equal((await PDFDocument.load(pdf)).getPageCount(), 3);
});

test('horodatage RFC 3161 : jeton vérifié (empreinte, nonce) puis inséré dans la signature', async () => {
  // Autorité simulée : répond un TSTInfo reprenant l'empreinte et le nonce demandés.
  const fakeTsa = async (url, { body }) => {
    const req = der.children(body, der.read(body));
    const imprint = der.children(body, req[1]);
    const hash = imprint[1].content;
    const nonce = req[2].content;
    const tst = der.seq(der.int(1), der.oid('1.2.3.4'), der.seq(der.seq(der.oid(OID.sha256)), der.octet(hash)), der.int(42), der.tlv(0x18, Buffer.from('20261227120000Z')), der.int(Buffer.from(nonce)));
    const token = der.seq(der.oid(OID.signedData), der.ctx(0, der.seq(der.int(3), der.set(), der.seq(der.oid(OID.tstInfo), der.ctx(0, der.octet(tst))), der.set())));
    const resp = der.seq(der.seq(der.int(0)), token);
    return { ok: true, arrayBuffer: async () => resp };
  };
  const r = await fetchTimestamp(['http://tsa.test'], Buffer.from('signature'), { fetchImpl: fakeTsa });
  assert.equal(r.time.toISOString(), '2026-12-27T12:00:00.000Z');

  const bad = async (url, opts) => {
    const res = await fakeTsa(url, opts);
    const buf = Buffer.from(await res.arrayBuffer());
    buf[buf.length - 1] ^= 1; // nonce modifié
    return { ok: true, arrayBuffer: async () => buf };
  };
  assert.equal(await fetchTimestamp(['http://tsa.test'], Buffer.from('signature'), { fetchImpl: bad }), null);

  const { pdf, info } = await fillAndSign(await makePdf(), { esign: { enabled: true, signer: 'Camille Martin', proof: false } }, {
    authority: await getAuthority(),
    timestamp: async (sig) => (await fetchTimestamp(['http://tsa.test'], sig, { fetchImpl: fakeTsa })).token,
  });
  assert.equal(info.timestamped, true);
  assert.equal(verifySignature(pdf).timestamped, true);
  assert.equal((await PDFDocument.load(pdf)).getPageCount(), 2, 'pas de page de preuve si décochée');
});

test('demandes refusées : rien à ajouter, image invalide, signataire absent', async () => {
  const src = await makePdf();
  await assert.rejects(fillAndSign(src, {}), /Rien à ajouter/);
  await assert.rejects(fillAndSign(src, { images: ['data:image/png;base64,AAAA'], items: [] }), /Image de signature invalide/);
  await assert.rejects(fillAndSign(src, { esign: { enabled: true, signer: ' ' } }, { authority: await getAuthority() }), /nom du signataire/);
  await assert.rejects(fillAndSign(src, { items: [{ type: 'text', page: 5, x: 1, y: 1, text: 'x' }] }), SignError);
  await assert.rejects(fillAndSign(src, { items: [{ type: 'script', page: 0, x: 1, y: 1, w: 1, h: 1 }] }), /inconnu/);
});

test('autorité : créée une fois puis rechargée à l’identique', async () => {
  const a = await getAuthority();
  const b = await Authority.load(path.join(dir, 'autorite'));
  assert.equal(a.fingerprint, b.fingerprint);
  const ca = new crypto.X509Certificate(a.cert);
  assert.equal(ca.ca, true);
  assert.ok(ca.verify(ca.publicKey));
  assert.equal(fs.statSync(path.join(dir, 'autorite', 'autorite.key.pem')).mode & 0o777, 0o600);
});

test('pdfsig (Poppler) valide la signature', needs('pdfsig'), () => {
  const out = sh(dir, 'pdfsig', ['-nssdir', dir, 'signe.pdf']);
  assert.match(out, /Signature is Valid/);
  assert.match(out, /ETSI\.CAdES\.detached/);
});

test('API : aperçu puis PDF signé', needs('pdftoppm'), async () => {
  const srv = await startServer();
  try {
    const src = await makePdf();
    const form = new FormData();
    form.append('file', new Blob([src], { type: 'application/pdf' }), 'contrat.pdf');
    const prev = await fetch(`${srv.base}/api/sign/preview`, { method: 'POST', body: form });
    assert.equal(prev.status, 200);
    const info = await prev.json();
    assert.equal(info.images.length, 2);
    assert.match(info.images[0], /^data:image\/jpeg;base64,/);

    const form2 = new FormData();
    form2.append('request', JSON.stringify({ fields: { nom: 'Camille' }, esign: { enabled: true, signer: 'Camille Martin' } }));
    form2.append('file', new Blob([src], { type: 'application/pdf' }), 'contrat.pdf');
    const res = await fetch(`${srv.base}/api/sign/apply`, { method: 'POST', body: form2 });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-disposition'), /contrat-signe\.pdf/);
    const meta = JSON.parse(decodeURIComponent(res.headers.get('x-convertor-info')));
    assert.equal(meta.sign.esign, true);
    verifySignature(Buffer.from(await res.arrayBuffer()));

    const form3 = new FormData();
    form3.append('request', '{}');
    form3.append('file', new Blob([Buffer.from('nope')]), 'x.pdf');
    const bad = await fetch(`${srv.base}/api/sign/apply`, { method: 'POST', body: form3 });
    assert.equal(bad.status, 422);
  } finally {
    await srv.close();
  }
});

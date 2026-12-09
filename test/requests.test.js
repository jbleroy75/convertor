'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { transport } = require('../server/push');
const C = require('../public/js/crypto.js');
const { startServer } = require('./helpers');

// Les notifications partent vers les services de push des navigateurs : interceptées ici.
const sent = [];
transport.sendNotification = async (sub, body) => {
  sent.push({ endpoint: sub.endpoint, body: JSON.parse(body) });
  return { statusCode: 201 };
};

let srv;
test.before(async () => (srv = await startServer()));
test.after(() => srv.close());

const json = (body, headers = {}, method = 'POST') => ({ method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
const SUB = { endpoint: 'https://fcm.googleapis.com/fcm/send/abc123', keys: { p256dh: C.b64urlEncode(C.randomBytes(65)), auth: C.b64urlEncode(C.randomBytes(16)) } };
const until = async (fn) => {
  for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
};

/** Navigateur du demandeur : crée la demande. */
async function createRequest(info = { title: 'Pièces du dossier Dupont', message: 'Pièce d’identité + 3 bulletins de salaire' }) {
  const ownerToken = C.randomBytes(32);
  const { pub, inbox } = await C.generateRequestKeys(ownerToken);
  const encInfo = C.b64urlEncode(await C.encryptMeta(await C.requestInfoKey(pub), info));
  const res = await fetch(`${srv.base}/api/requests`, json({ v: 1, openFor: 7 * 86400, encInfo, ownerHash: C.b64urlEncode(await C.sha256(ownerToken)) }));
  assert.equal(res.status, 201);
  const { id } = await res.json();
  return { id, pub, inbox, auth: { Authorization: `Bearer ${C.b64urlEncode(ownerToken)}` } };
}

/** Navigateur de la personne qui dépose (n'a que le lien de dépôt : id + clé publique). */
async function deposit(id, pub, data, meta) {
  const info = await (await fetch(`${srv.base}/api/requests/${id}`)).json();
  const secret = C.randomBytes(32);
  const hkdfSalt = C.randomBytes(16);
  const keys = await C.deriveKeys({ secret, hkdfSalt });
  const res = await fetch(`${srv.base}/api/transfers`, json({ v: 1, expiresIn: 3600, maxDownloads: 1, requestId: id, hkdfSalt: C.b64urlEncode(hkdfSalt), authHash: C.b64urlEncode(await C.sha256(keys.authToken)) }));
  if (res.status !== 201) return { status: res.status, info };
  const created = await res.json();
  const auth = { Authorization: `Bearer ${created.ownerToken}` };
  assert.equal((await fetch(`${srv.base}/api/transfers/${created.id}/chunks/0`, { method: 'PUT', headers: auth, body: await C.encryptChunk(keys.fileKey, 0, true, data) })).status, 204);
  const encMeta = C.b64urlEncode(await C.encryptMeta(keys.metaKey, { size: data.length, ...meta }));
  const wrappedKey = C.b64urlEncode(await C.wrapSecret(pub, secret));
  const done = await fetch(`${srv.base}/api/transfers/${created.id}/complete`, json({ chunkCount: 1, encMeta, wrappedKey }, auth));
  return { status: done.status, info, id: created.id };
}

test('demande de fichiers : dépôt chiffré, lisible uniquement avec la boîte de réception', async () => {
  const r = await createRequest();
  const data = crypto.randomBytes(5000);
  const d = await deposit(r.id, r.pub, data, { name: 'cni.pdf', from: 'Marie', message: 'Voici ma pièce' });
  assert.equal(d.status, 200);
  // La page de dépôt déchiffre le titre avec la clé publique (que le serveur n'a pas).
  assert.deepEqual(await C.decryptMeta(await C.requestInfoKey(r.pub), C.b64urlDecode(d.info.encInfo)), { title: 'Pièces du dossier Dupont', message: 'Pièce d’identité + 3 bulletins de salaire' });
  assert.equal(d.info.open, true);

  // Sans le jeton propriétaire : rien.
  assert.equal((await fetch(`${srv.base}/api/requests/${r.id}/deposits`)).status, 404);

  // Le demandeur : liste, déballe la clé, déchiffre les métadonnées puis télécharge comme un transfert normal.
  const { privateKey } = await C.openInbox(r.inbox);
  const list = await (await fetch(`${srv.base}/api/requests/${r.id}/deposits`, { headers: r.auth })).json();
  assert.equal(list.deposits.length, 1);
  const dep = list.deposits[0];
  assert.equal(dep.size, 5000);
  const secret = await C.unwrapSecret(privateKey, C.b64urlDecode(dep.wrappedKey));
  const keys = await C.deriveKeys({ secret, hkdfSalt: C.b64urlDecode(dep.hkdfSalt) });
  const meta = await C.decryptMeta(keys.metaKey, C.b64urlDecode(dep.encMeta));
  assert.equal(meta.from, 'Marie');
  const headers = { 'X-Auth': C.b64urlEncode(keys.authToken) };
  for (let i = 0; i < 2; i++) {
    const { ticket } = await (await fetch(`${srv.base}/api/transfers/${dep.id}/claim`, { method: 'POST', headers })).json();
    const chunk = new Uint8Array(await (await fetch(`${srv.base}/api/transfers/${dep.id}/chunks/0`, { headers: { 'X-Ticket': ticket } })).arrayBuffer());
    assert.ok(Buffer.from(await C.decryptChunk(keys.fileKey, 0, true, chunk)).equals(data), 'téléchargeable plusieurs fois');
  }

  // Une autre boîte de réception ne peut pas déballer la clé.
  const other = await createRequest();
  await assert.rejects(C.unwrapSecret((await C.openInbox(other.inbox)).privateKey, C.b64urlDecode(dep.wrappedKey)));
});

test('demande close ou supprimée : plus de dépôt, dépôts effacés', async () => {
  const r = await createRequest();
  const d = await deposit(r.id, r.pub, Buffer.from('a'), { name: 'a.txt' });
  assert.equal((await fetch(`${srv.base}/api/requests/${r.id}/close`, { method: 'POST', headers: r.auth })).status, 204);
  assert.equal((await deposit(r.id, r.pub, Buffer.from('b'), { name: 'b.txt' })).status, 404);
  assert.equal((await (await fetch(`${srv.base}/api/requests/${r.id}`)).json()).open, false);
  assert.equal((await (await fetch(`${srv.base}/api/requests/${r.id}/deposits`, { headers: r.auth })).json()).deposits.length, 1);
  assert.equal((await fetch(`${srv.base}/api/requests/${r.id}`, { method: 'DELETE', headers: r.auth })).status, 204);
  assert.equal((await fetch(`${srv.base}/api/requests/${r.id}`)).status, 404);
  assert.equal(srv.store.get(d.id), null);
});

test('dépôt sans clé emballée, ou avec mot de passe : refusé', async () => {
  const r = await createRequest();
  const keys = await C.deriveKeys({ secret: C.randomBytes(32), hkdfSalt: C.randomBytes(16) });
  const bad = await fetch(`${srv.base}/api/transfers`, json({ v: 1, expiresIn: 3600, maxDownloads: 1, requestId: r.id, hasPassword: true, pwSalt: C.b64urlEncode(C.randomBytes(16)), pwIter: 600000, hkdfSalt: C.b64urlEncode(C.randomBytes(16)), authHash: C.b64urlEncode(await C.sha256(keys.authToken)) }));
  assert.equal(bad.status, 400);
  const created = await (await fetch(`${srv.base}/api/transfers`, json({ v: 1, expiresIn: 3600, maxDownloads: 1, requestId: r.id, hkdfSalt: C.b64urlEncode(C.randomBytes(16)), authHash: C.b64urlEncode(await C.sha256(keys.authToken)) }))).json();
  const auth = { Authorization: `Bearer ${created.ownerToken}` };
  await fetch(`${srv.base}/api/transfers/${created.id}/chunks/0`, { method: 'PUT', headers: auth, body: await C.encryptChunk(keys.fileKey, 0, true, new Uint8Array(3)) });
  const done = await fetch(`${srv.base}/api/transfers/${created.id}/complete`, json({ chunkCount: 1, encMeta: C.b64urlEncode(new Uint8Array(40)) }, auth));
  assert.equal(done.status, 400);
});

test('notifications : nouveau dépôt, téléchargement ; abonnements hors services de push refusés', async () => {
  const key = await (await fetch(`${srv.base}/api/push/key`)).json();
  assert.match(key.publicKey, /^[A-Za-z0-9_-]{80,}$/);

  const r = await createRequest();
  assert.equal((await fetch(`${srv.base}/api/requests/${r.id}/push`, json({ subscription: { ...SUB, endpoint: 'https://169.254.169.254/latest' } }, r.auth))).status, 400);
  assert.equal((await fetch(`${srv.base}/api/requests/${r.id}/push`, json({ subscription: SUB }))).status, 404);
  assert.equal((await fetch(`${srv.base}/api/requests/${r.id}/push`, json({ subscription: SUB }, r.auth))).status, 204);
  sent.length = 0;
  await deposit(r.id, r.pub, Buffer.from('x'), { name: 'x.txt' });
  await until(() => sent.length);
  assert.deepEqual(sent[0], { endpoint: SUB.endpoint, body: { type: 'deposit', id: r.id, count: 1 } });

  // Envoi classique : notification au téléchargement.
  const secret = C.randomBytes(32);
  const hkdfSalt = C.randomBytes(16);
  const keys = await C.deriveKeys({ secret, hkdfSalt });
  const created = await (await fetch(`${srv.base}/api/transfers`, json({ v: 1, expiresIn: 3600, maxDownloads: 5, hkdfSalt: C.b64urlEncode(hkdfSalt), authHash: C.b64urlEncode(await C.sha256(keys.authToken)) }))).json();
  const auth = { Authorization: `Bearer ${created.ownerToken}` };
  await fetch(`${srv.base}/api/transfers/${created.id}/chunks/0`, { method: 'PUT', headers: auth, body: await C.encryptChunk(keys.fileKey, 0, true, new Uint8Array(3)) });
  await fetch(`${srv.base}/api/transfers/${created.id}/complete`, json({ chunkCount: 1, encMeta: C.b64urlEncode(await C.encryptMeta(keys.metaKey, { name: 'a' })) }, auth));
  assert.equal((await fetch(`${srv.base}/api/transfers/${created.id}/push`, json({ subscription: SUB }, auth))).status, 204);
  assert.equal((await (await fetch(`${srv.base}/api/transfers/${created.id}/status`, { headers: auth })).json()).notify, true);
  sent.length = 0;
  await fetch(`${srv.base}/api/transfers/${created.id}/claim`, { method: 'POST', headers: { 'X-Auth': C.b64urlEncode(keys.authToken) } });
  await until(() => sent.length);
  assert.deepEqual(sent[0].body, { type: 'download', id: created.id, count: 1 });

  assert.equal((await fetch(`${srv.base}/api/transfers/${created.id}/push`, json({ endpoint: SUB.endpoint }, auth, 'DELETE'))).status, 204);
  assert.equal((await (await fetch(`${srv.base}/api/transfers/${created.id}/status`, { headers: auth })).json()).notify, false);
});

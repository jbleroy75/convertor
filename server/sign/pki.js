'use strict';

// Certificats et signatures CMS pour la signature électronique des PDF (PAdES).
//
// - Une autorité « Convertor » (clé RSA 3072, créée au premier démarrage dans DATA_DIR/sign)
//   émet, pour chaque signature, un certificat à usage unique au nom déclaré par le signataire.
//   La clé privée de ce certificat est créée pour la signature puis oubliée : personne (pas même
//   le serveur) ne peut s'en resservir pour signer un autre document.
// - La signature est une CAdES détachée conforme au profil PAdES baseline (ETSI EN 319 142-1) :
//   attributs signés content-type, message-digest et signing-certificate-v2, pas de signing-time
//   (l'heure est dans /M du dictionnaire de signature) ; jeton d'horodatage RFC 3161 d'une autorité
//   tierce en attribut non signé (niveau B-T) quand elle répond, sinon niveau B-B.

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const der = require('./der');

const OID = {
  cn: '2.5.4.3',
  o: '2.5.4.10',
  ou: '2.5.4.11',
  c: '2.5.4.6',
  email: '1.2.840.113549.1.9.1',
  rsa: '1.2.840.113549.1.1.1',
  sha256Rsa: '1.2.840.113549.1.1.11',
  sha256: '2.16.840.1.101.3.4.2.1',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  ski: '2.5.29.14',
  aki: '2.5.29.35',
  data: '1.2.840.113549.1.7.1',
  signedData: '1.2.840.113549.1.7.2',
  contentType: '1.2.840.113549.1.9.3',
  messageDigest: '1.2.840.113549.1.9.4',
  signingCertV2: '1.2.840.113549.1.9.16.2.47',
  timeStampToken: '1.2.840.113549.1.9.16.2.14',
  tstInfo: '1.2.840.113549.1.9.16.1.4',
};

const algSha256 = () => der.seq(der.oid(OID.sha256));
const algSha256Rsa = () => der.seq(der.oid(OID.sha256Rsa), der.nul());
const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

function name(parts) {
  return der.seq(
    ...parts.map(([type, value]) => der.set(der.seq(der.oid(OID[type]), type === 'email' ? der.ia5(value) : type === 'c' ? der.tlv(0x13, Buffer.from(value)) : der.utf8(value))))
  );
}

function extension(id, critical, value) {
  return der.seq(der.oid(id), critical ? der.bool(true) : null, der.octet(value));
}

/** Identifiant de clé (RFC 5280 §4.2.1.2, méthode 1) : SHA-1 de la clé publique. */
function keyId(spkiDer) {
  const top = der.read(spkiDer);
  const bits = der.children(spkiDer, top)[1];
  return crypto.createHash('sha1').update(bits.content.subarray(1)).digest();
}

function serialNumber() {
  const b = crypto.randomBytes(16);
  b[0] = (b[0] & 0x7f) | 0x40;
  return b;
}

/** Certificat X.509 v3 signé par `issuerKey` (RSA, SHA-256). */
function makeCert({ serial, issuer, subject, notBefore, notAfter, publicKey, issuerKeyId, issuerKey, ca }) {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const ski = keyId(spki);
  const exts = [
    extension(OID.basicConstraints, true, ca ? der.seq(der.bool(true)) : der.seq()),
    // CA : keyCertSign + cRLSign ; signataire : digitalSignature + nonRepudiation.
    extension(OID.keyUsage, true, ca ? der.bitString(Buffer.from([0x06]), 1) : der.bitString(Buffer.from([0xc0]), 6)),
    extension(OID.ski, false, der.octet(ski)),
    extension(OID.aki, false, der.seq(der.tlv(0x80, issuerKeyId || ski))),
  ];
  const tbs = der.seq(der.ctx(0, der.int(2)), der.int(serial), algSha256Rsa(), issuer, der.seq(der.time(notBefore), der.time(notAfter)), subject, spki, der.ctx(3, der.seq(...exts)));
  const sig = crypto.sign('sha256', tbs, issuerKey);
  return der.seq(tbs, algSha256Rsa(), der.bitString(sig));
}

/** Champs utiles d'un certificat DER : numéro de série, émetteur et sujet (encodages bruts). */
function parseCert(certDer) {
  const top = der.read(certDer);
  const tbs = der.children(certDer, top)[0];
  const f = der.children(certDer, tbs);
  const off = f[0].tag === 0xa0 ? 1 : 0;
  return { serial: f[off].content, issuer: f[off + 2].raw, subject: f[off + 4].raw, spki: f[off + 5].raw };
}

const CA_SUBJECT = [
  ['c', 'FR'],
  ['o', 'Convertor (convertor.jbleroy.fr)'],
  ['cn', 'Convertor - Autorite de signature'],
];

class Authority {
  constructor({ key, cert }) {
    this.key = key;
    this.cert = cert;
    const p = parseCert(cert);
    this.subject = p.subject;
    this.keyId = keyId(p.spki);
    this.fingerprint = sha256(cert).toString('hex');
  }

  /** Charge l'autorité depuis `dir`, ou la crée (une fois) si elle n'existe pas. */
  static async load(dir) {
    const keyFile = path.join(dir, 'autorite.key.pem');
    const certFile = path.join(dir, 'autorite.crt.der');
    try {
      const [k, c] = await Promise.all([fsp.readFile(keyFile, 'utf8'), fsp.readFile(certFile)]);
      return new Authority({ key: crypto.createPrivateKey(k), cert: c });
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const { privateKey, publicKey } = await generate(3072);
    const subject = name(CA_SUBJECT);
    const now = new Date();
    const cert = makeCert({
      serial: serialNumber(),
      issuer: subject,
      subject,
      notBefore: new Date(now.getTime() - 3600_000),
      notAfter: new Date(Date.UTC(now.getUTCFullYear() + 25, now.getUTCMonth(), now.getUTCDate())),
      publicKey,
      issuerKey: privateKey,
      ca: true,
    });
    // Écriture atomique : jamais une clé sans son certificat.
    await fsp.writeFile(`${keyFile}.tmp`, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    await fsp.writeFile(`${certFile}.tmp`, cert, { mode: 0o600 });
    await fsp.rename(`${certFile}.tmp`, certFile);
    await fsp.rename(`${keyFile}.tmp`, keyFile);
    return new Authority({ key: privateKey, cert });
  }

  /** Certificat à usage unique au nom du signataire (identité déclarée) ; clé jetable. */
  async issue({ signer, email }) {
    const { privateKey, publicKey } = await generate(2048);
    const parts = [['o', 'Convertor (convertor.jbleroy.fr)'], ['ou', 'Identite declaree par le signataire, non verifiee'], ['cn', signer]];
    if (email) parts.push(['email', email]);
    const serial = serialNumber();
    const now = Date.now();
    const cert = makeCert({
      serial,
      issuer: this.subject,
      subject: name(parts),
      notBefore: new Date(now - 10 * 60_000),
      notAfter: new Date(now + 3 * 365 * 86400_000),
      publicKey,
      issuerKeyId: this.keyId,
      issuerKey: this.key,
      ca: false,
    });
    return { key: privateKey, cert, serial };
  }
}

function generate(bits) {
  return new Promise((resolve, reject) =>
    crypto.generateKeyPair('rsa', { modulusLength: bits, publicExponent: 0x10001 }, (err, publicKey, privateKey) => (err ? reject(err) : resolve({ publicKey, privateKey })))
  );
}

const attr = (id, value) => der.seq(der.oid(id), der.set(value));

/**
 * Signature CMS détachée (CAdES, profil PAdES) de `digest` (SHA-256 des plages signées du PDF).
 * `timestamp(sigValue)` renvoie un jeton RFC 3161 (DER) ou null.
 */
async function signCms({ digest, leaf, authority, timestamp }) {
  const issuerSerial = der.seq(der.seq(der.ctx(4, authority.subject)), der.int(leaf.serial));
  const signedAttrs = der.setOf([
    attr(OID.contentType, der.oid(OID.data)),
    attr(OID.messageDigest, der.octet(digest)),
    attr(OID.signingCertV2, der.seq(der.seq(der.seq(der.octet(sha256(leaf.cert)), issuerSerial)))),
  ]);
  const signature = crypto.sign('sha256', signedAttrs, leaf.key);
  const token = timestamp ? await timestamp(signature) : null;
  const signerInfo = der.seq(
    der.int(1),
    der.seq(authority.subject, der.int(leaf.serial)),
    algSha256(),
    der.implicit(0, signedAttrs),
    algSha256Rsa(),
    der.octet(signature),
    token ? der.implicit(1, der.setOf([attr(OID.timeStampToken, token)])) : null
  );
  const signedData = der.seq(der.int(1), der.set(algSha256()), der.seq(der.oid(OID.data)), der.ctx(0, leaf.cert, authority.cert), der.set(signerInfo));
  return { cms: der.seq(der.oid(OID.signedData), der.ctx(0, signedData)), timestamped: !!token, signature };
}

// --- Horodatage RFC 3161 -------------------------------------------------------

function timestampRequest(hash, nonce) {
  return der.seq(der.int(1), der.seq(der.seq(der.oid(OID.sha256), der.nul()), der.octet(hash)), der.int(nonce), der.bool(true));
}

/** Vérifie la réponse d'une autorité d'horodatage et en extrait le jeton (DER) et l'heure. */
function parseTimestampResponse(buf, hash, nonce) {
  const top = der.read(buf);
  const [status, token] = der.children(buf, top);
  const code = der.children(buf, status)[0];
  const value = code.content.length ? code.content[code.content.length - 1] : -1;
  if (code.tag !== 0x02 || code.content.length !== 1 || value > 1) throw new Error(`horodatage refusé (statut ${value})`);
  if (!token) throw new Error('réponse sans jeton');
  // ContentInfo → [0] SignedData → encapContentInfo → [0] → OCTET STRING (TSTInfo).
  const ci = der.children(buf, token);
  if (der.decodeOid(ci[0].content) !== OID.signedData) throw new Error('jeton inattendu');
  const sd = der.children(buf, der.children(buf, ci[1])[0]);
  const encap = der.children(buf, sd[2]);
  if (der.decodeOid(encap[0].content) !== OID.tstInfo) throw new Error('jeton sans TSTInfo');
  const octets = der.children(buf, encap[1])[0];
  const tst = der.children(buf, der.read(buf, octets.start));
  const imprint = der.children(buf, tst[2]);
  if (!imprint[1].content.equals(hash)) throw new Error('empreinte horodatée différente');
  const nonceNode = tst.slice(5).find((n) => n.tag === 0x02);
  if (!nonceNode || BigInt('0x' + nonceNode.content.toString('hex')) !== nonce) throw new Error('nonce d’horodatage différent');
  const t = tst[4].content.toString('ascii');
  const m = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)/.exec(t);
  return { token: Buffer.from(token.raw), time: m ? new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6])) : null };
}

/** Demande un jeton aux autorités `urls`, dans l'ordre ; null si aucune ne répond correctement. */
async function fetchTimestamp(urls, data, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const hash = sha256(data);
  for (const url of urls) {
    const nonce = BigInt('0x' + crypto.randomBytes(8).toString('hex'));
    try {
      const res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/timestamp-query', Accept: 'application/timestamp-reply' },
        body: timestampRequest(hash, nonce),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return { ...parseTimestampResponse(Buffer.from(await res.arrayBuffer()), hash, nonce), url };
    } catch (e) {
      console.warn(`[signature] horodatage ${url} : ${e.message}`);
    }
  }
  return null;
}

module.exports = { Authority, signCms, fetchTimestamp, timestampRequest, parseTimestampResponse, parseCert, makeCert, keyId, name, OID };

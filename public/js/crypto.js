/*
 * Convertor — chiffrement de bout en bout des transferts.
 *
 * - Un secret aléatoire de 256 bits est généré dans le navigateur. Il voyage
 *   uniquement dans le fragment du lien (#…), que les navigateurs n'envoient
 *   jamais au serveur.
 * - Mot de passe optionnel : PBKDF2-SHA256 (600 000 itérations), combiné au
 *   secret. Il faut LES DEUX pour déchiffrer.
 * - HKDF-SHA256 dérive trois clés indépendantes : contenu, métadonnées, et un
 *   jeton d'accès dont le serveur ne stocke que l'empreinte SHA-256 (sans lui,
 *   impossible même de récupérer les blocs chiffrés).
 * - Contenu découpé en blocs de 8 Mio chiffrés en AES-256-GCM. Le nonce encode
 *   l'index du bloc et un drapeau « dernier bloc » (construction STREAM) :
 *   blocs réordonnés, dupliqués ou fichier tronqué => échec du déchiffrement.
 *
 * Script « classique » : utilisable dans la page, le service worker et Node (tests).
 */
(function (root) {
  'use strict';

  const subtle = root.crypto.subtle;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  const VERSION = 1;
  const CHUNK_BYTES = 8 * 1024 * 1024;
  const TAG_BYTES = 16;
  const PBKDF2_ITERATIONS = 600000;

  function randomBytes(n) {
    const b = new Uint8Array(n);
    root.crypto.getRandomValues(b);
    return b;
  }

  function b64urlEncode(bytes) {
    bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  function b64urlDecode(str) {
    if (typeof str !== 'string' || !/^[A-Za-z0-9_-]*$/.test(str)) throw new Error('Encodage invalide');
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }

  async function sha256(bytes) {
    return new Uint8Array(await subtle.digest('SHA-256', bytes));
  }

  function concat(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  /**
   * Dérive les clés d'un transfert.
   * @returns {Promise<{fileKey: CryptoKey, metaKey: CryptoKey, authToken: Uint8Array}>}
   */
  async function deriveKeys({ secret, hkdfSalt, password, pwSalt, pwIter }) {
    if (!(secret instanceof Uint8Array) || secret.length !== 32) throw new Error('Clé du lien invalide');
    let ikm = secret;
    if (password) {
      const pwKey = await subtle.importKey('raw', enc.encode(password.normalize('NFC')), 'PBKDF2', false, ['deriveBits']);
      const pwBits = await subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: pwSalt, iterations: pwIter }, pwKey, 256);
      ikm = concat(secret, new Uint8Array(pwBits));
    }
    const base = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveKey', 'deriveBits']);
    const hkdf = (info) => ({ name: 'HKDF', hash: 'SHA-256', salt: hkdfSalt, info: enc.encode('convertor/v1/' + info) });
    const aes = { name: 'AES-GCM', length: 256 };
    const [fileKey, metaKey, authBits] = await Promise.all([
      subtle.deriveKey(hkdf('content'), base, aes, false, ['encrypt', 'decrypt']),
      subtle.deriveKey(hkdf('metadata'), base, aes, false, ['encrypt', 'decrypt']),
      subtle.deriveBits(hkdf('auth'), base, 256),
    ]);
    return { fileKey, metaKey, authToken: new Uint8Array(authBits) };
  }

  /** Nonce 96 bits : 7 octets nuls | drapeau dernier bloc | index (uint32 big-endian). */
  function chunkNonce(index, last) {
    if (!Number.isInteger(index) || index < 0 || index > 0xffffffff) throw new Error('Index de bloc invalide');
    const iv = new Uint8Array(12);
    iv[7] = last ? 1 : 0;
    new DataView(iv.buffer).setUint32(8, index, false);
    return iv;
  }

  async function encryptChunk(fileKey, index, last, plaintext) {
    return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: chunkNonce(index, last) }, fileKey, plaintext));
  }

  async function decryptChunk(fileKey, index, last, ciphertext) {
    try {
      return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: chunkNonce(index, last) }, fileKey, ciphertext));
    } catch (e) {
      throw new Error('Bloc ' + index + ' corrompu ou altéré : déchiffrement refusé');
    }
  }

  // Clé de métadonnées à usage unique => nonce constant sans risque.
  const META_IV = new Uint8Array(12);

  async function encryptMeta(metaKey, meta) {
    return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: META_IV }, metaKey, enc.encode(JSON.stringify(meta))));
  }

  async function decryptMeta(metaKey, data) {
    let plain;
    try {
      plain = await subtle.decrypt({ name: 'AES-GCM', iv: META_IV }, metaKey, data);
    } catch (e) {
      throw new Error('Impossible de déchiffrer les informations du fichier');
    }
    return JSON.parse(dec.decode(plain));
  }

  // --- Demandes de fichiers -------------------------------------------------
  //
  // Le demandeur crée une paire de clés ECDH P-256 dans son navigateur.
  //  - Lien de dépôt  /d/<id>#<clé publique>        : partagé avec ceux qui envoient.
  //  - Lien de boîte  /r/<id>#<clé privée + jeton>  : gardé par le demandeur.
  // Chaque dépôt est un transfert ordinaire ; son secret (32 o) est « emballé » pour le
  // demandeur (ECDH éphémère + HKDF + AES-GCM). Le serveur ne voit ni la clé privée ni la
  // publique, et ne peut donc ni lire les dépôts ni substituer sa propre clé.

  const EC = { name: 'ECDH', namedCurve: 'P-256' };
  const PUB_BYTES = 65;
  const WRAPPED_BYTES = PUB_BYTES + 32 + TAG_BYTES;

  /** @returns {Promise<{pub: Uint8Array, inbox: Uint8Array}>} inbox = d | x | y | jeton propriétaire */
  async function generateRequestKeys(ownerToken) {
    const pair = await subtle.generateKey(EC, true, ['deriveBits']);
    const jwk = await subtle.exportKey('jwk', pair.privateKey);
    const pub = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
    const inbox = new Uint8Array(128);
    inbox.set(b64urlDecode(jwk.d), 0);
    inbox.set(pub.subarray(1, 33), 32);
    inbox.set(pub.subarray(33, 65), 64);
    inbox.set(ownerToken, 96);
    return { pub, inbox };
  }

  /** Décode le secret du lien de boîte de réception. */
  async function openInbox(inbox) {
    if (!(inbox instanceof Uint8Array) || inbox.length !== 128) throw new Error('Lien de boîte de réception invalide');
    const jwk = { kty: 'EC', crv: 'P-256', d: b64urlEncode(inbox.subarray(0, 32)), x: b64urlEncode(inbox.subarray(32, 64)), y: b64urlEncode(inbox.subarray(64, 96)), ext: true };
    const privateKey = await subtle.importKey('jwk', jwk, EC, false, ['deriveBits']);
    const pub = new Uint8Array(PUB_BYTES);
    pub[0] = 4;
    pub.set(inbox.subarray(32, 96), 1);
    return { privateKey, pub, ownerToken: inbox.slice(96) };
  }

  async function wrapKey(shared, ephPub) {
    const base = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: ephPub, info: enc.encode('convertor/v1/request-wrap') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  /** Emballe le secret d'un dépôt pour le demandeur : clé publique éphémère | secret chiffré. */
  async function wrapSecret(recipientPub, secret) {
    if (!(recipientPub instanceof Uint8Array) || recipientPub.length !== PUB_BYTES) throw new Error('Lien de dépôt invalide');
    const recipient = await subtle.importKey('raw', recipientPub, EC, false, []);
    const eph = await subtle.generateKey(EC, true, ['deriveBits']);
    const ephPub = new Uint8Array(await subtle.exportKey('raw', eph.publicKey));
    const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: recipient }, eph.privateKey, 256));
    // Clé à usage unique (clé éphémère neuve à chaque fois) => nonce constant sans risque.
    const ct = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: META_IV }, await wrapKey(shared, ephPub), secret));
    return concat(ephPub, ct);
  }

  async function unwrapSecret(privateKey, wrapped) {
    if (!(wrapped instanceof Uint8Array) || wrapped.length !== WRAPPED_BYTES) throw new Error('Clé de dépôt invalide');
    const ephPub = wrapped.subarray(0, PUB_BYTES);
    const eph = await subtle.importKey('raw', ephPub, EC, false, []);
    const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: eph }, privateKey, 256));
    try {
      return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: META_IV }, await wrapKey(shared, ephPub), wrapped.subarray(PUB_BYTES)));
    } catch (e) {
      throw new Error('Ce dépôt ne peut pas être déchiffré avec cette boîte de réception');
    }
  }

  /** Clé des informations de la demande (titre, message) : dérivée de la clé publique, absente du serveur. */
  async function requestInfoKey(pub) {
    const base = await subtle.importKey('raw', pub, 'HKDF', false, ['deriveKey']);
    return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode('convertor/v1/request-info') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  const api = {
    VERSION,
    PUB_BYTES,
    WRAPPED_BYTES,
    generateRequestKeys,
    openInbox,
    wrapSecret,
    unwrapSecret,
    requestInfoKey,
    CHUNK_BYTES,
    TAG_BYTES,
    PBKDF2_ITERATIONS,
    randomBytes,
    b64urlEncode,
    b64urlDecode,
    sha256,
    deriveKeys,
    chunkNonce,
    encryptChunk,
    decryptChunk,
    encryptMeta,
    decryptMeta,
  };
  root.ConvertorCrypto = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof self !== 'undefined' ? self : globalThis);

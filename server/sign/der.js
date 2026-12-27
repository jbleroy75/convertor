'use strict';

// Encodage / décodage DER minimal (ASN.1) : juste ce qu'il faut pour les certificats X.509,
// les signatures CMS (PAdES) et les jetons d'horodatage RFC 3161. Aucune dépendance.

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n = Math.floor(n / 256);
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

/** TLV : tag (octet) + longueur + contenu (Buffer ou liste de Buffer). */
function tlv(tag, ...content) {
  const body = Buffer.concat(content.flat().filter(Boolean));
  return Buffer.concat([Buffer.from([tag]), len(body.length), body]);
}

const seq = (...c) => tlv(0x30, ...c);
const set = (...c) => tlv(0x31, ...c);
/** SET OF trié selon l'encodage (exigé par DER, notamment pour les attributs signés CMS). */
const setOf = (items) => tlv(0x31, ...[...items].sort(Buffer.compare));
const nul = () => Buffer.from([0x05, 0x00]);
const bool = (v) => tlv(0x01, Buffer.from([v ? 0xff : 0x00]));
const octet = (b) => tlv(0x04, b);
const utf8 = (s) => tlv(0x0c, Buffer.from(String(s), 'utf8'));
const ia5 = (s) => tlv(0x16, Buffer.from(String(s), 'ascii'));
/** [n] EXPLICIT (construit). */
const ctx = (n, ...c) => tlv(0xa0 | n, ...c);
/** [n] IMPLICIT d'un type construit : on remplace le tag d'un encodage existant. */
const implicit = (n, encoded, constructed = true) => Buffer.concat([Buffer.from([(constructed ? 0xa0 : 0x80) | n]), encoded.subarray(1)]);

function bitString(bytes, unused = 0) {
  return tlv(0x03, Buffer.from([unused]), bytes);
}

function int(value) {
  let b;
  if (Buffer.isBuffer(value)) b = value;
  else {
    let n = BigInt(value);
    if (n === 0n) b = Buffer.from([0]);
    else {
      const bytes = [];
      while (n > 0n) {
        bytes.unshift(Number(n & 0xffn));
        n >>= 8n;
      }
      b = Buffer.from(bytes);
    }
  }
  let i = 0;
  while (i < b.length - 1 && b[i] === 0 && b[i + 1] < 0x80) i++;
  b = b.subarray(i);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}

function oid(dotted) {
  const parts = dotted.split('.').map(Number);
  const out = [40 * parts[0] + parts[1]];
  for (const p of parts.slice(2)) {
    const stack = [p & 0x7f];
    let v = Math.floor(p / 128);
    while (v > 0) {
      stack.unshift((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

/** Date → UTCTime (années 1950-2049) ou GeneralizedTime, comme l'exige RFC 5280. */
function time(d) {
  const y = d.getUTCFullYear();
  const rest = `${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  if (y >= 1950 && y < 2050) return tlv(0x17, Buffer.from(`${pad(y % 100)}${rest}`, 'ascii'));
  return tlv(0x18, Buffer.from(`${y}${rest}`, 'ascii'));
}

// --- Lecture -------------------------------------------------------------------

/** Lit un TLV à `offset` : { tag, start (début du contenu), end, raw (TLV complet) }. */
function read(buf, offset = 0) {
  if (offset + 2 > buf.length) throw new Error('DER tronqué');
  const tag = buf[offset];
  let p = offset + 1;
  let length = buf[p++];
  if (length & 0x80) {
    const n = length & 0x7f;
    if (n === 0 || n > 4) throw new Error('Longueur DER non prise en charge');
    length = 0;
    for (let i = 0; i < n; i++) length = length * 256 + buf[p++];
  }
  const end = p + length;
  if (end > buf.length) throw new Error('DER tronqué');
  return { tag, start: p, end, raw: buf.subarray(offset, end), content: buf.subarray(p, end) };
}

/** Éléments d'un type construit. */
function children(buf, node) {
  const out = [];
  let p = node.start;
  while (p < node.end) {
    const c = read(buf, p);
    out.push(c);
    p = c.end;
  }
  return out;
}

function decodeOid(content) {
  const parts = [Math.floor(content[0] / 40), content[0] % 40];
  let v = 0;
  for (const b of content.subarray(1)) {
    v = v * 128 + (b & 0x7f);
    if (!(b & 0x80)) {
      parts.push(v);
      v = 0;
    }
  }
  return parts.join('.');
}

module.exports = { tlv, seq, set, setOf, nul, bool, octet, utf8, ia5, ctx, implicit, bitString, int, oid, time, read, children, decodeOid };

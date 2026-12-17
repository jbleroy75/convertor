'use strict';

/*
 * Crédits « OCR IA » achetés par paquets de pages (paiement Stripe Checkout), sans compte.
 *
 * Un achat = une session Stripe payée. Le navigateur reçoit un jeton `<session>.<signature>` :
 * la signature (HMAC-SHA256 du numéro de session avec une clé propre au serveur) prouve l'achat,
 * et le même achat redonne toujours le même jeton (réclamer deux fois ne crédite pas deux fois).
 * Le serveur ne garde que : session → pages achetées, pages utilisées, date.
 */

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');

const SESSION_RE = /^cs_(?:test|live)_[A-Za-z0-9]{10,200}$/;
const TOKEN_RE = /^(cs_(?:test|live)_[A-Za-z0-9]{10,200})\.([A-Za-z0-9_-]{43})$/;

class CreditError extends Error {}

class Credits {
  constructor(dir = config.dataDir) {
    this.file = path.join(dir, 'ocr-credits.json');
    this.secretFile = path.join(dir, 'ocr-secret.key');
    this.db = {};
    this.lock = Promise.resolve();
  }

  async init() {
    await fsp.mkdir(path.dirname(this.file), { recursive: true });
    if (process.env.OCR_CREDIT_SECRET) this.secret = Buffer.from(process.env.OCR_CREDIT_SECRET, 'utf8');
    else {
      try {
        this.secret = await fsp.readFile(this.secretFile);
      } catch {
        this.secret = crypto.randomBytes(32);
        await fsp.writeFile(this.secretFile, this.secret, { mode: 0o600, flag: 'wx' }).catch(async (e) => {
          if (e.code !== 'EEXIST') throw e;
          this.secret = await fsp.readFile(this.secretFile);
        });
      }
    }
    try {
      this.db = JSON.parse(await fsp.readFile(this.file, 'utf8'));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }

  /** Une modification à la fois, écrite de façon atomique. */
  exclusive(fn) {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => {});
    return next;
  }

  async save() {
    const tmp = `${this.file}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(this.db), { mode: 0o600 });
    await fsp.rename(tmp, this.file);
  }

  sign(session) {
    return crypto.createHmac('sha256', this.secret).update(session).digest('base64url');
  }

  tokenFor(session) {
    return `${session}.${this.sign(session)}`;
  }

  /** Jeton → numéro de session, ou null si le jeton est faux ou inconnu. */
  sessionOf(token) {
    const m = TOKEN_RE.exec(String(token || ''));
    if (!m) return null;
    const a = Buffer.from(m[2]);
    const b = Buffer.from(this.sign(m[1]));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b) || !this.db[m[1]]) return null;
    return m[1];
  }

  /** Enregistre un achat payé (idempotent) et rend son jeton. */
  grant(session, pages) {
    if (!SESSION_RE.test(session) || !Number.isInteger(pages) || pages < 1) throw new CreditError('Achat invalide');
    return this.exclusive(async () => {
      if (!this.db[session]) {
        this.db[session] = { pages, used: 0, at: new Date().toISOString() };
        await this.save();
      }
      return this.tokenFor(session);
    });
  }

  /** Détail par jeton valide (les jetons faux ou inconnus sont ignorés). */
  balance(tokens) {
    const seen = new Set();
    const list = [];
    for (const token of (Array.isArray(tokens) ? tokens : []).slice(0, 50)) {
      const s = this.sessionOf(token);
      if (!s || seen.has(s)) continue;
      seen.add(s);
      list.push({ token, session: s, remaining: Math.max(0, this.db[s].pages - this.db[s].used) });
    }
    return { remaining: list.reduce((n, t) => n + t.remaining, 0), tokens: list };
  }

  /** Retire `n` pages (sur un ou plusieurs achats). Rend de quoi les recréditer en cas d'échec. */
  reserve(tokens, n) {
    return this.exclusive(async () => {
      const { remaining, tokens: list } = this.balance(tokens);
      if (remaining < n) throw new CreditError(remaining ? `crédit insuffisant : il reste ${remaining} page(s), il en faut ${n}` : 'aucun crédit OCR IA : achetez un paquet de pages');
      const taken = [];
      let left = n;
      for (const t of list) {
        if (!left) break;
        const k = Math.min(left, t.remaining);
        if (!k) continue;
        this.db[t.session].used += k;
        taken.push({ session: t.session, pages: k });
        left -= k;
      }
      await this.save();
      return taken;
    });
  }

  refund(taken, pages = Infinity) {
    return this.exclusive(async () => {
      let left = pages;
      for (const t of [...taken].reverse()) {
        if (left <= 0) break;
        const k = Math.min(left, t.pages);
        if (this.db[t.session]) this.db[t.session].used = Math.max(0, this.db[t.session].used - k);
        left -= k;
      }
      await this.save();
    });
  }
}

const credits = new Credits();

module.exports = { credits, Credits, CreditError, SESSION_RE };

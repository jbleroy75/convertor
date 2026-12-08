'use strict';

const crypto = require('crypto');
const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');

const ID_RE = /^[A-Za-z0-9_-]{22}$/;

/**
 * Demandes de fichiers : <dataDir>/requests/<id>.json
 * Une demande ne contient que des données chiffrées (titre, message) et l'empreinte du jeton
 * de son propriétaire. Les fichiers déposés sont des transferts ordinaires (requestId = id).
 */
class RequestStore {
  constructor(root = path.join(config.dataDir, 'requests')) {
    this.root = root;
    this.items = new Map();
    this.saving = new Map();
  }

  async init(transfers) {
    this.transfers = transfers;
    await fsp.mkdir(this.root, { recursive: true, mode: 0o700 });
    for (const file of await fsp.readdir(this.root)) {
      const id = file.replace(/\.json$/, '');
      if (!ID_RE.test(id) || !file.endsWith('.json')) continue;
      try {
        this.items.set(id, JSON.parse(await fsp.readFile(this.file(id), 'utf8')));
      } catch {
        await fsp.rm(this.file(id), { force: true });
      }
    }
    await this.sweep();
    this.timer = setInterval(() => this.sweep().catch((e) => console.error('[requests]', e)), 60_000);
    this.timer.unref();
  }

  file(id) {
    return path.join(this.root, `${id}.json`);
  }

  get(id) {
    return ID_RE.test(id) ? this.items.get(id) || null : null;
  }

  /** Accepte encore des dépôts ? */
  isOpen(r) {
    return !r.closed && r.expiresAt > Date.now() && r.deposits < config.request.maxDeposits;
  }

  async create(r) {
    this.items.set(r.id, r);
    await this.save(r);
  }

  save(r) {
    const previous = this.saving.get(r.id) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      if (!this.items.has(r.id)) return;
      const tmp = `${this.file(r.id)}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(r), { mode: 0o600 });
      await fsp.rename(tmp, this.file(r.id));
    });
    this.saving.set(r.id, next);
    next.finally(() => this.saving.get(r.id) === next && this.saving.delete(r.id)).catch(() => {});
    return next;
  }

  /** Dépôts finalisés et encore disponibles. */
  deposits(id) {
    const now = Date.now();
    return [...this.transfers.items.values()].filter((t) => t.requestId === id && t.complete && !t.deleted && t.expiresAt > now);
  }

  /** Supprime la demande et tous ses dépôts (y compris ceux en cours d'envoi). */
  async destroy(id) {
    this.items.delete(id);
    await fsp.rm(this.file(id), { force: true });
    for (const t of [...this.transfers.items.values()]) if (t.requestId === id) await this.transfers.destroy(t.id);
  }

  async sweep() {
    const now = Date.now();
    for (const r of [...this.items.values()]) {
      // Fermée depuis longtemps et plus aucun dépôt disponible : on oublie la demande.
      const end = r.closed ? Math.min(r.closedAt || r.expiresAt, r.expiresAt) : r.expiresAt;
      if (now - end > config.request.keepAfterCloseMs && !this.deposits(r.id).length) await this.destroy(r.id);
    }
  }
}

module.exports = { RequestStore };

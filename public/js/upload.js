/*
 * Envoi chiffré par blocs, partagé par la page d'accueil (transfert) et la page de dépôt
 * (demande de fichiers). Tout est chiffré dans le navigateur avant de partir.
 */
(function () {
  'use strict';
  const C = window.ConvertorCrypto;
  const { apiJson } = window.UI;

  const PARALLEL_UPLOADS = 3;
  const ZIP_LIMIT = 4 * 1024 ** 3 - 64 * 1024 ** 2; // pas de ZIP64 côté navigateur
  const STORED_EXT = /\.(jpe?g|png|gif|webp|avif|heic|mp[34]|m4[av]|aac|ogg|opus|flac|webm|mkv|mov|avi|zip|7z|rar|gz|bz2|xz|zst|docx|xlsx|pptx|od[tsp]|epub|pdf|iso|dmg)$/i;
  const pathOf = (f) => f.webkitRelativePath || f.name;

  async function* fileSource(file) {
    const reader = file.stream().getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      yield value;
    }
  }

  /** ZIP en flux (fflate) : les fichiers ne sont jamais chargés entièrement en mémoire. */
  async function* zipSource(list) {
    const out = [];
    let zipError = null;
    const zip = new window.fflate.Zip((err, data) => {
      if (err) zipError = err;
      else out.push(data);
    });
    const used = new Set();
    for (const file of list) {
      let name = pathOf(file);
      for (let i = 2; used.has(name); i++) name = pathOf(file).replace(/(\.[^./]*)?$/, ` (${i})$1`);
      used.add(name);
      const entry = STORED_EXT.test(name) ? new window.fflate.ZipPassThrough(name) : new window.fflate.ZipDeflate(name, { level: 6 });
      entry.mtime = file.lastModified || Date.now();
      zip.add(entry);
      const reader = file.stream().getReader();
      for (;;) {
        const { value, done } = await reader.read();
        entry.push(done ? new Uint8Array(0) : value, done);
        if (zipError) throw zipError;
        while (out.length) yield out.shift();
        if (done) break;
      }
    }
    zip.end();
    if (zipError) throw zipError;
    while (out.length) yield out.shift();
  }

  // --- Envoi des blocs ------------------------------------------------------

  class Uploader {
    constructor({ id, ownerToken, fileKey, signal, onChunkDone }) {
      Object.assign(this, { id, ownerToken, fileKey, signal, onChunkDone });
      this.inflight = new Set();
      this.error = null;
    }

    async submit(index, plaintext, last) {
      while (this.inflight.size >= PARALLEL_UPLOADS) await Promise.race(this.inflight);
      if (this.error) throw this.error;
      const task = this.upload(index, plaintext, last)
        .catch((e) => (this.error ??= e))
        .finally(() => this.inflight.delete(task));
      this.inflight.add(task);
    }

    async drain() {
      await Promise.all(this.inflight);
      if (this.error) throw this.error;
    }

    async upload(index, plaintext, last) {
      const body = await C.encryptChunk(this.fileKey, index, last, plaintext);
      for (let attempt = 0; ; attempt++) {
        if (this.signal.aborted) throw new DOMException('Envoi annulé', 'AbortError');
        try {
          const res = await fetch(`/api/transfers/${this.id}/chunks/${index}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${this.ownerToken}`, 'Content-Type': 'application/octet-stream' },
            body,
            signal: this.signal,
            credentials: 'omit',
          });
          if (res.ok) break;
          const msg = (await res.json().catch(() => null))?.error || `HTTP ${res.status}`;
          // Erreurs définitives : inutile de réessayer.
          if ([400, 404, 409, 413, 507].includes(res.status)) throw Object.assign(new Error(msg), { fatal: true });
          throw new Error(msg);
        } catch (e) {
          if (e.fatal || e.name === 'AbortError' || attempt >= 6) throw e;
          await new Promise((r) => setTimeout(r, Math.min(30000, 1000 * 2 ** attempt)));
        }
      }
      this.onChunkDone(plaintext.length);
    }
  }

  /**
   * Chiffre et envoie des fichiers (un seul, ou plusieurs regroupés dans un ZIP).
   * @param {object} o
   * @param {File[]} o.files
   * @param {boolean} o.zipped
   * @param {object} o.create     paramètres de création du transfert (expiresIn, maxDownloads, aiAccess, requestId…)
   * @param {string} [o.password]
   * @param {object} [o.extraMeta] ajouté aux métadonnées chiffrées (consigne IA, expéditeur, message…)
   * @param {(secret: Uint8Array) => Promise<object>} [o.completeExtra] champs ajoutés à la finalisation
   * @param {AbortSignal} o.signal
   * @param {(created: {id: string, ownerToken: string}) => void} [o.onCreated]
   * @param {(uploaded: number, total: number) => void} [o.onProgress]
   */
  async function encryptAndUpload({ files, zipped, create, password = '', extraMeta = {}, completeExtra, signal, onCreated, onProgress = () => {} }) {
    const total = files.reduce((s, f) => s + f.size, 0);
    if (zipped && total > ZIP_LIMIT)
      throw new Error('Un ZIP est limité à 4 Go. Pour de plus gros volumes, envoyez les fichiers un par un, sans les zipper (jusqu’à 50 Go chacun).');
    const secret = C.randomBytes(32);
    const hkdfSalt = C.randomBytes(16);
    const pwSalt = password ? C.randomBytes(16) : null;
    const pwIter = password ? C.PBKDF2_ITERATIONS : 0;
    const keys = await C.deriveKeys({ secret, hkdfSalt, password, pwSalt, pwIter });

    const created = await apiJson('/api/transfers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        v: 1,
        ...create,
        hkdfSalt: C.b64urlEncode(hkdfSalt),
        hasPassword: !!password,
        pwSalt: pwSalt && C.b64urlEncode(pwSalt),
        pwIter,
        authHash: C.b64urlEncode(await C.sha256(keys.authToken)),
      }),
      signal,
    });
    onCreated?.(created);
    if (total > created.maxBytes) throw new Error(`Trop volumineux : maximum ${window.UI.formatBytes(created.maxBytes)}.`);

    let uploaded = 0;
    const uploader = new Uploader({
      id: created.id,
      ownerToken: created.ownerToken,
      fileKey: keys.fileKey,
      signal,
      onChunkDone: (n) => {
        uploaded += n;
        // En mode ZIP la taille finale est inconnue : on se base sur la taille des fichiers.
        onProgress(Math.min(uploaded, total), total);
      },
    });
    onProgress(0, total);

    // Découpage en blocs de CHUNK_BYTES ; on garde toujours un bloc plein en réserve
    // pour pouvoir marquer correctement le DERNIER bloc.
    const CHUNK = C.CHUNK_BYTES;
    let buf = new Uint8Array(CHUNK);
    let fill = 0;
    let held = null;
    let index = 0;
    let plainBytes = 0;
    const source = zipped ? zipSource(files) : fileSource(files[0]);
    for await (let piece of source) {
      plainBytes += piece.length;
      while (piece.length) {
        const n = Math.min(piece.length, CHUNK - fill);
        buf.set(piece.subarray(0, n), fill);
        fill += n;
        piece = piece.subarray(n);
        if (fill === CHUNK) {
          if (held) await uploader.submit(index++, held, false);
          held = buf;
          buf = new Uint8Array(CHUNK);
          fill = 0;
        }
      }
    }
    if (fill > 0) {
      if (held) await uploader.submit(index++, held, false);
      await uploader.submit(index++, buf.subarray(0, fill), true);
    } else {
      await uploader.submit(index++, held || new Uint8Array(0), true);
    }
    await uploader.drain();

    const name = zipped
      ? `${files.length === 1 ? files[0].name.replace(/\.[^.]*$/, '') : (files[0].webkitRelativePath.split('/')[0] || 'fichiers')}.zip`
      : files[0].name;
    const meta = {
      v: 1,
      name,
      size: plainBytes,
      type: zipped ? 'application/zip' : files[0].type || 'application/octet-stream',
      zipped,
      files: files.slice(0, 1000).map((f) => ({ name: pathOf(f), size: f.size })),
      fileCount: files.length,
      ...extraMeta,
    };
    const done = await apiJson(`/api/transfers/${created.id}/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${created.ownerToken}` },
      body: JSON.stringify({ chunkCount: index, encMeta: C.b64urlEncode(await C.encryptMeta(keys.metaKey, meta)), ...(completeExtra ? await completeExtra(secret) : {}) }),
    });
    return { id: created.id, ownerToken: created.ownerToken, secret, name, size: plainBytes, expiresAt: done.expiresAt, maxDownloads: done.maxDownloads };
  }

  function deleteTransfer(id, ownerToken) {
    return fetch(`/api/transfers/${id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${ownerToken}` }, credentials: 'omit' }).catch(() => {});
  }

  window.TransferUpload = { encryptAndUpload, deleteTransfer, pathOf, ZIP_LIMIT };
})();

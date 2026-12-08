'use strict';

/*
 * Demandes de fichiers : « envoyez-moi vos fichiers » sur un lien.
 *   POST   /api/requests                 créer (renvoie le jeton propriétaire)
 *   GET    /api/requests/:id             infos publiques (chiffrées) pour la page de dépôt
 *   GET    /api/requests/:id/deposits    liste des dépôts (propriétaire)
 *   POST   /api/requests/:id/close       ne plus accepter de dépôts (propriétaire)
 *   DELETE /api/requests/:id             supprimer la demande et ses dépôts (propriétaire)
 *   POST   /api/requests/:id/push        recevoir une notification à chaque dépôt (propriétaire)
 * Le dépôt lui-même passe par /api/transfers avec { requestId } (voir routes/transfers.js).
 */

const express = require('express');
const config = require('../config');
const { rateLimit, sha256, safeEqual, randomId, b64 } = require('../security');
const { plaintextBytes } = require('./transfers');

const R = config.request;
const MAX_INFO = 16 * 1024;

function requestsRouter(requests, push) {
  const router = express.Router();
  const json = express.json({ limit: '32kb' });
  const notFound = (res) => res.status(404).json({ error: 'Demande introuvable ou expirée' });

  function requireOwner(req, res, next) {
    const r = requests.get(req.params.id);
    const m = /^Bearer ([A-Za-z0-9_-]{1,100})$/.exec(req.get('authorization') || '');
    const token = m && b64(m[1], 32);
    if (!r || !token || !safeEqual(sha256(token), Buffer.from(r.ownerHash, 'base64url'))) return notFound(res);
    req.request = r;
    next();
  }

  const view = (r) => ({
    encInfo: r.encInfo,
    expiresAt: r.expiresAt,
    open: requests.isOpen(r),
    maxBytes: config.transfer.maxTransferBytes,
    depositExpiry: R.depositExpiry,
  });

  router.post('/', rateLimit({ windowMs: 3600_000, max: 20, name: 'création de demande' }), json, async (req, res, next) => {
    try {
      const b = req.body || {};
      const openFor = Number(b.openFor);
      const encInfo = b64(b.encInfo);
      const ownerHash = b64(b.ownerHash, 32);
      if (b.v !== 1 || !R.openChoices.includes(openFor) || !encInfo || encInfo.length < 17 || encInfo.length > MAX_INFO || !ownerHash)
        return res.status(400).json({ error: 'Paramètres invalides' });
      const r = {
        v: 1,
        id: randomId(16),
        createdAt: Date.now(),
        expiresAt: Date.now() + openFor * 1000,
        encInfo: encInfo.toString('base64url'),
        ownerHash: ownerHash.toString('base64url'),
        deposits: 0,
        closed: false,
      };
      await requests.create(r);
      res.status(201).json({ id: r.id, expiresAt: r.expiresAt });
    } catch (e) {
      next(e);
    }
  });

  const readLimit = rateLimit({ windowMs: 15 * 60_000, max: 120, name: 'accès demande' });

  router.get('/:id', readLimit, (req, res) => {
    const r = requests.get(req.params.id);
    if (!r) return notFound(res);
    res.set('Cache-Control', 'no-store');
    res.json(view(r));
  });

  router.get('/:id/deposits', readLimit, requireOwner, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      ...view(req.request),
      closed: !!req.request.closed,
      deposits: requests
        .deposits(req.request.id)
        .sort((a, b) => b.completedAt - a.completedAt)
        .map((t) => ({
          id: t.id,
          wrappedKey: t.wrappedKey,
          hkdfSalt: t.hkdfSalt,
          encMeta: t.encMeta,
          size: plaintextBytes(t),
          completedAt: t.completedAt,
          expiresAt: t.expiresAt,
          downloads: t.downloads,
        })),
    });
  });

  router.post('/:id/close', requireOwner, async (req, res, next) => {
    try {
      req.request.closed = true;
      req.request.closedAt = Date.now();
      await requests.save(req.request);
      res.status(204).end();
    } catch (e) {
      next(e);
    }
  });

  router.delete('/:id', requireOwner, async (req, res, next) => {
    try {
      await requests.destroy(req.request.id);
      res.status(204).end();
    } catch (e) {
      next(e);
    }
  });

  router.post('/:id/push', requireOwner, json, async (req, res, next) => {
    try {
      if (!push.publicKey) return res.status(503).json({ error: 'Notifications désactivées sur ce serveur' });
      if (!push.subscribe(req.request, req.body?.subscription)) return res.status(400).json({ error: 'Abonnement invalide' });
      await requests.save(req.request);
      res.status(204).end();
    } catch (e) {
      next(e);
    }
  });

  router.delete('/:id/push', requireOwner, json, async (req, res, next) => {
    try {
      push.unsubscribe(req.request, String(req.body?.endpoint || ''));
      await requests.save(req.request);
      res.status(204).end();
    } catch (e) {
      next(e);
    }
  });

  return router;
}

module.exports = requestsRouter;

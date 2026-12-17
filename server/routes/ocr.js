'use strict';

// Offre « OCR IA » : paquets de pages payés par Stripe Checkout (Apple Pay, Google Pay, carte).

const express = require('express');
const { rateLimit } = require('../security');
const { credits, CreditError, SESSION_RE } = require('../ocr/credits');
const payments = require('../ocr/payments');

const router = express.Router();
const json = express.json({ limit: '16kb' });

router.get('/offer', (req, res) => {
  res.set('Cache-Control', 'no-cache');
  res.json({ enabled: payments.enabled(), packs: payments.enabled() ? payments.packs().map((p) => ({ ...p, price: payments.euros(p.cents) })) : [] });
});

router.post('/checkout', rateLimit({ windowMs: 10 * 60_000, max: 20, name: 'ocr-paiement' }), json, async (req, res) => {
  if (!payments.enabled()) return res.status(503).json({ error: 'Paiement indisponible pour le moment' });
  try {
    const r = await payments.createCheckout(String(req.body?.pack || ''));
    if (!r) return res.status(400).json({ error: 'Offre inconnue' });
    res.json({ url: r.url });
  } catch (e) {
    console.warn(`[ocr] création du paiement : ${e.message}`);
    res.status(502).json({ error: 'Le service de paiement ne répond pas, réessayez dans un instant' });
  }
});

/** Retour de Stripe : la session payée devient un jeton de crédit (même jeton à chaque appel). */
router.post('/claim', rateLimit({ windowMs: 10 * 60_000, max: 30, name: 'ocr-credit' }), json, async (req, res) => {
  const session = String(req.body?.session || '');
  if (!SESSION_RE.test(session)) return res.status(400).json({ error: 'Paiement introuvable' });
  if (!payments.enabled()) return res.status(503).json({ error: 'Paiement indisponible pour le moment' });
  try {
    const pages = await payments.paidPages(session);
    if (!pages) return res.status(402).json({ error: 'Ce paiement n’est pas (encore) confirmé' });
    const token = await credits.grant(session, pages);
    res.json({ token, pages, ...credits.balance([token]) });
  } catch (e) {
    if (e instanceof CreditError) return res.status(400).json({ error: e.message });
    if (e.status === 404) return res.status(400).json({ error: 'Paiement introuvable' });
    console.warn(`[ocr] vérification du paiement : ${e.message}`);
    res.status(502).json({ error: 'Le service de paiement ne répond pas, réessayez dans un instant' });
  }
});

router.post('/balance', json, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { remaining, tokens } = credits.balance(req.body?.tokens);
  res.json({ remaining, tokens: tokens.map((t) => ({ token: t.token, remaining: t.remaining })) });
});

module.exports = router;

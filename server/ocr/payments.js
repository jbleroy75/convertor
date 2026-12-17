'use strict';

/*
 * Paiement des paquets « OCR IA » par Stripe Checkout (page de paiement hébergée par Stripe :
 * Apple Pay, Google Pay et carte, sans compte ni donnée bancaire sur ce serveur).
 * Apple Pay s'affiche tout seul sur Safari / iPhone / Mac dès que le moyen de paiement est actif
 * dans le tableau de bord Stripe (Paramètres → Moyens de paiement) : rien à héberger ici.
 */

const config = require('../config');

const O = () => config.ocr;

/** « 100:199,500:599 » → [{ id: 'p100', pages: 100, cents: 199 }, …] */
function packs() {
  return String(O().packs)
    .split(',')
    .map((p) => p.trim().split(':').map(Number))
    .filter(([pages, cents]) => Number.isInteger(pages) && pages > 0 && Number.isInteger(cents) && cents >= 50)
    .map(([pages, cents]) => ({ id: `p${pages}`, pages, cents }));
}

const enabled = () => !!(O().stripeKey && O().qwenKey);

async function stripe(method, pathname, params) {
  const res = await fetch(`${O().stripeApi}${pathname}`, {
    method,
    headers: { Authorization: `Bearer ${O().stripeKey}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': '2024-06-20' },
    body: params ? new URLSearchParams(params) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Stripe ${res.status} : ${body?.error?.message || 'réponse invalide'}`);
    err.status = res.status;
    throw err;
  }
  return body;
}

const euros = (cents) => (cents / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });

async function createCheckout(packId) {
  const pack = packs().find((p) => p.id === packId);
  if (!pack) return null;
  const site = config.publicUrl;
  const session = await stripe('POST', '/v1/checkout/sessions', {
    mode: 'payment',
    locale: 'fr',
    submit_type: 'pay',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'eur',
    'line_items[0][price_data][unit_amount]': String(pack.cents),
    'line_items[0][price_data][product_data][name]': `OCR IA — ${pack.pages} pages`,
    'line_items[0][price_data][product_data][description]': 'Lecture de documents et d’images par IA sur convertor.jbleroy.fr (crédit sans date limite).',
    'metadata[app]': 'convertor-ocr',
    'metadata[pages]': String(pack.pages),
    'payment_intent_data[description]': `Convertor — OCR IA ${pack.pages} pages`,
    success_url: `${site}/?ocr_session={CHECKOUT_SESSION_ID}#outils`,
    cancel_url: `${site}/?ocr_annule=1#outils`,
  });
  return { url: session.url, pack };
}

/** Session Stripe → nombre de pages achetées si elle est payée et vient bien d'ici, sinon null. */
async function paidPages(sessionId) {
  const s = await stripe('GET', `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`);
  if (s.payment_status !== 'paid' || s.metadata?.app !== 'convertor-ocr') return null;
  const pages = Number(s.metadata.pages);
  return Number.isInteger(pages) && pages > 0 ? pages : null;
}

module.exports = { packs, enabled, createCheckout, paidPages, euros };

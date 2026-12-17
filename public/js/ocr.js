/* Crédits « OCR IA » : offre, achat (Stripe Checkout : Apple Pay, Google Pay, carte) et solde.
 * Les jetons d'achat sont gardés dans ce navigateur uniquement (pas de compte). */
(function () {
  'use strict';
  const KEY = 'convertor.ocr.credits';
  const PENDING = 'convertor.ocr.pending';

  const state = { offer: { enabled: false, packs: [] }, remaining: 0, message: '', error: '' };
  const listeners = [];
  const changed = () => listeners.forEach((f) => f());

  const read = (k) => {
    try {
      const v = JSON.parse(localStorage.getItem(k) || '[]');
      return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
    } catch {
      return [];
    }
  };
  const write = (k, list) => localStorage.setItem(k, JSON.stringify([...new Set(list)].slice(-50)));
  const tokens = () => read(KEY);

  async function post(url, body) {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const e = new Error(j.error || `Erreur ${r.status}`);
      e.status = r.status;
      throw e;
    }
    return j;
  }

  async function refresh() {
    const t = tokens();
    if (!t.length) {
      state.remaining = 0;
      return changed();
    }
    const b = await post('/api/ocr/balance', { tokens: t });
    // Les achats épuisés sont oubliés ; les autres restent dans ce navigateur.
    write(KEY, b.tokens.filter((x) => x.remaining > 0).map((x) => x.token));
    state.remaining = b.remaining;
    changed();
  }

  async function claimPending() {
    for (const session of read(PENDING)) {
      try {
        const r = await post('/api/ocr/claim', { session });
        write(KEY, [...tokens(), r.token]);
        state.message = `✅ Paiement reçu : ${r.pages} pages d’OCR IA ajoutées à ce navigateur.`;
        write(PENDING, read(PENDING).filter((s) => s !== session));
      } catch (e) {
        // 402 : paiement pas encore confirmé, on réessaiera à la prochaine visite. Autres refus : on oublie.
        if (e.status === 400) write(PENDING, read(PENDING).filter((s) => s !== session));
        state.error = e.message;
      }
    }
  }

  // Retour de la page de paiement : on note la session puis on nettoie l'adresse.
  const params = new URLSearchParams(location.search);
  const fromPayment = params.has('ocr_session') || params.has('ocr_annule');
  if (params.get('ocr_session')) write(PENDING, [...read(PENDING), params.get('ocr_session')]);
  if (params.has('ocr_annule')) state.message = 'Paiement annulé : rien n’a été débité.';
  if (fromPayment) history.replaceState(null, '', location.pathname + location.hash);

  fetch('/api/ocr/offer')
    .then((r) => r.json())
    .then(async (offer) => {
      state.offer = offer;
      changed();
      if (!offer.enabled) return;
      await claimPending();
      await refresh();
    })
    .catch(() => {});

  async function buy(pack) {
    const { url } = await post('/api/ocr/checkout', { pack });
    location.href = url;
  }

  function setRemaining(n) {
    if (!Number.isFinite(n)) return;
    state.remaining = n;
    state.message = '';
    changed();
    if (n === 0) refresh().catch(() => {});
  }

  window.OCR = { state, tokens, buy, refresh, setRemaining, fromPayment, onChange: (f) => listeners.push(f) };
})();

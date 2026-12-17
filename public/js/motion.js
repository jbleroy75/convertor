/* Animations discrètes : apparition au défilement, en-tête qui se détache, halo qui suit la souris
 * sur les cartes. Rien ne dépend de ce fichier : sans lui (ou avec « réduire les animations »),
 * la page s'affiche telle quelle. */
(function () {
  'use strict';
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)');

  // En-tête : ombre légère dès qu'on a défilé.
  const header = document.querySelector('header.site');
  if (header) {
    const onScroll = () => header.classList.toggle('scrolled', window.scrollY > 8);
    window.addEventListener('scroll', onScroll, { passive: true });
    onScroll();
  }

  // Halo qui suit le pointeur (cartes, outils, blocs sécurité) : position passée en variables CSS.
  document.addEventListener(
    'pointermove',
    (e) => {
      if (e.pointerType !== 'mouse') return;
      const card = e.target.closest?.('.spot, .tool-card, .feature, .sec-grid > div, .levels button');
      if (!card) return;
      const r = card.getBoundingClientRect();
      card.style.setProperty('--mx', `${e.clientX - r.left}px`);
      card.style.setProperty('--my', `${e.clientY - r.top}px`);
    },
    { passive: true }
  );

  // Apparition au défilement, en cascade dans chaque groupe.
  if (reduce.matches || !('IntersectionObserver' in window)) return;
  const groups = [
    ['.features', '.feature'],
    ['.security', 'h2, .sec-grid > div'],
    ['main', '.formats'],
  ];
  const targets = [];
  for (const [scope, sel] of groups) {
    document.querySelectorAll(scope).forEach((root) =>
      root.querySelectorAll(sel).forEach((node, i) => {
        node.classList.add('reveal');
        node.style.setProperty('--delay', `${Math.min(i, 6) * 70}ms`);
        targets.push(node);
      })
    );
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.add('in');
        io.unobserve(entry.target);
      }
    },
    { rootMargin: '0px 0px -8% 0px', threshold: 0.12 }
  );
  targets.forEach((t) => io.observe(t));
})();

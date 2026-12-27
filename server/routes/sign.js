'use strict';

// « Remplir et signer » : aperçu d'un PDF pour l'éditeur, puis application (remplissage,
// signatures manuscrites, signature électronique PAdES). Rien n'est conservé : le dossier de la
// requête est effacé dès la réponse envoyée.

const express = require('express');
const multer = require('multer');
const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');
const { rateLimit, randomId } = require('../security');
const { run, slots } = require('../convert/run');
const { Authority, fetchTimestamp } = require('../sign/pki');
const { inspect, fillAndSign, SignError } = require('../sign/pdf');
const { displayBase, makeJobDir } = require('./jobs');

const router = express.Router();

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, req.jobDir),
    filename: (req, file, cb) => cb(null, `in-${randomId(8)}.pdf`),
  }),
  // Le champ « request » porte les images des signatures (PNG en base64).
  limits: { fileSize: config.sign.maxFileBytes, files: 1, fields: 4, fieldSize: 16 * 1024 * 1024 },
});

function receivePdf(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (err) {
      const msg = err.code === 'LIMIT_FILE_SIZE' ? `PDF trop volumineux (max ${Math.round(config.sign.maxFileBytes / 1024 ** 2)} Mo)` : 'Envoi invalide';
      return res.status(413).json({ error: msg });
    }
    if (!req.file) return res.status(400).json({ error: 'Aucun PDF reçu' });
    next();
  });
}

let authorityPromise = null;
function authority() {
  authorityPromise ??= Authority.load(path.join(config.dataDir, 'sign')).catch((e) => {
    authorityPromise = null;
    throw e;
  });
  return authorityPromise;
}

const timestamp = config.sign.tsaUrls.length ? async (sig) => (await fetchTimestamp(config.sign.tsaUrls, sig, { timeoutMs: config.sign.tsaTimeoutMs }))?.token ?? null : null;

/** Aperçu : description du document + une image JPEG par page (data: URL). */
router.post('/preview', rateLimit({ windowMs: 10 * 60_000, max: 60, name: 'signature' }), makeJobDir, receivePdf, async (req, res, next) => {
  try {
    const bytes = await fsp.readFile(req.file.path);
    let doc;
    try {
      doc = await inspect(bytes);
    } catch (e) {
      if (e instanceof SignError) return res.status(422).json({ error: e.message });
      throw e;
    }
    if (doc.pages.length > config.sign.maxPages) return res.status(422).json({ error: `Document trop long (${doc.pages.length} pages, ${config.sign.maxPages} au plus)` });
    const prefix = path.join(req.jobDir, 'p');
    try {
      await slots.use(() =>
        run('pdftoppm', ['-cropbox', '-scale-to', String(config.sign.previewPx), '-jpeg', '-jpegopt', 'quality=72', req.file.path, prefix], { cwd: req.jobDir, timeoutMs: 180_000 })
      );
    } catch (e) {
      console.warn(`[signature] aperçu : ${e.message}${e.details ? '\n' + e.details : ''}`);
      return res.status(422).json({ error: 'Impossible d’afficher ce PDF : il est peut-être abîmé.' });
    }
    const names = (await fsp.readdir(req.jobDir)).filter((n) => /^p-\d+\.jpg$/.test(n)).sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
    const images = await Promise.all(names.map(async (n) => `data:image/jpeg;base64,${(await fsp.readFile(path.join(req.jobDir, n))).toString('base64')}`));
    res.set('Cache-Control', 'no-store');
    res.json({ ...doc, images, esign: true, timestamp: !!timestamp });
  } catch (e) {
    next(e);
  }
});

router.post('/apply', rateLimit({ windowMs: 10 * 60_000, max: 40, name: 'signature' }), makeJobDir, receivePdf, async (req, res, next) => {
  try {
    let request;
    try {
      request = JSON.parse(req.body.request || '{}');
    } catch {
      return res.status(400).json({ error: 'Demande invalide' });
    }
    const bytes = await fsp.readFile(req.file.path);
    const base = displayBase(req.file.originalname);
    let out;
    try {
      const signing = !!request?.esign?.enabled;
      out = await fillAndSign(bytes, request, { authority: signing ? await authority() : null, timestamp, fileName: `${base}.pdf` });
    } catch (e) {
      if (e instanceof SignError) return res.status(422).json({ error: e.message });
      throw e;
    }
    res.attachment(`${base}-${out.info.esign ? 'signe' : 'rempli'}.pdf`);
    res.set('Content-Type', 'application/pdf');
    res.set('Cache-Control', 'no-store');
    res.set('X-Convertor-Info', encodeURIComponent(JSON.stringify({ sign: out.info })));
    res.send(out.pdf);
  } catch (e) {
    next(e);
  }
});

module.exports = router;

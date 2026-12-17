'use strict';

/*
 * Amélioration d'image par IA : Real-ESRGAN « general x4v3 » (réseau compact, licence BSD-3,
 * voir models/LICENSE-Real-ESRGAN.txt), exécuté sur le serveur par ONNX Runtime (aucun service
 * externe). Le réseau agrandit ×4 en reconstituant les détails et en retirant bruit et artefacts
 * JPEG ; on redescend ensuite à l'échelle demandée (×1 à ×4) avec un filtre Lanczos.
 *
 * Deux jeux de poids, mélangés à l'export comme le fait Real-ESRGAN (« denoise strength ») :
 *   leger : 0,3 → garde le grain et les fins détails (photos correctes)
 *   fort  : 1,0 → lisse franchement (images très compressées, captures, scans)
 *
 * L'image est traitée par tuiles : la mémoire reste bornée quelle que soit sa taille.
 */

const fsp = require('fs/promises');
const path = require('path');
const config = require('../config');
const { run } = require('../convert/run');

const MODELS_DIR = path.join(__dirname, '..', '..', 'models');
const STRENGTHS = ['leger', 'fort'];
const MODEL_SCALE = 4;
const TILE = 128; // côté d'une tuile en entrée (pixels)
const PAD = 10; // recouvrement autour de chaque tuile, pour éviter les coutures

let ort = null;
const sessions = new Map();

function runtime() {
  if (!ort) ort = require('onnxruntime-node');
  return ort;
}

function session(strength) {
  if (!sessions.has(strength)) {
    const file = path.join(MODELS_DIR, `realesr-general-x4v3-${strength}.onnx`);
    const p = runtime()
      .InferenceSession.create(file, {
        intraOpNumThreads: config.upscale.threads,
        interOpNumThreads: 1,
        graphOptimizationLevel: 'all',
        executionMode: 'sequential',
      })
      .catch((e) => {
        sessions.delete(strength);
        throw e;
      });
    sessions.set(strength, p);
  }
  return sessions.get(strength);
}

/** Le moteur est-il utilisable sur ce serveur ? (modèles présents, ONNX Runtime chargeable) */
async function available() {
  try {
    runtime();
    await Promise.all(STRENGTHS.map((s) => fsp.access(path.join(MODELS_DIR, `realesr-general-x4v3-${s}.onnx`))));
    return true;
  } catch {
    return false;
  }
}

/** Une seule amélioration à la fois : le réseau occupe déjà tous les fils de calcul alloués. */
let queue = Promise.resolve();
function exclusive(fn) {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}

/**
 * Agrandit ×4 une image RGB 8 bits brute (HWC). Retourne un Buffer RGB (4W × 4H).
 * `deadline` : horodatage au-delà duquel on abandonne (le délai global des outils).
 */
async function upscaleRgb(rgb, width, height, strength, deadline = Infinity) {
  const { Tensor } = runtime();
  const sess = await session(strength);
  const S = MODEL_SCALE;
  const outW = width * S;
  const out = Buffer.alloc(outW * height * S * 3);

  for (let ty = 0; ty < height; ty += TILE) {
    for (let tx = 0; tx < width; tx += TILE) {
      if (Date.now() > deadline) throw new Error('amélioration : délai dépassé');
      // Zone utile de la tuile, et zone lue (avec recouvrement, bornée à l'image).
      const x1 = Math.min(tx + TILE, width);
      const y1 = Math.min(ty + TILE, height);
      const rx0 = Math.max(tx - PAD, 0);
      const ry0 = Math.max(ty - PAD, 0);
      const rx1 = Math.min(x1 + PAD, width);
      const ry1 = Math.min(y1 + PAD, height);
      const w = rx1 - rx0;
      const h = ry1 - ry0;

      const plane = w * h;
      const input = new Float32Array(3 * plane);
      for (let y = 0; y < h; y++) {
        let src = ((ry0 + y) * width + rx0) * 3;
        const row = y * w;
        for (let x = 0; x < w; x++, src += 3) {
          input[row + x] = rgb[src] / 255;
          input[plane + row + x] = rgb[src + 1] / 255;
          input[2 * plane + row + x] = rgb[src + 2] / 255;
        }
      }

      const result = await sess.run({ input: new Tensor('float32', input, [1, 3, h, w]) });
      const data = result.output.data;
      const W = w * S;
      const oplane = W * h * S;
      // Recopie de la seule zone utile (sans le recouvrement) dans l'image finale.
      const ox0 = (tx - rx0) * S;
      const oy0 = (ty - ry0) * S;
      const cw = (x1 - tx) * S;
      const ch = (y1 - ty) * S;
      for (let y = 0; y < ch; y++) {
        const srow = (oy0 + y) * W + ox0;
        let dst = ((ty * S + y) * outW + tx * S) * 3;
        for (let x = 0; x < cw; x++, dst += 3) {
          const i = srow + x;
          out[dst] = clamp255(data[i]);
          out[dst + 1] = clamp255(data[oplane + i]);
          out[dst + 2] = clamp255(data[2 * oplane + i]);
        }
      }
      result.output.dispose?.();
    }
  }
  return out;
}

const clamp255 = (v) => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));

async function imageInfo(file, cwd) {
  const { stdout } = await run('identify', ['-format', '%w %h %A', file], { cwd });
  const [w, h, alpha] = stdout.trim().split(/\s+/);
  return { width: Number(w), height: Number(h), alpha: /^(true|blend)$/i.test(alpha || '') };
}

/**
 * Améliore une image (déjà lisible par ImageMagick sous la forme `source`).
 * @param {{ source: string, dir: string, scale: number, strength: string, outFile: string, outArgs: string[] }} p
 *   outArgs : options d'écriture ImageMagick (qualité JPEG…), outFile : « coder:chemin » de sortie.
 */
async function enhanceImage({ source, dir, scale, strength, outFile, outArgs = [] }) {
  const deadline = Date.now() + config.convert.timeoutMs - 30_000;
  // 1. Image normalisée : orientation appliquée, sRGB 8 bits, métadonnées retirées.
  const norm = path.join(dir, 'norm.png');
  await run('convert', [source, '-auto-orient', '-strip', '-colorspace', 'sRGB', '-depth', '8', `png32:${norm}`], { cwd: dir });
  const { width, height, alpha } = await imageInfo(norm, dir);
  if (!width || !height) throw new Error('dimensions illisibles');
  checkSize(width, height, scale);
  return { width, height, ...(await enhanceNormalized({ norm, width, height, alpha, dir, scale, strength, outFile, outArgs, deadline })) };
}

class SizeError extends Error {}

/** Bornes : temps de calcul (pixels d'entrée) et taille du résultat (pixels de sortie). */
function checkSize(width, height, scale) {
  const { maxInputPixels, maxOutputPixels } = config.upscale;
  const mpx = (n) => (n / 1e6).toLocaleString('fr-FR', { maximumFractionDigits: 1 });
  if (width * height > maxInputPixels) {
    throw new SizeError(`image trop grande pour l’amélioration (${width}×${height}, ${mpx(width * height)} Mpx ; maximum ${mpx(maxInputPixels)} Mpx). Elle est sans doute déjà assez nette : réduisez-la d’abord avec « Redimensionner » si besoin`);
  }
  if (width * height * scale * scale > maxOutputPixels) {
    const fit = Math.floor(Math.sqrt(maxOutputPixels / (width * height)));
    throw new SizeError(`agrandissement ×${scale} trop grand pour cette image (${width}×${height}) : ${fit >= 2 ? `choisissez ×${fit} au plus` : 'choisissez « même taille »'}`);
  }
}

async function enhanceNormalized({ norm, width, height, alpha, dir, scale, strength, outFile, outArgs, deadline }) {
  const rgbIn = path.join(dir, 'in.rgb');
  await run('convert', [norm, '-alpha', 'off', '-depth', '8', `rgb:${rgbIn}`], { cwd: dir });
  const rgb = await fsp.readFile(rgbIn);
  if (rgb.length !== width * height * 3) throw new Error('image brute inattendue');

  const big = await exclusive(() => upscaleRgb(rgb, width, height, strength, deadline));
  const S = MODEL_SCALE;
  const rgbOut = path.join(dir, 'out.rgb');
  await fsp.writeFile(rgbOut, big);
  await fsp.rm(rgbIn, { force: true });

  const W = width * scale;
  const H = height * scale;
  const args = ['-size', `${width * S}x${height * S}`, '-depth', '8', `rgb:${rgbOut}`];
  if (scale !== S) args.push('-filter', 'Lanczos', '-resize', `${W}x${H}!`);
  if (alpha) {
    // Transparence : agrandie à part (Lanczos suffit pour un masque), puis réappliquée.
    args.push('(', norm, '-alpha', 'extract', '-filter', 'Lanczos', '-resize', `${W}x${H}!`, ')', '-compose', 'CopyOpacity', '-composite');
  }
  args.push(...outArgs, outFile);
  await run('convert', args, { cwd: dir });
  await fsp.rm(rgbOut, { force: true });
  return { outWidth: W, outHeight: H };
}

module.exports = { enhanceImage, available, imageInfo, checkSize, SizeError, STRENGTHS, MODEL_SCALE };

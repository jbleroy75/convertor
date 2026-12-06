'use strict';

// Thread de filigrane : reçoit { input, output, kind, opts }, répond { ok, result | error, user }.

const { parentPort, workerData } = require('worker_threads');
const { watermarkFile } = require('./watermark');

watermarkFile(workerData).then(
  (result) => parentPort.postMessage({ ok: true, result }),
  (e) => parentPort.postMessage({ ok: false, error: e && e.message ? e.message : String(e), user: !!(e && e.user) })
);

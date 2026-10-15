// JSONL streaming utilities. Both Claude and Codex parsers walk their
// session files line-by-line; we stream instead of readFile + split('\n')
// so peak memory per file is one line, not the whole file × N concurrent
// scanners. A 200 MB file ceiling and a 16 MB per-line ceiling cover the
// pathological "tool output ate the JSONL" cases without exposing the main
// process to corrupt input.
const fs = require('fs');
const zlib = require('zlib');
const { Transform, pipeline } = require('stream');

// Real long-running sessions hit 50-150 MB once tool outputs and pasted
// logs accumulate; 200 MB still keeps the main process well under any
// modern RAM ceiling while blocking the truly pathological cases
// (corrupted JSONL, accidental log dump) that would otherwise OOM.
const MAX_SESSION_FILE_SIZE = 200 * 1024 * 1024;

// Single-line size cap. The file may be 200MB, but if any individual line
// approaches that size (one pathological tool result with a huge JSON
// dump), JSON.parse + the per-line scan stalls the main process for
// seconds. Skip such lines rather than blocking.
const MAX_JSONL_LINE_LEN = 16 * 1024 * 1024;

// Codex compresses finished rollouts in place (`rollout-….jsonl` becomes
// `rollout-….jsonl.zst`), so most of its history lives in the compressed form.
// Claude never writes it; accepting it there is harmless but unused.
const ZSTD_JSONL_SUFFIX = '.jsonl.zst';

function isSessionLogName(name) {
  return typeof name === 'string' && (name.endsWith('.jsonl') || name.endsWith(ZSTD_JSONL_SUFFIX));
}

function isZstdSessionLog(name) {
  return typeof name === 'string' && name.endsWith(ZSTD_JSONL_SUFFIX);
}

function stripSessionLogExt(name) {
  return name.replace(/\.jsonl(?:\.zst)?$/i, '');
}

class SessionTooLargeError extends Error {
  constructor(maxBytes) {
    super(`Session decompresses past ${maxBytes / 1024 / 1024} MB; refusing to load`);
    this.code = 'ESESSIONTOOLARGE';
  }
}

// A compressed file's on-disk size says nothing about what it inflates to
// (Codex rollouts run ~7-8x), so the byte cap that guards plain files via
// stat has to be enforced on the decompressed stream instead.
function decompressedByteCap(maxBytes) {
  let seen = 0;
  return new Transform({
    transform(chunk, _enc, cb) {
      seen += chunk.length;
      if (seen > maxBytes) cb(new SessionTooLargeError(maxBytes));
      else cb(null, chunk);
    },
  });
}

function openSessionLogStream(filePath, maxBytes) {
  if (!isZstdSessionLog(filePath)) return fs.createReadStream(filePath, { encoding: 'utf8' });
  const stages = [fs.createReadStream(filePath), zlib.createZstdDecompress()];
  if (Number.isFinite(maxBytes)) stages.push(decompressedByteCap(maxBytes));
  // pipeline() destroys every stage on the first error, which is what lets
  // readline's async iterator surface a corrupt frame or the byte cap.
  const out = pipeline(...stages, () => {});
  out.setEncoding('utf8');
  return out;
}

function safeJson(line) {
  try { return JSON.parse(line); } catch { return null; }
}

// Stream a JSONL file line by line, parsing each row and invoking `onLine`
// for every successfully-parsed object. `onLine` may be async; we await it
// so callers that need per-line I/O (image-cache lookup, etc.) work
// correctly without buffering everything. `maxBytes` only applies to `.zst`
// input — plain files are size-checked by stat before they get here.
async function forEachJsonlLine(filePath, onLine, { maxBytes } = {}) {
  const stream = openSessionLogStream(filePath, maxBytes);
  const rl = require('node:readline').createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line) continue;
      if (line.length > MAX_JSONL_LINE_LEN) continue;
      const obj = safeJson(line);
      if (obj) await onLine(obj);
    }
  } finally {
    try { rl.close(); } catch {}
    try { stream.destroy(); } catch {}
  }
}

module.exports = {
  MAX_SESSION_FILE_SIZE,
  MAX_JSONL_LINE_LEN,
  safeJson,
  forEachJsonlLine,
  isSessionLogName,
  stripSessionLogExt,
};

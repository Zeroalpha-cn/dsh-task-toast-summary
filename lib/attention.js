/** Pending-human-request tracking, navigation tokens, and the one-shot click handoff. */
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync, unlinkSync } from 'node:fs';

export const ATTENTION_CLICK_PATH = '/dsh-task-toast-summary/attention-click';
export const ATTENTION_CLICK_FILE = 'attention-click.txt';
export const ATTENTION_CLICK_HEADER = 'x-dsh-task-toast-summary';
export const ATTENTION_TOKEN_PATTERN = /^[a-f0-9]{36}$/;

const DEFAULT_GRACE_MS = 1500;
const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_CLICK_FILE_BYTES = 128;
const MAX_NAVIGATION_TOKENS = 512;

export function isAttentionToken(value) {
  return typeof value === 'string' && ATTENTION_TOKEN_PATTERN.test(value);
}

/**
 * Observe requests that have not settled yet. A toast is requested only when
 * the caller's answer promise is still pending after the grace period.
 */
export function createAttentionTracker(options = {}) {
  const graceMs = typeof options.graceMs === 'number' && Number.isFinite(options.graceMs) && options.graceMs >= 0
    ? options.graceMs
    : DEFAULT_GRACE_MS;
  const ttlMs = typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
    ? options.ttlMs
    : DEFAULT_TOKEN_TTL_MS;
  const schedule = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const cancel = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const makeToken = typeof options.createToken === 'function'
    ? options.createToken
    : () => randomBytes(18).toString('hex');

  const records = new WeakMap();
  const active = new Set();
  const tokens = new Map();
  let disposed = false;

  function pruneTokens() {
    const at = now();
    for (const [token, entry] of tokens) {
      if (entry.expiresAt <= at) tokens.delete(token);
    }
  }

  function release(record) {
    if (record.timer !== undefined) {
      cancel(record.timer);
      record.timer = undefined;
    }
    if (record.abortHandler && record.signal) {
      try { record.signal.removeEventListener('abort', record.abortHandler); } catch { /* signal already gone */ }
      record.abortHandler = undefined;
    }
    active.delete(record);
  }

  function settle(record) {
    if (record.finished) return;
    record.finished = true;
    release(record);
    if (record.fired && typeof record.onResolved === 'function') {
      try { record.onResolved(record.handle); } catch { /* dismissal is best-effort and must not affect the request */ }
    }
  }

  /** Mint a short opaque capability that can only open one already-known Session. */
  function mint(sessionId, kind) {
    if (disposed) return null;
    pruneTokens();
    let token = makeToken();
    for (let tries = 0; tries < 4 && tokens.has(token); tries += 1) token = makeToken();
    if (tokens.has(token)) token = randomBytes(18).toString('hex');
    tokens.set(token, { sessionId: typeof sessionId === 'string' ? sessionId : '', kind: String(kind || ''), expiresAt: now() + ttlMs });
    while (tokens.size > MAX_NAVIGATION_TOKENS) tokens.delete(tokens.keys().next().value);
    return token;
  }

  function issueNavigation(sessionId, kind = 'completion') {
    return mint(sessionId, kind);
  }

  function fire(record) {
    record.timer = undefined;
    if (disposed || record.finished) return;
    const token = mint(record.sessionId, record.kind);
    if (token === null) return;
    try {
      record.handle = record.onAttention(token);
      record.fired = true;
    } catch { /* notification failures must not affect the request */ }
  }

  /**
   * @param request object used only as an identity key; repeated delivery is ignored
   * @param spec { enabled, sessionId, kind, onAttention(token), onResolved(handle) }
   * @param outcome the exact value (usually Promise) returned by next()
   */
  function watch(request, spec, outcome) {
    if (disposed || request === null || typeof request !== 'object') return false;
    if (spec === null || typeof spec !== 'object' || !spec.enabled) return false;
    if (records.has(request)) return false;
    const signal = request.signal;
    const record = {
      kind: String(spec.kind || ''),
      sessionId: typeof spec.sessionId === 'string' ? spec.sessionId : '',
      onAttention: spec.onAttention,
      onResolved: spec.onResolved,
      signal,
      abortHandler: undefined,
      timer: undefined,
      token: undefined,
      handle: undefined,
      fired: false,
      finished: false
    };
    records.set(request, record);
    if (signal && signal.aborted) {
      record.finished = true;
      return false;
    }
    active.add(record);
    if (signal && typeof signal.addEventListener === 'function') {
      record.abortHandler = () => settle(record);
      try { signal.addEventListener('abort', record.abortHandler, { once: true }); } catch { record.abortHandler = undefined; }
    }
    record.timer = schedule(() => fire(record), graceMs);
    if (record.timer && typeof record.timer.unref === 'function') record.timer.unref();
    // Observe without replacing, wrapping, or swallowing the waterfall outcome.
    Promise.resolve(outcome).then(() => settle(record), () => settle(record));
    return true;
  }

  function consume(token) {
    if (disposed || !isAttentionToken(token)) return null;
    const entry = tokens.get(token);
    if (entry === undefined) return null;
    tokens.delete(token);
    if (entry.expiresAt <= now()) return null;
    return { sessionId: entry.sessionId || null, kind: entry.kind };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const record of [...active]) {
      record.finished = true;
      release(record);
    }
    tokens.clear();
  }

  return {
    watch,
    issueNavigation,
    consume,
    dispose,
    get pendingCount() { return active.size; },
    get tokenCount() { return tokens.size; }
  };
}

/** Consume a token written by the click launcher. Missing or malformed files are ignored. */
export function consumeAttentionClickFile(file, tracker) {
  let raw;
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size <= 0 || info.size > MAX_CLICK_FILE_BYTES) {
      try { unlinkSync(file); } catch { /* already consumed */ }
      return null;
    }
    raw = readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  try { unlinkSync(file); } catch { /* a concurrent poll may have consumed it */ }
  const token = raw.trim().split(/\s+/)[0] || '';
  return tracker.consume(token);
}

function sendJson(res, status, body) {
  try {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff'
    });
    res.end(JSON.stringify(body));
  } catch { /* the client may have gone away */ }
}

/**
 * Build the poll handler. The route is registered as "anonymous" so DSH's
 * Electron IPC fetch bridge can reach it; WebServer's origin check still runs
 * before this handler, and only a valid random one-shot navigation token counts.
 */
export function createAttentionClickHandler({ tracker, clickFile }) {
  return (req, res) => {
    if (!req || req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    if (String((req.headers && req.headers[ATTENTION_CLICK_HEADER]) || '') !== 'attention-click') {
      return sendJson(res, 400, { ok: false, error: 'missing-intent-header' });
    }
    let target = null;
    try { target = consumeAttentionClickFile(clickFile, tracker); } catch { target = null; }
    return sendJson(res, 200, { ok: true, target });
  };
}

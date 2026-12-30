/** Pending-human-request tracking, navigation tokens, and the confirmed click handoff. */
import { createHash, randomBytes } from 'node:crypto';
import {
  mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync
} from 'node:fs';
import { join } from 'node:path';

export const ATTENTION_CLICK_PATH = '/dsh-task-toast-summary/attention-click';
export const ATTENTION_CLICK_ACK_PATH = '/dsh-task-toast-summary/attention-click/ack';
export const ATTENTION_CLICK_FILE = 'attention-click.txt';
export const ATTENTION_CLICK_DIR = 'attention-clicks';
export const ATTENTION_CLICK_HEADER = 'x-dsh-task-toast-summary';
export const ATTENTION_CLICK_ACK_HEADER = 'x-dsh-task-toast-summary-ack';
export const ATTENTION_TOKEN_PATTERN = /^[a-f0-9]{36}$/;
export const ATTENTION_GRANT_PATTERN = /^[a-f0-9]{64}$/;

const DEFAULT_GRACE_MS = 1500;
const DEFAULT_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_NAVIGATION_TOKENS = 512;

export function isAttentionToken(value) {
  return typeof value === 'string' && ATTENTION_TOKEN_PATTERN.test(value);
}

/** Persisted token records are addressed by this digest; the raw capability never hits disk here. */
export function attentionTokenDigest(token) {
  return createHash('sha256').update(token).digest('hex');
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
  const tokenDir = typeof options.tokenDir === 'string' && options.tokenDir.trim().length > 0
    ? options.tokenDir.trim()
    : null;
  const warn = typeof options.onWarning === 'function' ? options.onWarning : () => {};

  const records = new WeakMap();
  const active = new Set();
  const tokens = new Map();
  let disposed = false;

  function tokenPath(digest) {
    return join(tokenDir, `${digest}.json`);
  }

  function removePersisted(digest) {
    if (tokenDir === null) return;
    try { unlinkSync(tokenPath(digest)); } catch { /* already consumed or never persisted */ }
  }

  function persist(digest, entry) {
    if (tokenDir === null) return;
    let temp = null;
    try {
      mkdirSync(tokenDir, { recursive: true });
      temp = join(tokenDir, `.${digest}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
      writeFileSync(temp, JSON.stringify({
        sessionId: entry.sessionId,
        kind: entry.kind,
        expiresAt: entry.expiresAt,
        createdAt: entry.createdAt
      }), 'utf8');
      renameSync(temp, tokenPath(digest));
    } catch (error) {
      if (temp !== null) {
        try { unlinkSync(temp); } catch { /* temp already gone */ }
      }
      warn('dsh-task-toast-summary: could not persist navigation token', String(error));
    }
  }

  function trimTokens() {
    while (tokens.size > MAX_NAVIGATION_TOKENS) {
      const digest = tokens.keys().next().value;
      tokens.delete(digest);
      removePersisted(digest);
    }
  }

  function loadPersisted() {
    if (tokenDir === null) return;
    try {
      mkdirSync(tokenDir, { recursive: true });
      const names = readdirSync(tokenDir).sort();
      for (const name of names) {
        if (!name.endsWith('.json')) continue;
        const digest = name.slice(0, -'.json'.length);
        if (!ATTENTION_GRANT_PATTERN.test(digest)) continue;
        try {
          const info = statSync(join(tokenDir, name));
          if (!info.isFile() || info.size <= 0 || info.size > 2048) continue;
          const stored = JSON.parse(readFileSync(join(tokenDir, name), 'utf8'));
          const expiresAt = Number(stored && stored.expiresAt);
          if (!Number.isFinite(expiresAt) || expiresAt <= now()) {
            removePersisted(digest);
            continue;
          }
          tokens.set(digest, {
            sessionId: typeof stored.sessionId === 'string' ? stored.sessionId : '',
            kind: String(stored.kind || ''),
            expiresAt,
            createdAt: Number(stored.createdAt) || undefined
          });
        } catch {
          removePersisted(digest);
        }
      }
      trimTokens();
    } catch (error) {
      warn('dsh-task-toast-summary: could not load navigation tokens', String(error));
    }
  }

  function pruneTokens() {
    const at = now();
    for (const [digest, entry] of [...tokens]) {
      if (entry.expiresAt <= at) {
        tokens.delete(digest);
        removePersisted(digest);
      }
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
    let digest = isAttentionToken(token) ? attentionTokenDigest(token) : '';
    for (let tries = 0; tries < 4 && (!digest || tokens.has(digest)); tries += 1) {
      token = makeToken();
      digest = isAttentionToken(token) ? attentionTokenDigest(token) : '';
    }
    if (!digest || tokens.has(digest)) {
      token = randomBytes(18).toString('hex');
      digest = attentionTokenDigest(token);
    }
    const entry = {
      sessionId: typeof sessionId === 'string' ? sessionId : '',
      kind: String(kind || ''),
      expiresAt: now() + ttlMs,
      createdAt: now()
    };
    tokens.set(digest, entry);
    persist(digest, entry);
    trimTokens();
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

  /** Resolve without consuming: a click is only spent after the renderer confirms navigation. */
  function resolve(token) {
    if (disposed || !isAttentionToken(token)) return null;
    const digest = attentionTokenDigest(token);
    const entry = tokens.get(digest);
    if (entry === undefined) return null;
    if (entry.expiresAt <= now()) {
      tokens.delete(digest);
      removePersisted(digest);
      return null;
    }
    return { sessionId: entry.sessionId || null, kind: entry.kind };
  }

  function consume(token) {
    if (disposed || !isAttentionToken(token)) return null;
    const digest = attentionTokenDigest(token);
    const entry = tokens.get(digest);
    if (entry === undefined) return null;
    tokens.delete(digest);
    removePersisted(digest);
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

  loadPersisted();

  return {
    watch,
    issueNavigation,
    resolve,
    consume,
    dispose,
    get pendingCount() { return active.size; },
    get tokenCount() { return tokens.size; }
  };
}

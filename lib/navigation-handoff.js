/** Durable click queue and confirmed navigation handoff for the Windows toast protocol. */
import {
  existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync
} from 'node:fs';
import { dirname, join } from 'node:path';

import {
  ATTENTION_CLICK_ACK_HEADER,
  ATTENTION_CLICK_DIR,
  ATTENTION_CLICK_HEADER,
  ATTENTION_GRANT_PATTERN,
  attentionTokenDigest,
  isAttentionToken
} from './attention.js';

const MAX_CLICK_FILE_BYTES = 128;
const MAX_PENDING_CLICKS = 64;
const MAX_BACKOFF_MS = 30 * 1000;
const ACK_BODY_LIMIT = 4096;
const ACK_MESSAGE_LIMIT = 300;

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

function removeFile(file, log, reason) {
  try {
    unlinkSync(file);
    return true;
  } catch {
    log('warn', 'dsh-task-toast-summary: could not remove navigation click file', { reason });
    return false;
  }
}

function tokenFromFile(file) {
  const info = statSync(file);
  if (!info.isFile() || info.size <= 0 || info.size > MAX_CLICK_FILE_BYTES) return '';
  return readFileSync(file, 'utf8').trim().split(/\s+/)[0] || '';
}

/**
 * Keep each click as an independent queue entry. Offering a target never consumes
 * it; only an authenticated "opened" acknowledgement does. Failed opens leave the
 * entry available for a later retry and move it behind other eligible clicks.
 */
export function createNavigationHandoff(options = {}) {
  const tracker = options.tracker;
  const clickFile = typeof options.clickFile === 'string' ? options.clickFile : '';
  const clickDir = typeof options.clickDir === 'string' && options.clickDir.length > 0
    ? options.clickDir
    : (clickFile.length > 0 ? join(dirname(clickFile), ATTENTION_CLICK_DIR) : '');
  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = typeof options.now === 'function' ? options.now : Date.now;
  /** grantId -> { attempts, nextAt, announced } */
  const states = new Map();

  if (tracker === null || tracker === undefined || typeof tracker.resolve !== 'function') {
    throw new TypeError('createNavigationHandoff requires a navigation tracker');
  }
  if (clickDir.length > 0) {
    try { mkdirSync(clickDir, { recursive: true }); } catch (error) {
      log('warn', 'dsh-task-toast-summary: could not create the navigation click queue', String(error));
    }
  }

  function stateOf(grantId) {
    let state = states.get(grantId);
    if (state === undefined) {
      state = { attempts: 0, nextAt: 0, announced: false };
      states.set(grantId, state);
    }
    return state;
  }

  function queueFiles() {
    const files = [];
    if (clickDir.length > 0 && existsSync(clickDir)) {
      try {
        for (const name of readdirSync(clickDir)) {
          if (!name.endsWith('.txt')) continue;
          const file = join(clickDir, name);
          try {
            const info = statSync(file);
            if (info.isFile()) files.push({ file, mtime: info.mtimeMs, name });
          } catch { /* a competing cleanup may have removed it */ }
        }
      } catch (error) {
        log('warn', 'dsh-task-toast-summary: could not scan the navigation click queue', String(error));
      }
    }
    if (clickFile.length > 0) {
      try {
        const info = statSync(clickFile);
        if (info.isFile()) files.push({ file: clickFile, mtime: info.mtimeMs, name: 'attention-click.txt' });
      } catch { /* legacy click absent */ }
    }
    files.sort((left, right) => left.mtime - right.mtime || left.name.localeCompare(right.name));
    return files;
  }

  function trimQueue(files) {
    if (files.length <= MAX_PENDING_CLICKS) return files;
    for (const item of files.slice(0, files.length - MAX_PENDING_CLICKS)) {
      const removed = removeFile(item.file, log, 'queue-limit');
      if (removed) log('warn', 'dsh-task-toast-summary: dropped oldest navigation click beyond the queue limit', { name: item.name });
    }
    return files.slice(files.length - MAX_PENDING_CLICKS);
  }

  function inspect(file) {
    let token = '';
    try {
      token = tokenFromFile(file);
    } catch { /* missing or unreadable */ }
    if (!isAttentionToken(token)) {
      removeFile(file, log, 'malformed-click');
      log('warn', 'dsh-task-toast-summary: discarded malformed navigation click file', { file: file.split(/[\\/]/).pop() });
      return null;
    }
    const grantId = attentionTokenDigest(token);
    const target = tracker.resolve(token);
    if (target === null || target === undefined || typeof target.sessionId !== 'string' || target.sessionId.length === 0) {
      removeFile(file, log, 'unknown-or-expired-token');
      log('warn', 'dsh-task-toast-summary: discarded expired or unknown navigation token', { grant: grantId.slice(0, 8) });
      return null;
    }
    return {
      file,
      token,
      grantId,
      sessionId: target.sessionId,
      kind: typeof target.kind === 'string' ? target.kind : ''
    };
  }

  /**
   * Return the oldest eligible candidate without consuming it.
   * The supplied legacy option preserves old Client companions that have no ack endpoint.
   */
  function poll({ consumeLegacy = false } = {}) {
    const files = trimQueue(queueFiles());
    for (const item of files) {
      const candidate = inspect(item.file);
      if (candidate === null) continue;
      const state = stateOf(candidate.grantId);
      if (state.nextAt > now()) continue;
      if (!state.announced) {
        state.announced = true;
        log('info', 'dsh-task-toast-summary: navigation offered', {
          grant: candidate.grantId.slice(0, 8),
          session: candidate.sessionId,
          kind: candidate.kind
        });
      }
      if (consumeLegacy) {
        tracker.consume(candidate.token);
        removeFile(candidate.file, log, 'legacy-consumed');
        states.delete(candidate.grantId);
      }
      return {
        grantId: candidate.grantId,
        sessionId: candidate.sessionId,
        kind: candidate.kind
      };
    }
    return null;
  }

  function findByGrant(grantId) {
    for (const item of queueFiles()) {
      let token = '';
      try { token = tokenFromFile(item.file); } catch { continue; }
      if (isAttentionToken(token) && attentionTokenDigest(token) === grantId) {
        return { item, token };
      }
    }
    return null;
  }

  /** outcome=opened consumes the token and file; outcome=failed keeps both for retry. */
  function ack(grantId, outcome, message = '') {
    if (!ATTENTION_GRANT_PATTERN.test(String(grantId || ''))) {
      return { ok: false, error: 'invalid-grant' };
    }
    if (outcome !== 'opened' && outcome !== 'failed') {
      return { ok: false, error: 'invalid-outcome' };
    }
    const found = findByGrant(grantId);
    if (found === null) {
      // Repeating a successful ack is harmless. The file is intentionally gone.
      return { ok: true, already: true, outcome };
    }
    const { token } = found;
    const target = tracker.resolve(token);
    if (target === null || target === undefined) {
      removeFile(found.item.file, log, 'token-unavailable');
      states.delete(grantId);
      log('warn', 'dsh-task-toast-summary: navigation acknowledgement arrived after the token was unavailable', {
        grant: grantId.slice(0, 8),
        outcome
      });
      return { ok: true, unavailable: true, outcome };
    }
    if (outcome === 'opened') {
      tracker.consume(token);
      removeFile(found.item.file, log, 'navigation-opened');
      states.delete(grantId);
      log('info', 'dsh-task-toast-summary: navigation opened', {
        grant: grantId.slice(0, 8),
        session: target.sessionId || '',
        kind: target.kind || ''
      });
      return { ok: true, outcome };
    }

    const state = stateOf(grantId);
    state.attempts += 1;
    state.announced = false;
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * (2 ** Math.min(5, state.attempts - 1)));
    state.nextAt = now() + delay;
    log('warn', 'dsh-task-toast-summary: navigation failed; click retained for retry', {
      grant: grantId.slice(0, 8),
      session: target.sessionId || '',
      kind: target.kind || '',
      attempt: state.attempts,
      retryInMs: delay,
      reason: String(message || '').slice(0, ACK_MESSAGE_LIMIT)
    });
    return { ok: true, outcome, retryAt: state.nextAt };
  }

  return { poll, ack, clickDir };
}

/**
 * Poll endpoint. New Client companions identify themselves with the ack-capability
 * header, so their candidate is never consumed before navigation succeeds.
 */
export function createAttentionClickHandler(options = {}) {
  const handoff = options.handoff ?? createNavigationHandoff(options);
  const log = typeof options.log === 'function' ? options.log : () => {};
  let sawConfirmingClient = false;
  return (req, res) => {
    if (!req || req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    if (String((req.headers && req.headers[ATTENTION_CLICK_HEADER]) || '') !== 'attention-click') {
      return sendJson(res, 400, { ok: false, error: 'missing-intent-header' });
    }
    let target = null;
    try {
      const canAck = String((req.headers && req.headers[ATTENTION_CLICK_ACK_HEADER]) || '') === '1';
      if (canAck && !sawConfirmingClient) {
        sawConfirmingClient = true;
        log('info', 'dsh-task-toast-summary: confirming browser client connected');
      }
      target = handoff.poll({ consumeLegacy: !canAck });
    } catch (error) {
      log('warn', 'dsh-task-toast-summary: navigation poll failed', String(error));
      target = null;
    }
    return sendJson(res, 200, { ok: true, target });
  };
}

/** Acknowledgement endpoint used after the renderer successfully opens a Session. */
export function createAttentionClickAckHandler(options = {}) {
  const handoff = options.handoff;
  if (handoff === null || handoff === undefined || typeof handoff.ack !== 'function') {
    throw new TypeError('createAttentionClickAckHandler requires a navigation handoff');
  }
  return (req, res) => {
    if (!req || req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method-not-allowed' });
    if (String((req.headers && req.headers[ATTENTION_CLICK_HEADER]) || '') !== 'attention-click') {
      return sendJson(res, 400, { ok: false, error: 'missing-intent-header' });
    }
    let settled = false;
    let bytes = 0;
    let tooLarge = false;
    const chunks = [];
    const fail = (status, error) => {
      if (settled) return;
      settled = true;
      sendJson(res, status, { ok: false, error });
    };
    req.on('error', () => fail(400, 'unreadable-body'));
    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      bytes += buffer.length;
      if (bytes > ACK_BODY_LIMIT) {
        tooLarge = true;
        return;
      }
      if (!tooLarge) chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      if (tooLarge) return fail(413, 'body-too-large');
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      } catch {
        return fail(400, 'invalid-json');
      }
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return fail(400, 'invalid-body');
      const grantId = typeof body.grantId === 'string' ? body.grantId : '';
      const outcome = typeof body.outcome === 'string' ? body.outcome : '';
      const message = typeof body.message === 'string' ? body.message : '';
      if (!ATTENTION_GRANT_PATTERN.test(grantId)) return fail(400, 'invalid-grant');
      if (outcome !== 'opened' && outcome !== 'failed') return fail(400, 'invalid-outcome');
      if (message.length > ACK_MESSAGE_LIMIT) return fail(400, 'message-too-long');
      let result;
      try {
        result = handoff.ack(grantId, outcome, message);
      } catch (error) {
        return fail(500, 'ack-failed');
      }
      if (result === null || result === undefined || result.ok !== true) {
        return fail(400, (result && result.error) || 'ack-failed');
      }
      settled = true;
      return sendJson(res, 200, result);
    });
  };
}

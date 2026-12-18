import { ALLOWED_ORIGINS, HTTP } from './config.js';
import { HttpError, NetworkError, ResponseError } from './errors.js';

const ALLOWED_SET = new Set(ALLOWED_ORIGINS);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** @param {string} url */
function assertAllowed(url) {
  if (!ALLOWED_SET.has(new URL(url).origin)) {
    throw new ResponseError(`Refusing to fetch foreign origin: ${url}`);
  }
}

/** Parse Retry-After header (seconds or HTTP-date) into ms, or null. */
function parseRetryAfterMs(header) {
  if (!header) return null;
  const secs = Number(header.trim());
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

/** Read body as text with a hard size cap. */
async function readCapped(response, maxBytes) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ResponseError(`Response too large (${declared} bytes)`);
  }
  if (!response.body) return '';

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  let total = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ResponseError(`Response exceeded ${maxBytes} bytes`);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

async function fetchOnce(url, { timeoutMs, maxBytes, maxRetryAfterMs, accept, contentTypes, fetchImpl }) {
  let response;
  try {
    response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'User-Agent': HTTP.userAgent,
        Accept: accept,
        'Accept-Language': 'uk-UA,uk;q=0.9,en-US;q=0.8,en;q=0.7',
      },
    });

    if (response.url) assertAllowed(response.url); // redirects must stay on allowed origins
    if (!response.ok) {
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
      const tooLongBan = response.status === 429 && retryAfterMs !== null && retryAfterMs > maxRetryAfterMs;
      throw new HttpError(`HTTP ${response.status} for ${url}`, response.status, {
        retryable: tooLongBan ? false : undefined,
        retryAfterMs,
      });
    }

    const type = (response.headers.get('content-type') ?? '').toLowerCase();
    if (!contentTypes.some((allowed) => type.includes(allowed))) {
      throw new ResponseError(`Unexpected content-type "${type}" for ${url}`);
    }
    return await readCapped(response, maxBytes);
  } catch (err) {
    if (err instanceof HttpError || err instanceof ResponseError) throw err;
    throw new NetworkError(`Network failure for ${url}: ${err.message}`, { cause: err });
  }
}

async function fetchText(url, options = {}) {
  const {
    timeoutMs = HTTP.timeoutMs,
    retries = HTTP.retries,
    baseDelayMs = HTTP.baseDelayMs,
    maxRetryAfterMs = HTTP.maxRetryAfterMs,
    maxBytes = HTTP.maxBytes,
    accept = 'text/html,application/xhtml+xml,*/*;q=0.8',
    contentTypes = ['text/html'],
    fetchImpl = globalThis.fetch,
    sleep = defaultSleep,
    logger,
  } = options;

  assertAllowed(url);

  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchOnce(url, {
        timeoutMs,
        maxBytes,
        maxRetryAfterMs,
        accept,
        contentTypes,
        fetchImpl,
      });
    } catch (err) {
      if (!err.retryable || attempt >= retries) throw err;
      const backoff = baseDelayMs * 2 ** attempt + Math.floor(Math.random() * 250);
      const delay =
        err instanceof HttpError && err.retryAfterMs ? Math.max(backoff, err.retryAfterMs) : backoff;
      logger?.warn(`${err.message} — retry ${attempt + 1}/${retries} in ${delay}ms`);
      await sleep(delay);
    }
  }
}

/**
 * Fetch an HTML page with timeout, size cap, origin check and retry with
 * exponential backoff (network errors, short 429, 5xx only).
 *
 * @param {string} url
 * @param {object} [options]
 * @returns {Promise<string>}
 */
export async function fetchHtml(url, options = {}) {
  return fetchText(url, {
    ...options,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    contentTypes: ['text/html'],
  });
}

/**
 * Fetch and parse a JSON document from an allowed origin.
 * Accepts both application/json and text/plain (used by raw.githubusercontent.com).
 *
 * @param {string} url
 * @param {object} [options]
 * @returns {Promise<unknown>}
 */
export async function fetchJson(url, options = {}) {
  const text = await fetchText(url, {
    ...options,
    accept: 'application/json,text/plain;q=0.9,*/*;q=0.8',
    contentTypes: ['application/json', 'text/plain'],
  });
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new ResponseError(`Invalid JSON from ${url}: ${err.message}`, { cause: err });
  }
}

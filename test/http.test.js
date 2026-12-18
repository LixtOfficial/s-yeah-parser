import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { HttpError, ResponseError } from '../src/errors.js';
import { fetchHtml, fetchJson } from '../src/http.js';

const URL_HTML = 'https://energy.ks.ua/grafik/kyiv/';
const URL_JSON = 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/kyiv.json';
const noSleep = () => Promise.resolve();

const htmlResponse = (body = '<html></html>', init = {}) =>
  new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=UTF-8' }, ...init });

const jsonResponse = (body = '{}', contentType = 'text/plain; charset=utf-8') =>
  new Response(body, { status: 200, headers: { 'content-type': contentType } });

describe('fetchHtml', () => {
  it('returns body on success', async () => {
    const body = await fetchHtml(URL_HTML, {
      fetchImpl: async () => htmlResponse('<p>ok</p>'),
      sleep: noSleep,
    });
    assert.equal(body, '<p>ok</p>');
  });

  it('retries 5xx and then succeeds', async () => {
    let calls = 0;
    const fetchImpl = async () => (++calls < 3 ? new Response('x', { status: 503 }) : htmlResponse());
    await fetchHtml(URL_HTML, { fetchImpl, sleep: noSleep });
    assert.equal(calls, 3);
  });

  it('retries network errors and gives up after the limit', async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      throw new TypeError('fetch failed');
    };
    await assert.rejects(fetchHtml(URL_HTML, { fetchImpl, sleep: noSleep, retries: 2 }), /Network failure/);
    assert.equal(calls, 3);
  });

  it('does not retry 404', async () => {
    let calls = 0;
    const fetchImpl = async () => (calls++, new Response('', { status: 404 }));
    await assert.rejects(fetchHtml(URL_HTML, { fetchImpl, sleep: noSleep }), HttpError);
    assert.equal(calls, 1);
  });

  it('does not retry 429 when Retry-After exceeds maxRetryAfterMs', async () => {
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '3600' } });
    };
    await assert.rejects(fetchHtml(URL_HTML, { fetchImpl, sleep: noSleep, retries: 3 }), HttpError);
    assert.equal(calls, 1);
  });

  it('rejects non-HTML content', async () => {
    const fetchImpl = async () =>
      new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    await assert.rejects(fetchHtml(URL_HTML, { fetchImpl, sleep: noSleep }), ResponseError);
  });

  it('rejects oversized bodies', async () => {
    const fetchImpl = async () => htmlResponse('x'.repeat(1000));
    await assert.rejects(
      fetchHtml(URL_HTML, { fetchImpl, sleep: noSleep, maxBytes: 100 }),
      /exceeded|too large/,
    );
  });

  it('refuses foreign origins', async () => {
    await assert.rejects(
      fetchHtml('https://evil.example/x', { fetchImpl: async () => htmlResponse() }),
      ResponseError,
    );
  });
});

describe('fetchJson', () => {
  it('accepts text/plain JSON from raw.githubusercontent.com', async () => {
    const data = await fetchJson(URL_JSON, {
      fetchImpl: async () => jsonResponse('{"ok":true}'),
      sleep: noSleep,
    });
    assert.deepEqual(data, { ok: true });
  });

  it('rejects malformed JSON', async () => {
    await assert.rejects(
      fetchJson(URL_JSON, {
        fetchImpl: async () => jsonResponse('{bad json'),
        sleep: noSleep,
      }),
      ResponseError,
    );
  });

  it('rejects HTML responses when JSON is expected', async () => {
    await assert.rejects(
      fetchJson(URL_JSON, {
        fetchImpl: async () => htmlResponse('<html></html>'),
        sleep: noSleep,
      }),
      ResponseError,
    );
  });
});

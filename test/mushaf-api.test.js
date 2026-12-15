const assert = require('node:assert/strict');
const test = require('node:test');

const calls = [];
global.fetch = async (input, options = {}) => {
  const url = new URL(input);
  calls.push({ url, options });
  if (url.hostname === 'oauth2.quran.foundation') {
    return new Response(JSON.stringify({ access_token: 'test-access-token', expires_in: 3600 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }
  if (url.hostname !== 'apis.quran.foundation') throw new Error(`Unexpected request: ${url}`);
  return new Response(JSON.stringify({ chapters: [{ id: 1 }], verses: [], pagination: { total_pages: 1 } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
};

const handler = require('../api/mushaf');

async function request(query, method = 'GET') {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(value) { this.body = value; }
  };
  await handler({ method, query }, response);
  return { status: response.statusCode, data: JSON.parse(response.body), headers: response.headers };
}

test('Mushaf API rejects requests until server-side Quran Foundation credentials are configured', async () => {
  delete process.env.QF_CLIENT_ID;
  delete process.env.QF_CLIENT_SECRET;
  const response = await request({ action: 'chapters' });
  assert.equal(response.status, 503);
  assert.match(response.data.error, /QF_CLIENT_ID/);
});

test('Mushaf API rejects unknown Quran Foundation environments', async () => {
  process.env.QF_CLIENT_ID = 'client-id';
  process.env.QF_CLIENT_SECRET = 'client-secret';
  process.env.QF_ENV = 'invalid';
  const before = calls.length;
  const response = await request({ action: 'chapters' });
  assert.equal(response.status, 503);
  assert.match(response.data.error, /QF_ENV/);
  assert.equal(calls.length, before);
  process.env.QF_ENV = 'production';
});

test('Mushaf API proxies chapter and verse data with OAuth credentials kept server-side', async () => {
  process.env.QF_CLIENT_ID = 'client-id';
  process.env.QF_CLIENT_SECRET = 'client-secret';
  process.env.QF_ENV = 'production';

  let response = await request({ action: 'chapters' });
  assert.equal(response.status, 200);
  assert.deepEqual(response.data.chapters, [{ id: 1 }]);
  const tokenCall = calls.find(call => call.url.hostname === 'oauth2.quran.foundation');
  assert.ok(tokenCall);
  assert.equal(tokenCall.options.headers.Authorization, `Basic ${Buffer.from('client-id:client-secret').toString('base64')}`);
  assert.match(tokenCall.options.body.toString(), /content\.quran\.read/);

  response = await request({
    action: 'verses',
    chapter: '1',
    page: '1',
    tafsir: '169',
    translation: '131',
    recitation: '7',
    language: 'ar'
  });
  assert.equal(response.status, 200);
  const contentCall = calls.find(call => call.url.pathname.endsWith('/verses/by_chapter/1'));
  assert.ok(contentCall);
  assert.equal(contentCall.options.headers['x-auth-token'], 'test-access-token');
  assert.equal(contentCall.options.headers['x-client-id'], 'client-id');
  assert.equal(contentCall.url.searchParams.get('tafsirs'), '169');
  assert.equal(contentCall.url.searchParams.get('translations'), '131');
  assert.equal(contentCall.url.searchParams.get('audio'), '7');
  assert.equal(contentCall.url.searchParams.get('words'), 'true');
  assert.equal(contentCall.url.searchParams.get('word_fields'), 'text_uthmani,verse_key,location');
  assert.equal(contentCall.url.searchParams.get('tafsir_fields'), 'resource_name,language_name');
  assert.equal(contentCall.url.searchParams.get('translation_fields'), 'resource_name,language_name');
  assert.match(contentCall.url.searchParams.get('fields'), /text_uthmani_tajweed/);
});

test('Mushaf API validates public query parameters and rejects non-GET requests', async () => {
  const before = calls.length;
  let response = await request({ action: 'verses', chapter: '115' });
  assert.equal(response.status, 400);
  assert.equal(calls.length, before);
  response = await request({ action: 'arbitrary' });
  assert.equal(response.status, 400);
  response = await request({}, 'POST');
  assert.equal(response.status, 405);
});

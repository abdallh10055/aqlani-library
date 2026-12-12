const assert = require('node:assert/strict');
const test = require('node:test');

const files = new Map([
  ['data/uploads.json', JSON.stringify({ uploads: [] })],
  ['data/contributors.json', JSON.stringify({ contributors: [] })],
  ['data/wishes.json', JSON.stringify({ wishes: [] })]
]);
let nextSha = 1;

function githubResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

global.fetch = async (input, options = {}) => {
  const url = new URL(input);
  if (url.hostname !== 'api.github.com') throw new Error(`Unexpected request: ${url}`);
  const path = decodeURIComponent(url.pathname.split('/contents/')[1] || '');
  if (options.method === 'PUT') {
    const body = JSON.parse(options.body);
    const previous = files.get(path);
    if (previous && !body.sha) return githubResponse(422, { message: 'sha required' });
    if (!previous && body.sha) return githubResponse(422, { message: 'unexpected sha' });
    files.set(path, Buffer.from(body.content, 'base64').toString('utf8'));
    return githubResponse(201, { content: { sha: `sha-${nextSha++}` } });
  }
  const content = files.get(path);
  if (!content) return githubResponse(404, { message: 'not found' });
  return githubResponse(200, {
    sha: `sha-${path}`,
    content: Buffer.from(content).toString('base64')
  });
};

process.env.GITHUB_TOKEN = 'test-token';
process.env.UPLOAD_PASSWORD = 'test-password';
const handler = require('../api/library');

async function request(method, body) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(value) { this.body = value; }
  };
  await handler({ method, body }, response);
  return { status: response.statusCode, data: JSON.parse(response.body) };
}

test('uploads, contributor records, wishes, and protected status updates are shared', async () => {
  let response = await request('POST', {
    action: 'upload',
    name: 'مساهم',
    title: 'قصة',
    password: 'wrong',
    story: { chapters: [{}] }
  });
  assert.equal(response.status, 401);

  response = await request('POST', { action: 'wish', name: 'قارئ', title: 'كتاب مفقود' });
  assert.equal(response.status, 201);
  const wishId = response.data.wish.id;
  assert.equal(JSON.parse(files.get('data/wishes.json')).wishes[0].status, 'pending');

  response = await request('POST', {
    action: 'updateWish',
    id: wishId,
    password: 'wrong',
    status: 'implemented'
  });
  assert.equal(response.status, 401);

  response = await request('POST', {
    action: 'updateWish',
    id: wishId,
    password: 'test-password',
    status: 'implemented'
  });
  assert.equal(response.status, 200);
  assert.equal(JSON.parse(files.get('data/wishes.json')).wishes[0].status, 'implemented');

  response = await request('POST', {
    action: 'upload',
    name: 'مساهم',
    title: 'قصة',
    password: 'test-password',
    story: { chapters: [{}] },
    cover: { type: 'image/png', base64: 'aGVsbG8=' }
  });
  assert.equal(response.status, 201);
  assert.equal(response.data.record.uploadedBy, 'مساهم');
  assert.equal(JSON.parse(files.get('data/contributors.json')).contributors[0].name, 'مساهم');
  assert.equal(files.get(`stories/${response.data.record.id}/cover.png`), 'hello');

  response = await request('GET');
  assert.equal(response.status, 200);
  assert.equal(response.data.wishes[0].status, 'implemented');
  assert.equal(response.data.stories[0].uploadedBy, 'مساهم');
  assert.equal(response.data.stories[0].data.chapters.length, 1);
});

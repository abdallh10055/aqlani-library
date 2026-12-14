const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');

const files = new Map([
  ['data/uploads.json', JSON.stringify({ uploads: [] })],
  ['data/contributors.json', JSON.stringify({ contributors: [] })],
  ['data/wishes.json', JSON.stringify({ wishes: [] })],
  ['data/pending-uploads.json', JSON.stringify({ submissions: [] })],
  ['data/collections.json', JSON.stringify({ collections: [] })],
  ['data/pending-collections.json', JSON.stringify({ collections: [] })],
  ['stories/index.json', JSON.stringify({ stories: [{
    id: 'manual-story',
    title: 'قصة مضافة للمستودع',
    titleAr: 'قصة مضافة للمستودع',
    author: 'المطور',
    cover: null
  }] })],
  ['stories/manual-story/story.json', JSON.stringify({ chapters: [{ units: [{ t: 'نص منشور' }] }] })]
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
  if (options.method === 'DELETE') {
    files.delete(path);
    return githubResponse(200, {});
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

async function request(method, body, query = {}) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(value) { this.body = value; }
  };
  await handler({ method, body, query }, response);
  return { status: response.statusCode, data: JSON.parse(response.body), headers: response.headers };
}

test('public submissions remain hidden until an authenticated developer approves them', async () => {
  let response = await request('POST', {
    action: 'upload',
    name: 'مساهم',
    title: 'نشر مباشر غير مسموح',
    password: 'test-password',
    story: { chapters: [{}] }
  });
  assert.equal(response.status, 400);

  const story = {
    title: 'قصة تجريبية',
    lang: 'ar',
    chapters: [{ title: 'الفصل الأول', units: [{ t: 'نص تجريبي' }] }]
  };
  response = await request('POST', {
    action: 'submitStory',
    name: 'قارئ',
    title: 'قصة تجريبية',
    story,
    cover: { type: 'image/png', base64: 'aGVsbG8=' }
  });
  assert.equal(response.status, 201);
  const { id } = response.data.record;
  assert.equal(files.has(`pending/${id}/story.json`), true);
  assert.equal(files.get(`pending/${id}/cover.png`), 'hello');

  response = await request('GET');
  assert.equal(response.status, 200);
  assert.deepEqual(response.data.stories, []);

  response = await request('POST', { action: 'adminData', password: 'wrong' });
  assert.equal(response.status, 401);
  response = await request('POST', { action: 'adminData', password: 'test-password' });
  assert.equal(response.status, 200);
  assert.equal(response.data.pending.length, 1);
  assert.equal(response.data.pending[0].chapterCount, 1);
  assert.equal(response.data.published.length, 1);
  assert.equal(response.data.published[0].source, 'repository');

  response = await request('POST', { action: 'approveStory', id, password: 'wrong' });
  assert.equal(response.status, 401);
  response = await request('POST', { action: 'approveStory', id, password: 'test-password' });
  assert.equal(response.status, 200);
  assert.equal(files.has(`stories/${id}/cover.png`), true);
  assert.equal(files.has(`pending/${id}/story.json`), false);
  assert.equal(JSON.parse(files.get('data/contributors.json')).contributors[0].name, 'قارئ');

  response = await request('GET');
  assert.equal(response.data.stories.length, 1);
  assert.equal(response.data.stories[0].uploadedBy, 'قارئ');
  assert.equal(response.data.stories[0].data, undefined);
  assert.equal(response.data.stories[0].count, 1);
  response = await request('GET', undefined, { story: id });
  assert.equal(response.status, 200);
  assert.equal(response.data.story.chapters.length, 1);
  response = await request('POST', { action: 'adminData', password: 'test-password' });
  assert.equal(response.data.published.length, 2);

  response = await request('POST', {
    action: 'removeStory',
    id,
    state: 'published',
    password: 'test-password'
  });
  assert.equal(response.status, 200);
  assert.equal(files.has(`stories/${id}/story.json`), false);
  assert.equal(files.has(`stories/${id}/cover.png`), false);
  response = await request('GET');
  assert.deepEqual(response.data.stories, []);

  response = await request('POST', {
    action: 'removeStory',
    id: 'manual-story',
    state: 'repository',
    password: 'test-password'
  });
  assert.equal(response.status, 200);
  assert.equal(files.has('stories/manual-story/story.json'), false);
  assert.equal(JSON.parse(files.get('stories/index.json')).stories.length, 0);

  response = await request('POST', {
    action: 'submitStory',
    name: 'قارئ',
    title: 'قصة مرفوضة',
    story: { chapters: [{ units: [{ t: 'لن تنشر' }] }] }
  });
  const rejectedId = response.data.record.id;
  response = await request('POST', {
    action: 'removeStory',
    id: rejectedId,
    state: 'pending',
    password: 'test-password'
  });
  assert.equal(response.status, 200);
  assert.equal(files.has(`pending/${rejectedId}/story.json`), false);
});

test('approved submissions can join an existing story collection', async () => {
  files.set('data/collections.json', JSON.stringify({ collections: [{
    id: 'large-series',
    title: 'رواية الموسمين',
    parts: []
  }] }));
  const story = {
    title: 'فصل من رواية كبيرة',
    lang: 'ar',
    kind: 'novel',
    chapters: [{ title: 'الفصل الأول', units: [{ t: 'نص الفصل الأول' }] }]
  };
  let response = await request('POST', {
    action: 'submitStory',
    name: 'كاتب',
    title: 'فصل من رواية كبيرة',
    story,
    cover: { type: 'image/png', base64: 'aGVsbG8=' },
    collection: { mode: 'existing', id: 'large-series' }
  });
  assert.equal(response.status, 201);
  const id = response.data.record.id;
  response = await request('POST', { action: 'approveStory', id, password: 'test-password' });
  assert.equal(response.status, 200);

  response = await request('GET');
  assert.equal(response.status, 200);
  assert.equal(response.data.collections.length, 1);
  assert.equal(response.data.collections[0].title, 'رواية الموسمين');
  assert.equal(response.data.collections[0].parts[0].storyId, id);
  assert.ok(response.data.collections[0].parts[0].coverUrl.endsWith(`/stories/${encodeURIComponent(id)}/cover.png`));
});

test('playlists are submitted and approved separately with only title, description, and cover', async () => {
  files.set('data/collections.json', JSON.stringify({ collections: [] }));
  files.set('data/pending-collections.json', JSON.stringify({ collections: [] }));
  let response = await request('POST', {
    action: 'submitCollection',
    title: 'قائمة قراءات',
    description: 'مجموعة من الروايات المختارة',
    cover: { type: 'image/png', base64: 'aGVsbG8=' }
  });
  assert.equal(response.status, 201);
  const { id, cover } = response.data.collection;
  assert.equal(files.has(`pending/collections/${id}/${cover}`), true);
  assert.equal(files.has(`pending/${id}/story.json`), false);

  response = await request('POST', {
    action: 'submitCollection',
    title: 'قائمة ناقصة',
    description: 'بدون غلاف'
  });
  assert.equal(response.status, 400);

  response = await request('GET');
  assert.equal(response.data.collections.length, 0);

  response = await request('POST', { action: 'adminData', password: 'test-password' });
  assert.equal(response.data.pendingCollections.length, 1);
  assert.equal(response.data.pendingCollections[0].title, 'قائمة قراءات');

  response = await request('POST', { action: 'approveCollection', id, password: 'test-password' });
  assert.equal(response.status, 200);
  assert.equal(files.has(`collections/${id}/${cover}`), true);
  assert.equal(files.has(`pending/collections/${id}/${cover}`), false);
  response = await request('GET');
  assert.equal(response.data.collections.length, 1);
  assert.equal(response.data.collections[0].description, 'مجموعة من الروايات المختارة');
  assert.ok(response.data.collections[0].coverUrl.endsWith(`/collections/${encodeURIComponent(id)}/${cover}`));
});

test('developer can publish directly and edit or remove published content', async () => {
  let response = await request('POST', {
    action: 'directPublishCollection',
    password: 'test-password',
    title: 'قائمة المطور',
    description: 'قائمة منشورة فوراً',
    cover: { type: 'image/png', base64: 'aGVsbG8=' }
  });
  assert.equal(response.status, 201);
  const collectionId = response.data.collection.id;

  response = await request('POST', {
    action: 'updateCollection',
    password: 'test-password',
    id: collectionId,
    title: 'عنوان معدل',
    description: 'وصف معدل',
    removeCover: true
  });
  assert.equal(response.status, 200);
  response = await request('GET');
  const updatedCollection = response.data.collections.find(item => item.id === collectionId);
  assert.equal(updatedCollection.title, 'عنوان معدل');
  assert.equal(updatedCollection.description, 'وصف معدل');

  response = await request('POST', {
    action: 'directPublishStory',
    password: 'test-password',
    name: 'المطور',
    title: 'رواية مباشرة',
    story: { title: 'رواية مباشرة', lang: 'ar', chapters: [{ title: 'فصل', units: [{ t: 'نص الرواية' }] }] }
  });
  assert.equal(response.status, 201);
  const storyId = response.data.record.id;
  assert.equal(files.has(`stories/${storyId}/story.json`), true);

  response = await request('POST', {
    action: 'updateStory',
    password: 'test-password',
    id: storyId,
    title: 'رواية معدلة',
    description: 'وصف الرواية المعدل',
    author: 'كاتب معدل'
  });
  assert.equal(response.status, 200);
  const updatedStory = JSON.parse(files.get(`stories/${storyId}/story.json`));
  assert.equal(updatedStory.title, 'رواية معدلة');
  assert.equal(updatedStory.description, 'وصف الرواية المعدل');
  assert.equal(updatedStory.author, 'كاتب معدل');

  response = await request('POST', {
    action: 'removeCollection',
    password: 'test-password',
    id: collectionId,
    state: 'published'
  });
  assert.equal(response.status, 200);
  response = await request('POST', {
    action: 'removeStory',
    password: 'test-password',
    id: storyId,
    state: 'published'
  });
  assert.equal(response.status, 200);
});

test('MCP endpoint lists tools over JSON-RPC', async () => {
  const mcp = require('../api/mcp');
  const response = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    end(value) { this.body = value; }
  };
  await mcp({
    method: 'POST',
    headers: {},
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }
  }, response);
  const result = JSON.parse(response.body);
  assert.equal(result.jsonrpc, '2.0');
  assert.ok(result.result.tools.some(tool => tool.name === 'direct_publish_story'));
  assert.ok(result.result.tools.some(tool => tool.name === 'update_collection'));
});

test('wish status remains protected by the developer password', async () => {
  let response = await request('POST', { action: 'wish', name: 'قارئ', title: 'كتاب مفقود' });
  assert.equal(response.status, 201);
  const wishId = response.data.wish.id;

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
});

test('public library metadata does not include story content and story data is fetched on demand', async () => {
  const story = { title: 'قصة مفهرسة', chapters: [{ units: [{ t: 'محتوى ثقيل' }] }] };
  files.set('data/uploads.json', JSON.stringify({ uploads: [{
    id: 'manual-story',
    title: 'قصة مفهرسة',
    titleAr: 'قصة مفهرسة',
    cover: null
  }] }));
  files.set('stories/manual-story/story.json', JSON.stringify(story));

  const libraryResponse = await request('GET');
  assert.equal(libraryResponse.data.stories[0].data, undefined);
  assert.equal(libraryResponse.data.stories[0].count, 1);
  assert.match(libraryResponse.headers['Cache-Control'], /max-age=60/);

  const storyResponse = await request('GET', undefined, { story: 'manual-story' });
  assert.deepEqual(storyResponse.data.story, story);
  const missingResponse = await request('GET', undefined, { story: 'unknown-story' });
  assert.equal(missingResponse.status, 404);
  const invalidResponse = await request('GET', undefined, { story: '../data/uploads.json' });
  assert.equal(invalidResponse.status, 400);
});

test('developer studio exposes tabs and operation progress feedback', () => {
  const html = fs.readFileSync(`${__dirname}/../index.html`, 'utf8');
  assert.match(html, /استوديو المطورين/);
  assert.match(html, /data-studio-tab="review"/);
  assert.match(html, /data-studio-tab="stories"/);
  assert.match(html, /data-studio-tab="collections"/);
  assert.match(html, /data-studio-tab="publish"/);
  assert.match(html, /id="studioOperation"/);
  assert.match(html, /function studioMutation/);
});

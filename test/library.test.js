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
const redisViews = new Map();
let mushafCommitCount = 0;
let mushafTreeEntryCount = 0;
let nextSha = 1;
let upstashUnavailable = false;

function githubResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

global.fetch = async (input, options = {}) => {
  const url = new URL(input);
  if (url.hostname === 'upstash.test') {
    if (upstashUnavailable) throw new Error('Upstash unavailable');
    const [command, key, amount, member] = JSON.parse(options.body);
    if (command === 'ZINCRBY') {
      const next = (redisViews.get(member) || 0) + Number(amount);
      redisViews.set(member, next);
      return new Response(JSON.stringify({ result: String(next) }), { status: 200 });
    }
    if (command === 'ZREVRANGE') {
      const values = [...redisViews.entries()].sort((a, b) => b[1] - a[1]).flatMap(([id, count]) => [id, String(count)]);
      return new Response(JSON.stringify({ result: values }), { status: 200 });
    }
    throw new Error(`Unexpected Redis command: ${command} ${key}`);
  }
  if (url.hostname !== 'api.github.com') throw new Error(`Unexpected request: ${url}`);
  if (url.pathname.endsWith('/git/ref/heads/master')) {
    return githubResponse(200, { object: { sha: 'parent-sha' } });
  }
  if (url.pathname.endsWith('/git/refs/heads/master') && options.method === 'PATCH') return githubResponse(200, { object: { sha: 'new-parent' } });
  if (url.pathname.endsWith('/git/commits/parent-sha')) return githubResponse(200, { tree: { sha: 'tree-sha' } });
  if (url.pathname.endsWith('/git/trees/tree-sha')) return githubResponse(200, { tree: [] });
  if (url.pathname.endsWith('/git/blobs') && options.method === 'POST') return githubResponse(201, { sha: 'font-blob' });
  if (url.pathname.endsWith('/git/trees') && options.method === 'POST') {
    const body = JSON.parse(options.body);
    mushafTreeEntryCount = body.tree.length;
    return githubResponse(201, { sha: 'new-tree' });
  }
  if (url.pathname.endsWith('/git/commits') && options.method === 'POST') {
    mushafCommitCount++;
    return githubResponse(201, { sha: 'new-commit' });
  }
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
    action: 'submitStory',
    password: 'test-password',
    name: 'المطور',
    title: 'مساهمة المطور',
    story: { chapters: [{ units: [{ t: 'تُنشر فوراً' }] }] },
    collection: { id: collectionId }
  });
  assert.equal(response.status, 201);
  assert.equal(response.data.publishedImmediately, true);
  assert.ok(files.has(`stories/${response.data.record.id}/story.json`));
  const updatedCollections = JSON.parse(files.get('data/collections.json')).collections;
  assert.equal(updatedCollections.find(collection => collection.id === collectionId).parts[0].storyId, response.data.record.id);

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

test('story view counts are optional without Upstash and global when configured', async () => {
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
  let response = await request('POST', { action: 'viewStory', id: 'manual-story' });
  assert.equal(response.status, 503);

  process.env.UPSTASH_REDIS_REST_URL = 'https://upstash.test';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  response = await request('POST', { action: 'viewStory', id: 'manual-story' });
  assert.equal(response.status, 200);
  assert.equal(response.data.views, 1);
  response = await request('GET');
  assert.equal(response.data.viewsAvailable, true);
  assert.equal(response.data.storyViews['manual-story'], 1);
  upstashUnavailable = true;
  response = await request('GET');
  assert.equal(response.status, 200);
  assert.equal(response.data.viewsAvailable, false);
  assert.equal(response.data.stories.length, 1);
  upstashUnavailable = false;
  delete process.env.UPSTASH_REDIS_REST_URL;
  delete process.env.UPSTASH_REDIS_REST_TOKEN;
});

test('Mushaf bulk publishing requires developer authentication and a complete data package', async () => {
  let response = await request('POST', { action: 'publishMushaf', files: {} });
  assert.equal(response.status, 401);
  response = await request('POST', { action: 'publishMushaf', password: 'test-password', files: {} });
  assert.equal(response.status, 400);
});

test('Mushaf package is validated and published in one GitHub commit', async () => {
  const surahs = Array.from({ length: 114 }, (_, index) => ({
    number: index + 1,
    name: `سورة ${index + 1}`,
    verses: 1,
    startPage: 1,
    endPage: 604
  }));
  const files = {
    'index.json': JSON.stringify({ pageCount: 604, surahs }),
    'credits.json': JSON.stringify({
      text: { source: 'Tanzil', license: 'CC BY 3.0', url: 'https://tanzil.net' },
      layout: {
        source: 'QUL',
        license: 'documented',
        licenseUrl: 'https://qul.tarteel.ai/license',
        url: 'https://qul.tarteel.ai'
      },
      font: { source: 'Amiri Quran', license: 'SIL OFL 1.1', url: 'https://github.com/alif-type/amiri' },
      audio: { source: 'EveryAyah.com', license: 'CC BY-NC 2.5 Canada', url: 'https://everyayah.com' }
    }),
    'fonts/AmiriQuran.woff2': { base64: 'AA==' }
  };
  for (let page = 1; page <= 604; page++) {
    files[`pages/${String(page).padStart(3, '0')}.json`] = JSON.stringify({
      pageNumber: page,
      fontSize: 24,
      lines: Array.from({ length: 15 }, (_, index) => ({
        lineNumber: index + 1,
        words: [{ text: 'كلمة', surah: 1, ayah: 1, word: 1 }]
      }))
    });
  }
  const previousCommitCount = mushafCommitCount;
  const response = await request('POST', { action: 'publishMushaf', password: 'test-password', files });
  assert.equal(response.status, 200);
  assert.equal(response.data.files, 607);
  assert.equal(mushafCommitCount, previousCommitCount + 1);
  assert.equal(mushafTreeEntryCount, 607);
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
  assert.match(html, /data-question-flip/);
  assert.match(html, /questionLayout/);
  assert.match(html, /id="mushaf"/);
  assert.match(html, /id="mushafBulkInput"/);
});

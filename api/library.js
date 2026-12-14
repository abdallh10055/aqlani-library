const { randomUUID, timingSafeEqual } = require('node:crypto');

const REPOSITORY = 'abdallh10055/aqlani-library';
const BRANCH = 'master';
const API_ROOT = 'https://api.github.com';
const RAW_ROOT = `https://raw.githubusercontent.com/${REPOSITORY}/${BRANCH}`;
const MAX_COVER_BYTES = 1.5 * 1024 * 1024;
const MAX_STORY_BYTES = 2 * 1024 * 1024;
const COVER_TYPES = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif'
};

function jsonResponse(res, status, value, cacheControl = 'no-store') {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cacheControl);
  res.end(JSON.stringify(value));
}

function parseBody(body) {
  if (typeof body === 'string') return JSON.parse(body);
  return body || {};
}

function authorized(password) {
  const expected = process.env.UPLOAD_PASSWORD;
  if (!expected || typeof password !== 'string') return false;
  const given = Buffer.from(password);
  const configured = Buffer.from(expected);
  return given.length === configured.length && timingSafeEqual(given, configured);
}

function githubHeaders() {
  if (!process.env.GITHUB_TOKEN) throw new Error('GitHub storage is not configured');
  return {
    Authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

async function getRepoFile(path) {
  const response = await fetch(`${API_ROOT}/repos/${REPOSITORY}/contents/${path}?ref=${BRANCH}`, {
    headers: githubHeaders()
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub read failed (${response.status})`);
  const file = await response.json();
  let contentBase64 = file.content ? file.content.replace(/\s/g, '') : '';
  let text = contentBase64 ? Buffer.from(contentBase64, 'base64').toString('utf8') : '';
  if (!contentBase64 && file.download_url) {
    const raw = await fetch(`${file.download_url}?t=${Date.now()}`, { cache: 'no-store' });
    if (!raw.ok) throw new Error(`GitHub raw read failed (${raw.status})`);
    const bytes = Buffer.from(await raw.arrayBuffer());
    contentBase64 = bytes.toString('base64');
    text = bytes.toString('utf8');
  }
  return { sha: file.sha, text, contentBase64 };
}

async function writeRepoFile(path, text, message, sha) {
  const response = await fetch(`${API_ROOT}/repos/${REPOSITORY}/contents/${path}`, {
    method: 'PUT',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      content: Buffer.from(text).toString('base64'),
      branch: BRANCH,
      ...(sha ? { sha } : {})
    })
  });
  if (!response.ok) throw new Error(`GitHub write failed (${response.status})`);
}

async function writeRepoFileBase64(path, content, message) {
  const response = await fetch(`${API_ROOT}/repos/${REPOSITORY}/contents/${path}`, {
    method: 'PUT',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, content, branch: BRANCH })
  });
  if (!response.ok) throw new Error(`GitHub write failed (${response.status})`);
}

async function deleteRepoFile(path, message) {
  const current = await getRepoFile(path);
  if (!current) return;
  const response = await fetch(`${API_ROOT}/repos/${REPOSITORY}/contents/${path}`, {
    method: 'DELETE',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, sha: current.sha, branch: BRANCH })
  });
  if (!response.ok && response.status !== 404) throw new Error(`GitHub delete failed (${response.status})`);
}

async function mutateJsonFile(path, message, update) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const current = await getRepoFile(path);
    const data = current ? JSON.parse(current.text) : {};
    const next = update(data);
    const response = await fetch(`${API_ROOT}/repos/${REPOSITORY}/contents/${path}`, {
      method: 'PUT',
      headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        content: Buffer.from(`${JSON.stringify(next, null, 2)}\n`).toString('base64'),
        branch: BRANCH,
        ...(current ? { sha: current.sha } : {})
      })
    });
    if (response.ok) return next;
    if (response.status !== 409 && response.status !== 422) {
      throw new Error(`GitHub write failed (${response.status})`);
    }
  }
  throw new Error('Could not save due to simultaneous updates; please retry');
}

async function getRepoJson(path, fallback) {
  const file = await getRepoFile(path);
  return file ? JSON.parse(file.text) : fallback;
}

function storyRecord(name, title, story, id, cover) {
  return {
    id,
    title,
    titleAr: story.titleAr || title,
    author: story.author || name,
    lang: story.lang || 'en',
    type: story.type || 'prose',
    kind: story.kind || (story.chapters.length > 1 ? 'novel' : 'story'),
    color: story.color || '',
    count: story.chapters.length,
    collection: null,
    uploadedBy: name,
    createdAt: new Date().toISOString(),
    cover
  };
}

function validateStory(body) {
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
  const story = body.story;
  if (!name || !title || !story || !Array.isArray(story.chapters) || !story.chapters.length) {
    return { error: 'أدخل اسمك وعنوان الرواية وملفاً يحتوي على فصول' };
  }
  const savedStory = {
    ...story,
    title: story.title || title,
    kind: story.kind || (story.chapters.length > 1 ? 'novel' : 'story'),
    lang: story.lang || 'en',
    type: story.type || 'prose'
  };
  const storyText = `${JSON.stringify(savedStory, null, 2)}\n`;
  if (Buffer.byteLength(storyText) > MAX_STORY_BYTES) {
    return { error: 'حجم ملف الرواية أكبر من الحد المسموح', status: 413 };
  }
  let cover = null;
  let coverBase64 = null;
  if (body.cover) {
    const extension = COVER_TYPES[body.cover.type];
    if (!extension || typeof body.cover.base64 !== 'string') {
      return { error: 'غلاف الرواية يجب أن يكون صورة PNG أو JPEG أو WebP أو GIF', status: 400 };
    }
    const bytes = Buffer.from(body.cover.base64, 'base64');
    if (!bytes.length || bytes.length > MAX_COVER_BYTES) {
      return { error: 'حجم صورة الغلاف يجب ألا يتجاوز 1.5 ميجابايت', status: 413 };
    }
    cover = `cover.${extension}`;
    coverBase64 = bytes.toString('base64');
  }
  return { name, title, savedStory, storyText, cover, coverBase64 };
}

async function saveStoryFiles(id, record, storyText, coverBase64, prefix) {
  const path = `${prefix}/${id}`;
  await writeRepoFile(`${path}/story.json`, storyText, `Store story: ${record.title}`);
  if (record.cover) {
    await writeRepoFileBase64(`${path}/${record.cover}`, coverBase64, `Store story cover: ${record.title}`);
  }
}

async function submitStory(body) {
  const validated = validateStory(body);
  if (validated.error) return { status: validated.status || 400, error: validated.error };
  const { name, title, savedStory, storyText, cover, coverBase64 } = validated;
  const record = storyRecord(name, title, savedStory, `${slug(title)}-${randomUUID().slice(0, 8)}`, cover);
  const collection = body.collection;
  if (collection) {
    record.collection = { mode: 'existing', id: typeof collection.id === 'string' ? collection.id : '' };
    if (!record.collection.id) return { status: 400, error: 'اختر قائمة موجودة' };
    const publishedCollections = await getRepoJson('data/collections.json', { collections: [] });
    if (!(publishedCollections.collections || []).some(item => item.id === record.collection.id)) {
      return { status: 400, error: 'القائمة المحددة غير موجودة أو لم تعتمد بعد' };
    }
  }
  await saveStoryFiles(record.id, record, storyText, coverBase64, 'pending');
  await mutateJsonFile('data/pending-uploads.json', `Submit story for review: ${title}`, data => ({
    submissions: [...(data.submissions || []), record]
  }));
  return { status: 201, record };
}

async function submitCollection(body) {
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 1000) : '';
  if (!title || !description || !body.cover) {
    return { status: 400, error: 'أدخل عنوان القائمة ووصفها واختر صورة غلاف' };
  }
  const extension = COVER_TYPES[body.cover.type];
  if (!extension || typeof body.cover.base64 !== 'string') {
    return { status: 400, error: 'الغلاف يجب أن يكون صورة PNG أو JPEG أو WebP أو GIF' };
  }
  const coverBytes = Buffer.from(body.cover.base64, 'base64');
  if (!coverBytes.length || coverBytes.length > MAX_COVER_BYTES) {
    return { status: 413, error: 'حجم صورة الغلاف يجب ألا يتجاوز 1.5 ميجابايت' };
  }
  const id = `${slug(title)}-${randomUUID().slice(0, 8)}`;
  const record = {
    id,
    title,
    titleAr: title,
    description,
    cover: `cover.${extension}`,
    coverType: 'img',
    createdAt: new Date().toISOString()
  };
  const coverPath = `pending/collections/${id}/${record.cover}`;
  await writeRepoFileBase64(coverPath, coverBytes.toString('base64'), `Store pending collection cover: ${title}`);
  await mutateJsonFile('data/pending-collections.json', `Submit collection for review: ${title}`, data => ({
    collections: [...(data.collections || []), record]
  }));
  return { status: 201, collection: record };
}

async function directPublishStory(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  const validated = validateStory(body);
  if (validated.error) return { status: validated.status || 400, error: validated.error };
  const { name, title, savedStory, storyText, cover, coverBase64 } = validated;
  const id = `${slug(title)}-${randomUUID().slice(0, 8)}`;
  const record = storyRecord(name || 'المطور', title, savedStory, id, cover);
  await saveStoryFiles(id, record, storyText, coverBase64, 'stories');
  await mutateJsonFile('data/uploads.json', `Direct publish story: ${title}`, data => ({
    uploads: [...(data.uploads || []), record]
  }));
  await mutateJsonFile('data/contributors.json', 'Record developer publication', data => ({
    contributors: [...(data.contributors || []), {
      name: record.uploadedBy,
      storyId: id,
      title,
      createdAt: record.createdAt,
      source: 'developer'
    }]
  }));
  return { status: 201, record };
}

async function directPublishCollection(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 1000) : '';
  if (!title || !description || !body.cover) {
    return { status: 400, error: 'أدخل عنوان القائمة ووصفها وغلافها' };
  }
  const extension = COVER_TYPES[body.cover.type];
  if (!extension || typeof body.cover.base64 !== 'string') {
    return { status: 400, error: 'غلاف القائمة يجب أن يكون PNG أو JPEG أو WebP أو GIF' };
  }
  const bytes = Buffer.from(body.cover.base64, 'base64');
  if (!bytes.length || bytes.length > MAX_COVER_BYTES) {
    return { status: 413, error: 'حجم صورة الغلاف يجب ألا يتجاوز 1.5 ميجابايت' };
  }
  const id = `${slug(title)}-${randomUUID().slice(0, 8)}`;
  const record = {
    id,
    title,
    titleAr: title,
    description,
    cover: `cover.${extension}`,
    coverType: 'img',
    createdAt: new Date().toISOString(),
    parts: []
  };
  await writeRepoFileBase64(`collections/${id}/${record.cover}`, bytes.toString('base64'), `Publish collection: ${title}`);
  await mutateJsonFile('data/collections.json', `Publish collection directly: ${title}`, data => ({
    collections: [...(data.collections || []), record]
  }));
  return { status: 201, collection: record };
}

function slug(value) {
  return value.toLowerCase().normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'story';
}

async function readLibrary() {
  const [uploadsFile, wishesFile, collectionsFile, storyIndex] = await Promise.all([
    getRepoJson('data/uploads.json', { uploads: [] }),
    getRepoJson('data/wishes.json', { wishes: [] }),
    getRepoJson('data/collections.json', { collections: [] }),
    getRepoJson('stories/index.json', { stories: [] })
  ]);
  const repositoryStories = new Map((storyIndex.stories || []).map(story => [story.id, story]));
  const uploads = (uploadsFile.uploads || []).map(item => ({
    ...item,
    count: item.count || repositoryStories.get(item.id)?.count || 1,
    coverUrl: item.cover
      ? `${RAW_ROOT}/stories/${encodeURIComponent(item.id)}/${encodeURIComponent(item.cover)}`
      : null
  }));
  const publishedStories = new Map(uploads.map(story => [story.id, story]));
  const collections = await Promise.all((collectionsFile.collections || []).map(async collection => ({
    ...collection,
    coverUrl: collection.cover
      ? `${RAW_ROOT}/collections/${encodeURIComponent(collection.id)}/${encodeURIComponent(collection.cover)}`
      : null,
    parts: await Promise.all((collection.parts || []).map(async part => {
      const story = publishedStories.get(part.storyId) || repositoryStories.get(part.storyId);
      if (!story) return part;
      return {
        ...part,
        title: part.title || story.title,
        titleAr: part.titleAr || story.titleAr || story.title,
        author: part.author || story.author || '',
        coverUrl: story.coverUrl || (story.cover
          ? `${RAW_ROOT}/stories/${encodeURIComponent(story.id)}/${encodeURIComponent(story.cover)}`
          : null)
      };
    }))
  })));
  return { stories: uploads, collections, wishes: wishesFile.wishes || [] };
}

async function readPublishedStory(id) {
  if (typeof id !== 'string' || !id || id.length > 120 || /[\\/?#]/.test(id) || id.includes('..')) {
    return { status: 400, error: 'معرّف الرواية غير صالح' };
  }
  const story = await getRepoJson(`stories/${id}/story.json`, null);
  return story ? { status: 200, story } : { status: 404, error: 'الرواية غير موجودة' };
}

async function adminData(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  const [pendingData, pendingCollectionsData, publishedData, repositoryIndex, wishesData, collectionsData] = await Promise.all([
    getRepoJson('data/pending-uploads.json', { submissions: [] }),
    getRepoJson('data/pending-collections.json', { collections: [] }),
    getRepoJson('data/uploads.json', { uploads: [] }),
    getRepoJson('stories/index.json', { stories: [] }),
    getRepoJson('data/wishes.json', { wishes: [] }),
    getRepoJson('data/collections.json', { collections: [] })
  ]);
  const uploadedIds = new Set((publishedData.uploads || []).map(record => record.id));
  return {
    status: 200,
    pending: await Promise.all((pendingData.submissions || []).map(async record => {
      const story = await getRepoJson(`pending/${record.id}/story.json`, null);
      const units = (story?.chapters || []).flatMap(chapter => chapter.units || []);
      return {
        ...record,
        chapterCount: story?.chapters?.length || 0,
        preview: units.slice(0, 3).map(unit => unit.t || (unit.v || []).join(' / ')).filter(Boolean).join('\n')
      };
    })),
    pendingCollections: (pendingCollectionsData.collections || []).map(collection => ({
      ...collection,
      coverUrl: collection.cover
        ? `${RAW_ROOT}/pending/collections/${encodeURIComponent(collection.id)}/${encodeURIComponent(collection.cover)}`
        : null
    })),
    published: [
      ...await Promise.all((publishedData.uploads || []).map(async record => ({
        ...record,
        source: 'published',
        coverUrl: record.cover ? `${RAW_ROOT}/stories/${record.id}/${record.cover}` : null
      }))),
      ...await Promise.all((repositoryIndex.stories || []).filter(record => !uploadedIds.has(record.id)).map(async record => ({
        ...record,
        title: record.titleAr || record.title,
        uploadedBy: record.author || 'إدارة المكتبة',
        source: 'repository',
        coverUrl: record.cover ? `${RAW_ROOT}/stories/${record.id}/${record.cover}` : null
      })))
    ],
    collections: (collectionsData.collections || []).map(collection => ({
      ...collection,
      coverUrl: collection.cover
        ? `${RAW_ROOT}/collections/${encodeURIComponent(collection.id)}/${encodeURIComponent(collection.cover)}`
        : null
    })),
    wishes: wishesData.wishes || []
  };
}

async function approveStory(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  if (typeof body.id !== 'string') return { status: 400, error: 'الرواية غير صالحة' };
  const pending = await getRepoJson('data/pending-uploads.json', { submissions: [] });
  const record = (pending.submissions || []).find(item => item.id === body.id);
  if (!record) return { status: 404, error: 'الرواية المعلّقة غير موجودة' };
  const story = await getRepoJson(`pending/${record.id}/story.json`, null);
  if (!story) return { status: 404, error: 'ملف الرواية غير موجود' };
  const storyText = `${JSON.stringify(story, null, 2)}\n`;
  let coverBase64 = null;
  if (record.cover) {
    const coverFile = await getRepoFile(`pending/${record.id}/${record.cover}`);
    if (!coverFile) return { status: 404, error: 'ملف الغلاف غير موجود' };
    coverBase64 = coverFile.contentBase64;
  }
  await saveStoryFiles(record.id, record, storyText, coverBase64, 'stories');
  await mutateJsonFile('data/uploads.json', `Approve story: ${record.title}`, data => ({
    uploads: [...(data.uploads || []), record]
  }));
  if (record.collection?.mode === 'existing') {
    await mutateJsonFile('data/collections.json', `Add story to collection: ${record.title}`, data => {
      const collections = [...(data.collections || [])];
      const collection = collections.find(item => item.id === record.collection.id);
      if (collection) {
        collection.parts = [...(collection.parts || []), {
          id: record.id,
          storyId: record.id,
          title: record.title,
          titleAr: record.titleAr,
          author: record.uploadedBy
        }];
      }
      return { collections };
    });
  }
  await mutateJsonFile('data/contributors.json', 'Record approved contributor', data => ({
    contributors: [...(data.contributors || []), {
      name: record.uploadedBy,
      storyId: record.id,
      title: record.title,
      createdAt: record.createdAt
    }]
  }));
  await mutateJsonFile('data/pending-uploads.json', `Remove approved submission: ${record.title}`, data => ({
    submissions: (data.submissions || []).filter(item => item.id !== record.id)
  }));
  await deleteRepoFile(`pending/${record.id}/story.json`, `Remove reviewed story: ${record.title}`);
  if (record.cover) await deleteRepoFile(`pending/${record.id}/${record.cover}`, `Remove reviewed cover: ${record.title}`);
  return { status: 200, ok: true };
}

async function approveCollection(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  if (typeof body.id !== 'string') return { status: 400, error: 'القائمة غير صالحة' };
  const pending = await getRepoJson('data/pending-collections.json', { collections: [] });
  const record = (pending.collections || []).find(item => item.id === body.id);
  if (!record) return { status: 404, error: 'القائمة المعلقة غير موجودة' };
  const sourcePath = `pending/collections/${record.id}/${record.cover}`;
  const coverFile = await getRepoFile(sourcePath);
  if (!coverFile) return { status: 404, error: 'ملف غلاف القائمة غير موجود' };
  await writeRepoFileBase64(
    `collections/${record.id}/${record.cover}`,
    coverFile.contentBase64,
    `Approve collection: ${record.title}`
  );
  await mutateJsonFile('data/collections.json', `Publish collection: ${record.title}`, data => ({
    collections: [...(data.collections || []), record]
  }));
  await mutateJsonFile('data/pending-collections.json', `Remove approved collection: ${record.title}`, data => ({
    collections: (data.collections || []).filter(item => item.id !== record.id)
  }));
  await deleteRepoFile(sourcePath, `Remove pending collection cover: ${record.title}`);
  return { status: 200, ok: true };
}

async function removeCollection(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  if (typeof body.id !== 'string' || !['pending', 'published'].includes(body.state)) {
    return { status: 400, error: 'القائمة غير صالحة' };
  }
  const isPending = body.state === 'pending';
  const file = isPending ? 'data/pending-collections.json' : 'data/collections.json';
  const current = await getRepoJson(file, { collections: [] });
  const record = (current.collections || []).find(item => item.id === body.id);
  if (!record) return { status: 404, error: 'القائمة غير موجودة' };
  await mutateJsonFile(file, `Delete collection: ${record.title}`, data => ({
    collections: (data.collections || []).filter(item => item.id !== record.id)
  }));
  if (record.cover) {
    const prefix = isPending ? 'pending/collections' : 'collections';
    await deleteRepoFile(`${prefix}/${record.id}/${record.cover}`, `Delete collection cover: ${record.title}`);
  }
  return { status: 200, ok: true };
}

async function updateCollection(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  if (typeof body.id !== 'string') return { status: 400, error: 'القائمة غير صالحة' };
  const current = await getRepoJson('data/collections.json', { collections: [] });
  const record = (current.collections || []).find(item => item.id === body.id);
  if (!record) return { status: 404, error: 'القائمة غير موجودة' };
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : record.title;
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 1000) : (record.description || '');
  let cover = record.cover;
  if (body.removeCover) {
    if (cover) await deleteRepoFile(`collections/${record.id}/${cover}`, `Remove collection cover: ${record.title}`);
    cover = null;
  } else if (body.cover) {
    const extension = COVER_TYPES[body.cover.type];
    if (!extension || typeof body.cover.base64 !== 'string') return { status: 400, error: 'غلاف القائمة غير صالح' };
    const bytes = Buffer.from(body.cover.base64, 'base64');
    if (!bytes.length || bytes.length > MAX_COVER_BYTES) return { status: 413, error: 'حجم الغلاف أكبر من الحد المسموح' };
    if (cover) await deleteRepoFile(`collections/${record.id}/${cover}`, `Replace collection cover: ${record.title}`);
    cover = `cover.${extension}`;
    await writeRepoFileBase64(`collections/${record.id}/${cover}`, bytes.toString('base64'), `Update collection cover: ${title}`);
  }
  await mutateJsonFile('data/collections.json', `Update collection: ${title}`, data => ({
    collections: (data.collections || []).map(item => item.id === body.id
      ? { ...item, title, titleAr: title, description, cover: cover || undefined }
      : item)
  }));
  return { status: 200, ok: true };
}

async function removeStory(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  if (typeof body.id !== 'string' || !['pending', 'published', 'repository'].includes(body.state)) {
    return { status: 400, error: 'الرواية غير صالحة' };
  }
  const pendingPath = 'data/pending-uploads.json';
  const publishedPath = 'data/uploads.json';
  const file = body.state === 'pending' ? pendingPath : body.state === 'published' ? publishedPath : 'stories/index.json';
  const prop = body.state === 'pending' ? 'submissions' : body.state === 'published' ? 'uploads' : 'stories';
  const current = await getRepoJson(file, { [prop]: [] });
  const record = (current[prop] || []).find(item => item.id === body.id);
  if (!record) return { status: 404, error: 'الرواية غير موجودة' };
  await mutateJsonFile(file, `Delete story: ${record.title}`, data => ({
    [prop]: (data[prop] || []).filter(item => item.id !== record.id)
  }));
  const prefix = body.state === 'pending' ? 'pending' : 'stories';
  await deleteRepoFile(`${prefix}/${record.id}/story.json`, `Delete story: ${record.title}`);
  if (record.cover) await deleteRepoFile(`${prefix}/${record.id}/${record.cover}`, `Delete story cover: ${record.title}`);
  if (body.state === 'published') {
    await mutateJsonFile('data/contributors.json', `Remove contributor record: ${record.title}`, data => ({
      contributors: (data.contributors || []).filter(item => item.storyId !== record.id)
    }));
    await mutateJsonFile('data/collections.json', `Remove story from collections: ${record.title}`, data => ({
      collections: (data.collections || []).map(collection => ({
        ...collection,
        parts: (collection.parts || []).filter(part => part.storyId !== record.id)
      }))
    }));
  }
  return { status: 200, ok: true };
}

async function updateStory(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  if (typeof body.id !== 'string') return { status: 400, error: 'الرواية غير صالحة' };
  const uploads = await getRepoJson('data/uploads.json', { uploads: [] });
  const record = (uploads.uploads || []).find(item => item.id === body.id);
  if (!record) return { status: 404, error: 'الرواية المنشورة غير موجودة' };
  const storyFile = await getRepoFile(`stories/${record.id}/story.json`);
  if (!storyFile) return { status: 404, error: 'ملف الرواية غير موجود' };
  const storyData = JSON.parse(storyFile.text);
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : (record.titleAr || record.title);
  const description = typeof body.description === 'string' ? body.description.trim().slice(0, 1000) : (storyData.description || '');
  const story = {
    ...storyData,
    title,
    titleAr: title,
    description,
    ...(typeof body.author === 'string' ? { author: body.author.trim().slice(0, 80) } : {})
  };
  let cover = record.cover;
  if (body.removeCover) {
    if (cover) await deleteRepoFile(`stories/${record.id}/${cover}`, `Remove story cover: ${record.title}`);
    cover = null;
  } else if (body.cover) {
    const extension = COVER_TYPES[body.cover.type];
    if (!extension || typeof body.cover.base64 !== 'string') return { status: 400, error: 'غلاف الرواية غير صالح' };
    const bytes = Buffer.from(body.cover.base64, 'base64');
    if (!bytes.length || bytes.length > MAX_COVER_BYTES) return { status: 413, error: 'حجم الغلاف أكبر من الحد المسموح' };
    if (cover) await deleteRepoFile(`stories/${record.id}/${cover}`, `Replace story cover: ${record.title}`);
    cover = `cover.${extension}`;
    await writeRepoFileBase64(`stories/${record.id}/${cover}`, bytes.toString('base64'), `Update story cover: ${title}`);
  }
  await writeRepoFile(`stories/${record.id}/story.json`, `${JSON.stringify(story, null, 2)}\n`, `Update story: ${title}`, storyFile.sha);
  await mutateJsonFile('data/uploads.json', `Update published story: ${title}`, data => ({
    uploads: (data.uploads || []).map(item => item.id === body.id
      ? { ...item, title, titleAr: title, description, cover: cover || undefined, author: story.author || item.author }
      : item)
  }));
  return { status: 200, ok: true };
}

async function addWish(body) {
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
  if (!name || !title) return { status: 400, error: 'اكتب اسمك والموضوع المطلوب' };
  const wish = { id: randomUUID(), name, title, status: 'pending', createdAt: new Date().toISOString() };
  await mutateJsonFile('data/wishes.json', 'Add library wish', data => ({
    wishes: [...(data.wishes || []), wish]
  }));
  return { status: 201, wish };
}

async function updateWish(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  if (typeof body.id !== 'string') return { status: 400, error: 'الرغبة غير صالحة' };
  let found = false;
  await mutateJsonFile('data/wishes.json', 'Update library wish status', data => ({
    wishes: (data.wishes || []).map(wish => {
      if (wish.id !== body.id) return wish;
      found = true;
      return { ...wish, status: body.status === 'implemented' ? 'implemented' : 'pending' };
    })
  }));
  if (!found) return { status: 404, error: 'الرغبة غير موجودة' };
  return { status: 200, ok: true };
}

module.exports = async function handler(req, res) {
  try {
    if (req.method === 'GET' && req.query?.action === 'docs') {
      return jsonResponse(res, 200, {
        name: 'Aqlani Library API',
        baseUrl: '/api/library',
        authentication: 'Password in JSON body or Authorization: Bearer <UPLOAD_PASSWORD>',
        public: {
          'GET /api/library': 'Published stories, collections, and wishes',
          'POST /api/library {action:"wish",name,title}': 'Submit a wish',
          'POST /api/library {action:"submitStory",name,title,story,cover?,collection?}': 'Submit a story for moderation',
          'POST /api/library {action:"submitCollection",title,description,cover}': 'Submit a playlist for moderation'
        },
        developer: [
          'adminLogin', 'adminData', 'approveStory', 'approveCollection',
          'directPublishStory', 'directPublishCollection', 'updateStory',
          'updateCollection', 'removeStory', 'removeCollection', 'updateWish'
        ],
        mcp: '/api/mcp',
        example: 'curl -H "Content-Type: application/json" -d \'{"action":"adminData","password":"..."}\' /api/library'
      });
    }
    if (req.method === 'GET') {
      if (req.query?.story) {
        const { status, ...payload } = await readPublishedStory(req.query.story);
        return jsonResponse(res, status, payload, 'public, max-age=30, stale-while-revalidate=60');
      }
      return jsonResponse(res, 200, await readLibrary(), 'public, max-age=60, stale-while-revalidate=300');
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return jsonResponse(res, 405, { error: 'Method not allowed' });
    }
    const body = parseBody(req.body);
    if (!body.password) {
      const authorization = req.headers?.authorization || '';
      if (authorization.startsWith('Bearer ')) body.password = authorization.slice(7);
    }
    let result;
    if (body.action === 'adminLogin') {
      result = authorized(body.password)
        ? { status: 200, ok: true }
        : { status: 401, error: 'كلمة السر غير صحيحة' };
    } else if (body.action === 'adminData') result = await adminData(body);
    else if (body.action === 'submitStory') result = await submitStory(body);
    else if (body.action === 'submitCollection') result = await submitCollection(body);
    else if (body.action === 'directPublishStory') result = await directPublishStory(body);
    else if (body.action === 'directPublishCollection') result = await directPublishCollection(body);
    else if (body.action === 'approveStory') result = await approveStory(body);
    else if (body.action === 'approveCollection') result = await approveCollection(body);
    else if (body.action === 'removeCollection') result = await removeCollection(body);
    else if (body.action === 'updateCollection') result = await updateCollection(body);
    else if (body.action === 'removeStory') result = await removeStory(body);
    else if (body.action === 'updateStory') result = await updateStory(body);
    else if (body.action === 'wish') result = await addWish(body);
    else if (body.action === 'updateWish') result = await updateWish(body);
    else return jsonResponse(res, 400, { error: 'طلب غير صالح' });
    const { status, ...payload } = result;
    return jsonResponse(res, status, payload);
  } catch (error) {
    console.error('Library API error:', error.message);
    return jsonResponse(res, 500, { error: 'تعذر حفظ البيانات على GitHub. تحقق من إعدادات التخزين وحاول مجدداً.' });
  }
};

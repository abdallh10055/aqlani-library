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

function upstashConfigured() {
  return Boolean(process.env.UPSTASH_REDIS_REST_URL && process.env.UPSTASH_REDIS_REST_TOKEN);
}

async function redisCommand(...command) {
  if (!upstashConfigured()) return null;
  const response = await fetch(process.env.UPSTASH_REDIS_REST_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.UPSTASH_REDIS_REST_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(command)
  });
  if (!response.ok) throw new Error(`Upstash request failed (${response.status})`);
  const result = await response.json();
  if (result.error) throw new Error(`Upstash request failed: ${result.error}`);
  return result.result;
}

async function readStoryViews() {
  if (!upstashConfigured()) return { available: false, views: {} };
  const values = await redisCommand('ZREVRANGE', 'aqlani:story-views', '0', '-1', 'WITHSCORES');
  const views = {};
  for (let index = 0; index < (values || []).length; index += 2) {
    views[values[index]] = Number(values[index + 1]) || 0;
  }
  return { available: true, views };
}

async function recordStoryView(body) {
  if (!upstashConfigured()) return { status: 503, error: 'عداد المشاهدات غير مفعّل؛ أضف إعدادات Upstash إلى Vercel' };
  const id = typeof body.id === 'string' ? body.id : '';
  if (!id || id.length > 120 || !/^[\p{L}\p{N}-]+$/u.test(id)) {
    return { status: 400, error: 'معرّف الرواية غير صالح' };
  }
  const views = await redisCommand('ZINCRBY', 'aqlani:story-views', '1', id);
  return { status: 200, views: Number(views) || 0 };
}

function validateMushafFiles(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) {
    return { error: 'اختر مجلد المصحف الذي يحتوي على index.json ومجلد pages' };
  }
  const entries = Object.entries(files);
  if (entries.length < 607 || entries.length > 5000) {
    return { error: 'يجب أن يحتوي المجلد على فهرس المصحف وملفات صفحاته الـ604' };
  }
  let totalBytes = 0;
  const paths = new Set();
  for (const [path, content] of entries) {
    const textContent = typeof content === 'string';
    const fontContent = path === 'fonts/AmiriQuran.woff2'
      && content && typeof content === 'object'
      && typeof content.base64 === 'string'
      && /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(content.base64);
    if (!/^(index\.json|credits\.json|pages\/\d{3}\.json|words\/[\p{L}\p{N}:-]+\.json|fonts\/AmiriQuran\.woff2)$/u.test(path)
      || (!textContent && !fontContent) || path.includes('..')) {
      return { error: `مسار ملف المصحف غير صالح: ${path}` };
    }
    if (paths.has(path)) return { error: `الملف مكرر: ${path}` };
    paths.add(path);
    totalBytes += textContent ? Buffer.byteLength(content) : Buffer.from(content.base64, 'base64').length;
    if (totalBytes > 3.5 * 1024 * 1024) return { error: 'حجم حزمة المصحف يتجاوز الحد المسموح (3.5 ميجابايت)' };
    if (path.endsWith('.json') && textContent) {
      try {
        JSON.parse(content);
      } catch {
        return { error: `ملف JSON غير صالح: ${path}` };
      }
    }
  }
  if (!paths.has('index.json') || !paths.has('credits.json') || !paths.has('fonts/AmiriQuran.woff2')) {
    return { error: 'يجب أن يحتوي المجلد على index.json وcredits.json وخط AmiriQuran.woff2' };
  }
  if (Buffer.byteLength(files['index.json']) > 20 * 1024) return { error: 'فهرس المصحف يجب ألا يتجاوز 20 كيلوبايت' };
  for (let page = 1; page <= 604; page++) {
    if (!paths.has(`pages/${String(page).padStart(3, '0')}.json`)) {
      return { error: `ملف الصفحة ${page} غير موجود` };
    }
  }
  const index = JSON.parse(files['index.json']);
  const credits = JSON.parse(files['credits.json']);
  if (!credits || typeof credits !== 'object' || Array.isArray(credits)
    || !/tanzil/i.test(credits.text?.source || '') || !/cc by 3\.0/i.test(credits.text?.license || '')
    || !/^https:\/\/.+/i.test(credits.text?.url || '')
    || !/qul|quranic universal library/i.test(credits.layout?.source || '')
    || !credits.layout?.license || !/^https:\/\/.+/i.test(credits.layout?.licenseUrl || '')
    || !/^https:\/\/.+/i.test(credits.layout?.url || '')
    || !/amiri quran/i.test(credits.font?.source || '') || !/sil ofl 1\.1/i.test(credits.font?.license || '')
    || !/^https:\/\/.+/i.test(credits.font?.url || '')
    || !/everyayah/i.test(credits.audio?.source || '') || !/cc by-nc 2\.5 canada/i.test(credits.audio?.license || '')
    || !/^https:\/\/.+/i.test(credits.audio?.url || '')) {
    return { error: 'وثّق Tanzil CC BY 3.0 وQUL وخط Amiri Quran SIL OFL 1.1 وEveryAyah CC BY-NC 2.5 Canada وروابط مصادرها في credits.json' };
  }
  if (!index || typeof index !== 'object' || Array.isArray(index)
    || index.pageCount !== 604 || !Array.isArray(index.surahs) || index.surahs.length !== 114
    || index.surahs.some((surah, position) => !surah || typeof surah !== 'object'
      || surah.number !== position + 1 || !surah.name || !Number.isInteger(surah.verses)
      || !Number.isInteger(surah.startPage) || !Number.isInteger(surah.endPage)
      || surah.startPage < 1 || surah.endPage > 604 || surah.endPage < surah.startPage)) {
    return { error: 'الفهرس يجب أن يحتوي على السور الـ114 وأرقام صفحاتها الصحيحة' };
  }
  for (let page = 1; page <= 604; page++) {
    const pagePath = `pages/${String(page).padStart(3, '0')}.json`;
    const pageText = files[pagePath];
    if (Buffer.byteLength(pageText) > 15 * 1024) return { error: `ملف الصفحة ${page} يتجاوز 15 كيلوبايت` };
    const data = JSON.parse(pageText);
    if (!data || typeof data !== 'object' || Array.isArray(data)
      || data.pageNumber !== page || !Number.isFinite(data.fontSize) || data.fontSize < 12
      || data.fontSize > 48 || !Array.isArray(data.lines) || !data.lines.length
      || data.lines.length !== 15 || data.lines.some((line, index) => !line || typeof line !== 'object'
        || line.lineNumber !== index + 1 || !Array.isArray(line.words) || line.words.some(word => !word || typeof word !== 'object'
          || typeof word.text !== 'string' || !word.text
          || !Number.isInteger(word.surah) || !Number.isInteger(word.ayah) || !Number.isInteger(word.word)))) {
      return { error: `بيانات الصفحة ${page} لا تطابق تنسيق المصحف المطلوب` };
    }
  }
  return { entries, totalBytes };
}

async function publishMushaf(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  const validated = validateMushafFiles(body.files);
  if (validated.error) return { status: 400, error: validated.error };

  const refResponse = await fetch(`${API_ROOT}/repos/${REPOSITORY}/git/ref/heads/${BRANCH}`, {
    headers: githubHeaders()
  });
  if (!refResponse.ok) throw new Error(`GitHub branch lookup failed (${refResponse.status})`);
  const ref = await refResponse.json();
  const parentResponse = await fetch(`${API_ROOT}/repos/${REPOSITORY}/git/commits/${ref.object.sha}`, {
    headers: githubHeaders()
  });
  if (!parentResponse.ok) throw new Error(`GitHub parent commit lookup failed (${parentResponse.status})`);
  const parent = await parentResponse.json();
  const treeResponse = await fetch(`${API_ROOT}/repos/${REPOSITORY}/git/trees/${parent.tree.sha}?recursive=1`, {
    headers: githubHeaders()
  });
  if (!treeResponse.ok) throw new Error(`GitHub tree lookup failed (${treeResponse.status})`);
  const existingTree = await treeResponse.json();
  const supplied = new Set(validated.entries.map(([path]) => `mushaf/${path}`));
  const version = Date.now().toString();
  const entries = validated.entries.map(([path, content]) => path === 'index.json'
    ? [path, JSON.stringify({ ...JSON.parse(content), version })]
    : [path, content]);
  const tree = await Promise.all(entries.map(async ([path, content]) => {
    if (typeof content === 'string') {
      return { path: `mushaf/${path}`, mode: '100644', type: 'blob', content };
    }
    const blobResponse = await fetch(`${API_ROOT}/repos/${REPOSITORY}/git/blobs`, {
      method: 'POST',
      headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: content.base64, encoding: 'base64' })
    });
    if (!blobResponse.ok) throw new Error(`GitHub font upload failed (${blobResponse.status})`);
    const blob = await blobResponse.json();
    return { path: `mushaf/${path}`, mode: '100644', type: 'blob', sha: blob.sha };
  }));
  for (const item of existingTree.tree || []) {
    if (item.path.startsWith('mushaf/') && !supplied.has(item.path)) {
      tree.push({ path: item.path, mode: item.mode, type: item.type, sha: null });
    }
  }
  const createTree = await fetch(`${API_ROOT}/repos/${REPOSITORY}/git/trees`, {
    method: 'POST',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ base_tree: parent.tree.sha, tree })
  });
  if (!createTree.ok) throw new Error(`GitHub tree creation failed (${createTree.status})`);
  const createdTree = await createTree.json();
  const createCommit = await fetch(`${API_ROOT}/repos/${REPOSITORY}/git/commits`, {
    method: 'POST',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: 'Publish Mushaf content and page layouts',
      tree: createdTree.sha,
      parents: [ref.object.sha]
    })
  });
  if (!createCommit.ok) throw new Error(`GitHub commit creation failed (${createCommit.status})`);
  const commit = await createCommit.json();
  const updateRef = await fetch(`${API_ROOT}/repos/${REPOSITORY}/git/refs/heads/${BRANCH}`, {
    method: 'PATCH',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ sha: commit.sha, force: false })
  });
  if (!updateRef.ok) throw new Error(`GitHub branch update failed (${updateRef.status})`);
  return { status: 200, ok: true, files: validated.entries.length, bytes: validated.totalBytes, version };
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
  if (body.password) {
    if (!authorized(body.password)) return { status: 401, error: 'كلمة مرور المطور غير صحيحة' };
    return { ...await directPublishStory(body), publishedImmediately: true };
  }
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
  const collectionId = body.collection?.id;
  if (collectionId) {
    const data = await getRepoJson('data/collections.json', { collections: [] });
    if (!(data.collections || []).some(item => item.id === collectionId)) {
      return { status: 400, error: 'القائمة المحددة غير موجودة أو لم تعتمد بعد' };
    }
  }
  const id = `${slug(title)}-${randomUUID().slice(0, 8)}`;
  const record = storyRecord(name || 'المطور', title, savedStory, id, cover);
  await saveStoryFiles(id, record, storyText, coverBase64, 'stories');
  await mutateJsonFile('data/uploads.json', `Direct publish story: ${title}`, data => ({
    uploads: [...(data.uploads || []), record]
  }));
  if (collectionId) {
    await mutateJsonFile('data/collections.json', `Add developer story to collection: ${title}`, data => ({
      collections: (data.collections || []).map(collection => collection.id === collectionId
        ? { ...collection, parts: [...(collection.parts || []), { id, storyId: id, title, titleAr: record.titleAr, author: record.author }] }
        : collection)
    }));
  }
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
  const viewsPromise = readStoryViews().catch(error => {
    console.error('Story views are unavailable:', error.message);
    return { available: false, views: {} };
  });
  const [uploadsFile, wishesFile, collectionsFile, storyIndex, viewData] = await Promise.all([
    getRepoJson('data/uploads.json', { uploads: [] }),
    getRepoJson('data/wishes.json', { wishes: [] }),
    getRepoJson('data/collections.json', { collections: [] }),
    getRepoJson('stories/index.json', { stories: [] }),
    viewsPromise
  ]);
  const repositoryStories = new Map((storyIndex.stories || []).map(story => [story.id, story]));
  const uploads = (uploadsFile.uploads || []).map(item => ({
    ...item,
    count: item.count || repositoryStories.get(item.id)?.count || 1,
    views: viewData.views[item.id] || 0,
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
  return {
    stories: uploads,
    collections,
    wishes: wishesFile.wishes || [],
    viewsAvailable: viewData.available,
    storyViews: viewData.views
  };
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
          'POST /api/library {action:"submitStory",name,title,story,cover?,collection?,password?}': 'Submit a story for moderation; a valid developer password publishes it immediately',
          'POST /api/library {action:"viewStory",id}': 'Increment a story view count in Upstash Redis',
          'POST /api/library {action:"submitCollection",title,description,cover}': 'Submit a playlist for moderation'
        },
        developer: [
          'adminLogin', 'adminData', 'approveStory', 'approveCollection',
          'directPublishStory', 'directPublishCollection', 'updateStory',
          'updateCollection', 'removeStory', 'removeCollection', 'updateWish', 'publishMushaf'
        ],
        viewCountEnvironment: ['UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'],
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
    else if (body.action === 'viewStory') result = await recordStoryView(body);
    else if (body.action === 'publishMushaf') result = await publishMushaf(body);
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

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

function jsonResponse(res, status, value) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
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
  let text = file.content ? Buffer.from(file.content, 'base64').toString('utf8') : '';
  if (!text && file.download_url) {
    const raw = await fetch(`${file.download_url}?t=${Date.now()}`, { cache: 'no-store' });
    if (!raw.ok) throw new Error(`GitHub raw read failed (${raw.status})`);
    text = await raw.text();
  }
  return { sha: file.sha, text };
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

function slug(value) {
  return value.toLowerCase().normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 60) || 'story';
}

async function readLibrary() {
  const [uploadsFile, wishesFile] = await Promise.all([
    getRepoJson('data/uploads.json', { uploads: [] }),
    getRepoJson('data/wishes.json', { wishes: [] })
  ]);
  const uploads = await Promise.all((uploadsFile.uploads || []).map(async item => {
    const storyFile = await getRepoFile(`stories/${item.id}/story.json`);
    const story = storyFile ? JSON.parse(storyFile.text) : null;
    return story ? {
      ...item,
      data: story,
      coverUrl: item.cover
        ? `${RAW_ROOT}/stories/${encodeURIComponent(item.id)}/${encodeURIComponent(item.cover)}`
        : null
    } : null;
  }));
  return { stories: uploads.filter(Boolean), wishes: wishesFile.wishes || [] };
}

async function uploadStory(body) {
  if (!authorized(body.password)) return { status: 401, error: 'كلمة السر غير صحيحة' };
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
  const story = body.story;
  if (!name || !title || !story || !Array.isArray(story.chapters) || !story.chapters.length) {
    return { status: 400, error: 'أدخل اسمك وعنوان الرواية وملفاً يحتوي على فصول' };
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
    return { status: 413, error: 'حجم ملف الرواية أكبر من الحد المسموح' };
  }
  let cover = null;
  if (body.cover) {
    const extension = COVER_TYPES[body.cover.type];
    if (!extension || typeof body.cover.base64 !== 'string') {
      return { status: 400, error: 'غلاف الرواية يجب أن يكون صورة PNG أو JPEG أو WebP أو GIF' };
    }
    const bytes = Buffer.from(body.cover.base64, 'base64');
    if (!bytes.length || bytes.length > MAX_COVER_BYTES) {
      return { status: 413, error: 'حجم صورة الغلاف يجب ألا يتجاوز 1.5 ميجابايت' };
    }
    cover = `cover.${extension}`;
  }

  const baseId = slug(title);
  const id = `${baseId}-${randomUUID().slice(0, 8)}`;
  await writeRepoFile(`stories/${id}/story.json`, storyText, `Add shared story: ${title}`);
  if (cover) {
    const bytes = Buffer.from(body.cover.base64, 'base64');
    const response = await fetch(`${API_ROOT}/repos/${REPOSITORY}/contents/stories/${id}/${cover}`, {
      method: 'PUT',
      headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: `Add cover for: ${title}`,
        content: bytes.toString('base64'),
        branch: BRANCH
      })
    });
    if (!response.ok) throw new Error(`GitHub cover write failed (${response.status})`);
  }

  const record = {
    id,
    title,
    titleAr: savedStory.titleAr || title,
    author: savedStory.author || name,
    lang: savedStory.lang,
    type: savedStory.type,
    kind: savedStory.kind,
    color: savedStory.color || '',
    uploadedBy: name,
    createdAt: new Date().toISOString(),
    cover
  };
  await mutateJsonFile('data/contributors.json', 'Record story contributor', data => ({
    contributors: [...(data.contributors || []), {
      name,
      storyId: id,
      title,
      createdAt: record.createdAt
    }]
  }));
  await mutateJsonFile('data/uploads.json', `Publish shared story: ${title}`, data => ({
    uploads: [...(data.uploads || []), record]
  }));
  return { status: 201, record };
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
    if (req.method === 'GET') return jsonResponse(res, 200, await readLibrary());
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return jsonResponse(res, 405, { error: 'Method not allowed' });
    }
    const body = parseBody(req.body);
    let result;
    if (body.action === 'upload') result = await uploadStory(body);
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

const TOKEN_CACHE = new Map();
const AUTH_BASE = {
  production: 'https://oauth2.quran.foundation',
  prelive: 'https://prelive-oauth2.quran.foundation'
};
const API_BASE = {
  production: 'https://apis.quran.foundation/content/api/v4',
  prelive: 'https://apis-prelive.quran.foundation/content/api/v4'
};
const RESOURCE_ENDPOINTS = {
  tafsirs: { path: '/resources/tafsirs', scopes: ['content.tafsirs.read'] },
  translations: { path: '/resources/translations', scopes: ['content.translations.read'] },
  recitations: { path: '/resources/recitations', scopes: ['content.audio.read'] },
  wordByWord: { path: '/resources/word_by_word_translations', scopes: ['content.translations.read'] }
};

function respond(res, status, data, cacheControl = 'no-store') {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', cacheControl);
  res.end(JSON.stringify(data));
}

function getEnvironment() {
  const environment = process.env.QF_ENV || 'production';
  return AUTH_BASE[environment] ? environment : null;
}

function getConfigError() {
  if (!process.env.QF_CLIENT_ID || !process.env.QF_CLIENT_SECRET) {
    return 'خدمة المصحف تحتاج بيانات تطبيق Quran Foundation: QF_CLIENT_ID وQF_CLIENT_SECRET في إعدادات Vercel.';
  }
  if (!getEnvironment()) return 'قيمة QF_ENV يجب أن تكون production أو prelive.';
  return null;
}

async function getAccessToken(scopes) {
  const environment = getEnvironment();
  const scope = [...new Set(scopes)].sort().join(' ');
  const cacheKey = `${environment}:${scope}`;
  const cached = TOKEN_CACHE.get(cacheKey);
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.value;

  const credentials = Buffer.from(`${process.env.QF_CLIENT_ID}:${process.env.QF_CLIENT_SECRET}`).toString('base64');
  const response = await fetch(`${AUTH_BASE[environment]}/oauth2/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'AqlaniLibrary/1.0'
    },
    body: new URLSearchParams({ grant_type: 'client_credentials', scope }),
    signal: AbortSignal.timeout(12_000)
  });
  if (!response.ok) throw new Error(`Quran Foundation authentication failed (${response.status})`);
  const data = await response.json();
  if (!data.access_token || !Number.isFinite(data.expires_in)) {
    throw new Error('Quran Foundation returned an invalid access token response');
  }
  TOKEN_CACHE.set(cacheKey, {
    value: data.access_token,
    expiresAt: Date.now() + data.expires_in * 1000
  });
  return data.access_token;
}

async function qfRequest(path, query, scopes) {
  const environment = getEnvironment();
  const token = await getAccessToken(scopes);
  const url = new URL(`${API_BASE[environment]}${path}`);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, {
    headers: {
      'x-auth-token': token,
      'x-client-id': process.env.QF_CLIENT_ID,
      'User-Agent': 'AqlaniLibrary/1.0'
    },
    signal: AbortSignal.timeout(15_000)
  });
  if (!response.ok) throw new Error(`Quran Foundation content request failed (${response.status})`);
  return response.json();
}

function validId(value, maximum = 999999) {
  if (!/^\d{1,6}$/.test(String(value || ''))) return null;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 && id <= maximum ? id : null;
}

async function handler(req, res) {
  if (req.method !== 'GET') return respond(res, 405, { error: 'Method not allowed' });
  const configError = getConfigError();
  if (configError) return respond(res, 503, { error: configError });

  try {
    const query = req.query || {};
    const action = query.action;
    if (action === 'chapters') {
      const data = await qfRequest('/chapters', { language: 'ar' }, ['content.quran.read']);
      return respond(res, 200, data, 'public, max-age=3600, stale-while-revalidate=86400');
    }
    if (action === 'resources') {
      const resource = RESOURCE_ENDPOINTS[query.type];
      if (!resource) return respond(res, 400, { error: 'نوع مورد المصحف غير صالح' });
      const language = /^[a-z]{2,3}$/i.test(query.language || '') ? query.language : 'ar';
      const data = await qfRequest(resource.path, { language }, resource.scopes);
      return respond(res, 200, data, 'public, max-age=3600, stale-while-revalidate=86400');
    }
    if (action === 'verses') {
      const chapter = validId(query.chapter, 114);
      const page = validId(query.page || 1, 10);
      const recitation = query.recitation ? validId(query.recitation) : null;
      const tafsir = query.tafsir ? validId(query.tafsir) : null;
      const translation = query.translation ? validId(query.translation) : null;
      const language = /^[a-z]{2,3}$/i.test(query.language || '') ? query.language : 'ar';
      if (!chapter || !page || (query.recitation && !recitation)
        || (query.tafsir && !tafsir) || (query.translation && !translation)) {
        return respond(res, 400, { error: 'اختيار السورة أو الصفحة أو المورد غير صالح' });
      }
      const scopes = ['content.quran.read', 'content.translations.read'];
      if (tafsir) scopes.push('content.tafsirs.read');
      if (recitation) scopes.push('content.audio.read');
      const data = await qfRequest(`/verses/by_chapter/${chapter}`, {
        language,
        words: true,
        word_fields: 'text_uthmani,verse_key,location',
        fields: 'text_uthmani,text_uthmani_tajweed',
        per_page: 50,
        page,
        ...(tafsir ? { tafsirs: tafsir } : {}),
        ...(translation ? { translations: translation } : {}),
        ...(recitation ? { audio: recitation } : {}),
        ...(tafsir ? { tafsir_fields: 'resource_name,language_name' } : {}),
        ...(translation ? { translation_fields: 'resource_name,language_name' } : {})
      }, scopes);
      return respond(res, 200, data, 'public, max-age=300, stale-while-revalidate=3600');
    }
    return respond(res, 400, { error: 'إجراء المصحف غير معروف' });
  } catch (error) {
    console.error('Mushaf API request failed:', error.message);
    return respond(res, 502, {
      error: 'تعذر تحميل بيانات المصحف من Quran Foundation. تحقق من بيانات التطبيق وصلاحيات Content API ثم أعد المحاولة.'
    });
  }
}

module.exports = handler;

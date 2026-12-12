// يولّد stories/index.json تلقائياً من كل مجلد فيه story.json (الأسماء اللي تبدأ بـ _ أو . بتتجاهل)
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, 'stories'), out = [];
if (!fs.existsSync(root)) fs.mkdirSync(root);
for (const d of fs.readdirSync(root, { withFileTypes: true })) {
  if (!d.isDirectory() || /^[_.]/.test(d.name)) continue;
  const dir = path.join(root, d.name), f = path.join(dir, 'story.json');
  if (!fs.existsSync(f)) { console.warn('skip (no story.json):', d.name); continue; }
  let s; try { s = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { console.warn('bad JSON:', d.name, e.message); continue; }
  if (!Array.isArray(s.chapters) || !s.chapters.length) { console.warn('no chapters:', d.name); continue; }
  const cover = s.cover || fs.readdirSync(dir).find(x => /^cover\.(jpe?g|png|webp|svg|gif|html?)$/i.test(x)) || null;
  out.push({ id: d.name, title: s.title || d.name, titleAr: s.titleAr || '', author: s.author || '', lang: s.lang || 'en',
    type: s.type || 'prose', kind: s.kind || (s.chapters.length > 1 ? 'novel' : 'story'), color: s.color || '', order: s.order ?? 999,
    cover, coverType: cover && /\.html?$/i.test(cover) ? 'html' : 'img', count: s.chapters.length });
}
out.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ stories: out }, null, 1));
console.log('stories/index.json ->', out.length, 'story(ies)');

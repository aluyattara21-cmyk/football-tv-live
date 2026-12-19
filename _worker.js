// Cloudflare Pages "advanced mode" worker: /api/* + statik dosyalar
const J = (o, s = 200, h = {}) => new Response(JSON.stringify(o), {
  status: s, headers: { 'content-type': 'application/json;charset=utf-8', 'cache-control': 'no-store', ...h }
});
const str = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
const num = (v, lo, hi) => { v = parseInt(v, 10); return isNaN(v) ? lo : Math.min(hi, Math.max(lo, v)); };
const url = v => { v = str(v, 500); return /^https?:\/\//i.test(v) ? v : ''; };

async function sha(t) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
}
async function isAdmin(req, env) {
  if (!env.ADMIN_PASSWORD) return false;
  let u = '', p = '';
  try { u = decodeURIComponent(req.headers.get('x-admin-user') || ''); p = decodeURIComponent(req.headers.get('x-admin-pass') || ''); } catch (e) { return false; }
  return (await sha(u + ':' + p)) === (await sha((env.ADMIN_USER || 'admin') + ':' + env.ADMIN_PASSWORD));
}
const DEF = { ad: '', manual: [], overrides: {} };
async function getKV(env, key, def) {
  if (!env.STORE) return def;
  try { const v = await env.STORE.get(key); return v ? JSON.parse(v) : def; } catch (e) { return def; }
}
function clean(b) {
  const out = { ad: str(b.ad, 300), manual: [], overrides: {} };
  (Array.isArray(b.manual) ? b.manual : []).slice(0, 50).forEach(m => {
    if (!m) return;
    const id = str(m.id, 40);
    if (!/^[A-Za-z0-9]{1,40}$/.test(id) || !str(m.teams, 100)) return;
    out.manual.push({ id, teams: str(m.teams, 100), league: str(m.league, 60), stream: url(m.stream),
      type: m.type === 'sub' ? 'sub' : 'free', minute: num(m.minute, 0, 130), h: num(m.h, 0, 99), a: num(m.a, 0, 99), status: str(m.status, 20) });
  });
  const ov = b.overrides && typeof b.overrides === 'object' ? b.overrides : {};
  Object.keys(ov).slice(0, 300).forEach(k => {
    if (!/^a\d{1,12}$/.test(k)) return;
    const o = ov[k] || {};
    out.overrides[k] = { type: o.type === 'sub' ? 'sub' : 'free', stream: url(o.stream), hidden: !!o.hidden };
  });
  return out;
}

async function scores(req, env, ctx) {
  if (!env.API_FOOTBALL_KEY) return J({ fixtures: [], note: 'Skor servisi anahtarı tanımlı değil.' });
  const ttl = parseInt(env.CACHE_SECONDS || '120', 10);
  const cache = caches.default;
  const ck = new Request(new URL('/api/scores', req.url).toString());
  const hit = await cache.match(ck);
  if (hit) return hit;
  let j;
  try {
    const r = await fetch('https://v3.football.api-sports.io/fixtures?live=all', { headers: { 'x-apisports-key': env.API_FOOTBALL_KEY } });
    j = await r.json();
  } catch (e) { return J({ fixtures: [], note: 'Skor servisine ulaşılamadı.' }); }
  const err = j && j.errors && (Array.isArray(j.errors) ? j.errors.length : Object.keys(j.errors).length);
  if (err || !j || !Array.isArray(j.response)) return J({ fixtures: [], note: 'Skor servisi hatası: ' + JSON.stringify(j && j.errors).slice(0, 160) });
  const fixtures = j.response.slice(0, 60).map(f => ({
    id: f.fixture.id, league: (f.league.country ? f.league.country + ' - ' : '') + f.league.name,
    home: f.teams.home.name, away: f.teams.away.name, hg: f.goals.home ?? 0, ag: f.goals.away ?? 0,
    minute: f.fixture.status.elapsed, status: f.fixture.status.short,
    goals: (f.events || []).filter(e => e.type === 'Goal' && e.detail !== 'Missed Penalty')
      .map(e => ({ min: e.time.elapsed, player: (e.player && e.player.name) || '?', team: e.team.name }))
  }));
  const res = J({ fixtures, note: fixtures.length ? '' : 'Şu an canlı maç yok.' }, 200, { 'cache-control': 'public, max-age=' + ttl });
  ctx.waitUntil(cache.put(ck, res.clone()));
  return res;
}

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    const p = u.pathname, post = req.method === 'POST';
    try {
      if (p === '/api/scores') return await scores(req, env, ctx);
      if (p === '/api/config' && req.method === 'GET') return J(await getKV(env, 'config', DEF));
      if (p === '/api/config' && post) {
        if (!(await isAdmin(req, env))) return J({ error: 'yetkisiz' }, 401);
        if (!env.STORE) return J({ error: 'KV bağlantısı (STORE) tanımlı değil' }, 500);
        const c = clean(await req.json());
        await env.STORE.put('config', JSON.stringify(c));
        return J(c);
      }
      if (p === '/api/login' && post) return (await isAdmin(req, env)) ? J({ ok: true }) : J({ ok: false }, 401);
      if (p === '/api/message' && post) {
        if (!env.STORE) return J({ error: 'KV yok' }, 500);
        const b = await req.json();
        const body = str(b.body, 1000), name = str(b.name, 60) || 'Misafir';
        if (!body) return J({ error: 'boş' }, 400);
        const list = await getKV(env, 'messages', []);
        const id = crypto.randomUUID();
        list.push({ id, name, body, reply: '', time: Date.now() });
        await env.STORE.put('messages', JSON.stringify(list.slice(-200)));
        return J({ id });
      }
      if (p === '/api/messages' && req.method === 'GET') {
        if (!(await isAdmin(req, env))) return J({ error: 'yetkisiz' }, 401);
        return J(await getKV(env, 'messages', []));
      }
      if (p === '/api/reply' && post) {
        if (!(await isAdmin(req, env))) return J({ error: 'yetkisiz' }, 401);
        const b = await req.json();
        const list = await getKV(env, 'messages', []);
        const m = list.find(x => x.id === b.id);
        if (m) { m.reply = str(b.reply, 1000); await env.STORE.put('messages', JSON.stringify(list)); }
        return J({ ok: !!m });
      }
      if (p === '/api/replies' && post) {
        const b = await req.json();
        const ids = Array.isArray(b.ids) ? b.ids.slice(0, 50) : [];
        const list = await getKV(env, 'messages', []);
        return J(list.filter(m => ids.includes(m.id) && m.reply).map(m => ({ id: m.id, reply: m.reply })));
      }
    } catch (e) { return J({ error: 'sunucu hatası' }, 500); }
    return J({ error: 'bulunamadı' }, 404);
  }
};

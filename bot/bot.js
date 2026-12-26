// Thememologi bot. Runs on GitHub several times a day: reads Telegram replies, sends previews of new memes,
// posts the next approved meme when a slot is open, and sends a weekly report.
// queue.json = the memes. state.json = what happened to each one (saved back to this repository).
// The logs are public: never print keys, chat ids or raw web addresses that contain them.
const fs = require('fs'), path = require('path'), { execFileSync } = require('child_process');
const e = process.env, root = path.join(__dirname, '..');
const IG = (e.IG_HOST || 'https://graph.facebook.com') + '/v25.0', TG = e.TG_HOST || 'https://api.telegram.org';
const NOW = () => e.TEST_NOW ? Number(e.TEST_NOW) : Date.now();
const sleep = s => new Promise(r => setTimeout(r, e.TEST_NOW ? 1 : s * 1000));
const statePath = path.join(root, 'state.json');
const queue = JSON.parse(fs.readFileSync(path.join(root, 'queue.json'), 'utf8'));
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const st = day => state.memes[day];

// ---------- helpers ----------
async function http(url, { method = 'GET', body, token, tries = 5 } = {}) {
  for (let n = 1; ; n++) {
    let err;
    try {
      const r = await fetch(url, { method, signal: AbortSignal.timeout(60000), headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
      const j = await r.json().catch(() => ({}));
      if (r.ok) return j;
      err = new Error(String(j.error?.message || j.description || `HTTP ${r.status}`).slice(0, 300)); err.status = r.status;
    } catch (x) { err = new Error('Connection problem (' + (x.cause?.code || x.name) + ')'); }
    if (n >= tries || (err.status && err.status < 500 && err.status !== 429)) throw err;
    await sleep(n * 5);
  }
}
const ig = (p, body, tries) => http(`${IG}/${p}`, { method: body ? 'POST' : 'GET', body, token: e.IG_TOKEN, tries });
const tg = (method, body) => http(`${TG}/bot${e.TG_TOKEN}/${method}`, { method: 'POST', body: { chat_id: e.TG_CHAT, ...body } });
const say = text => tg('sendMessage', { text, disable_web_page_preview: true }).catch(x => console.log('Telegram message not sent:', x.message));

const git = (...a) => execFileSync('git', a, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
// strict = give up at once if anything else changed the repository. Used before posting, so two runs can never post the same meme.
async function save(msg, strict) {
  fs.writeFileSync(statePath, JSON.stringify(state, null, 1) + '\n');
  if (!git('status', '--porcelain', 'state.json').trim()) return;
  git('add', 'state.json');
  git('-c', 'user.name=thememologi-bot', '-c', 'user.email=bot@users.noreply.github.com', 'commit', '-q', '-m', msg, '--', 'state.json');
  for (let n = 1; ; n++) {
    try { git('push', '-q', 'origin', 'HEAD:main'); return; }
    catch (x) {
      if (strict || n >= 6) throw new Error('Could not save to GitHub');
      await sleep(n * 5);
      try { git('-c', 'user.name=thememologi-bot', '-c', 'user.email=bot@users.noreply.github.com', 'pull', '-q', '--rebase', 'origin', 'main'); } catch {}
    }
  }
}

const ny = x => { const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(x)).map(q => [q.type, q.value])); return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) }; };
// GitHub often starts runs hours late, so slots are counted, not matched: by 8 am one post is due, by noon two, by 7 pm three
// (New York time). A late run posts what is overdue, never two within 90 minutes and never more than the daily limit.
const OPENS = [8, 12, 19], GAP = 90 * 60000, MAX_WAIT = 3 * 36e5;
const perDay = date => date < '2026-12-26' ? 2 : Math.min(3, Math.max(1, Number(e.POSTS_PER_DAY) || 1));   // three a day starts on 26 Dec 2026
const postTimes = () => Object.values(state.memes).filter(x => x.posted_at).map(x => Date.parse(x.posted_at));
const doneOn = date => postTimes().filter(t => ny(t).date === date).length;
const due = t => { const n = ny(t); return doneOn(n.date) < OPENS.slice(-perDay(n.date)).filter(h => n.hour >= h).length && t - Math.max(0, ...postTimes()) >= GAP; };
const dated = date => Number(date.slice(2).replaceAll('-', ''));         // 2026-12-31 becomes 261231

function nextMeme(date) {
  const ok = queue.filter(m => st(m.day)?.status === 'approved');
  return ok.find(m => m.day === dated(date)) || ok.filter(m => m.day < 100000).sort((a, b) => a.day - b.day)[0];
}
const left = () => { const t = dated(ny(NOW()).date); return queue.filter(m => st(m.day)?.status === 'approved' && (m.day < 100000 || m.day >= t)).length; };

// ---------- steps ----------
async function readReplies() {
  const ups = (await http(`${TG}/bot${e.TG_TOKEN}/getUpdates?timeout=0&offset=${state.offset || 0}`)).result || [];
  if (!ups.length) return;
  const changed = {}; let wantStatus = false;
  for (const u of ups) {
    const m = u.message; if (!m || String(m.chat.id) !== String(e.TG_CHAT)) continue;
    if (/^\s*\/?status\s*$/i.test(m.text || '')) { wantStatus = true; continue; }
    const r = /^\s*(ok|no)\s+(all|[\d\s,]+)\s*$/i.exec(m.text || ''); if (!r) continue;
    const to = r[1].toLowerCase() === 'ok' ? 'approved' : 'rejected';
    const days = r[2].toLowerCase() === 'all' ? queue.map(x => x.day).filter(d => st(d)?.status === 'draft') : r[2].split(/[\s,]+/).filter(Boolean).map(Number);
    // a meme that is posted, or being posted, can never be queued again by a reply
    for (const d of days) if (['draft', 'approved', 'rejected', 'failed'].includes(st(d)?.status)) { Object.assign(st(d), { status: to, tries: 0 }); delete st(d).error; changed[d] = to; }
  }
  state.offset = Math.max(...ups.map(u => u.update_id)) + 1;
  await save('Read replies');
  if (Object.keys(changed).length) await say('Done: ' + Object.entries(changed).map(([d, s]) => `${d} ${s}`).join(', '));
  if (wantStatus) { const n = nextMeme(ny(NOW()).date), c = s => queue.filter(m => st(m.day)?.status === s).length;
    await say(`Posted: ${c('posted')}\nApproved and waiting: ${left()}\nWaiting for your OK: ${c('draft')}\nFailed: ${c('failed')}\nNext: ${n ? 'meme ' + n.day : 'nothing approved'}`); }
}

async function previewNew() {
  for (const m of queue) {
    if (st(m.day)) continue;
    const url = `${e.MEDIA_BASE}/${m.media[0]}`, video = m.type === 'REELS';
    const up = await Promise.all(m.media.map(f => fetch(`${e.MEDIA_BASE}/${f}`, { method: 'HEAD', signal: AbortSignal.timeout(30000) }).then(r => r.ok, () => false)));
    if (up.includes(false)) { console.log(`Meme ${m.day}: files are not online yet`); continue; }
    try { await tg(video ? 'sendVideo' : 'sendPhoto', { [video ? 'video' : 'photo']: url, caption: `Meme ${m.day}\n\n${m.caption}`.slice(0, 900) + `\n\nReply: ok ${m.day}  or  no ${m.day}` }); }
    catch (x) { console.log(`Preview of meme ${m.day} not sent:`, x.message); continue; }     // tried again next run
    state.memes[m.day] = { status: 'draft' };
    await sleep(1.2);
  }
  await save('New memes');
}

// a meme left on "posting" means the last run was cut off, or Instagram did not answer: look at Instagram before doing anything
async function rescue() {
  const stuck = queue.filter(m => st(m.day)?.status === 'posting');
  for (const m of stuck) {
    const s = st(m.day), t0 = Date.parse(s.started); if (NOW() - t0 < 30 * 60000) continue;
    const posts = (await ig(`${e.IG_USER_ID}/media?fields=id,caption,permalink,timestamp&limit=25`)).data;
    const same = c => String(c || '').replace(/\s+/g, ' ').trim();
    const hit = posts.find(p => same(p.caption) === same(m.caption) && Date.parse(p.timestamp.replace('+0000', 'Z')) > t0 - 300000);
    state.memes[m.day] = hit ? { status: 'posted', ig_media_id: String(hit.id), permalink: hit.permalink, posted_at: new Date(Date.parse(hit.timestamp.replace('+0000', 'Z'))).toISOString() } : { status: 'failed', error: 'Interrupted while posting' };
    await save(`Meme ${m.day} checked`);
    await say(hit ? `Meme ${m.day} was interrupted, but it did go live.\n${hit.permalink}` : `Meme ${m.day} was interrupted while posting. It is not on Instagram.\nTo retry, reply: ok ${m.day}`);
  }
}

async function ready(id) {
  for (let i = 0; i < 25; i++) {
    const s = (await ig(`${id}?fields=status_code`)).status_code;
    if (s === 'FINISHED') return;
    if (['ERROR', 'EXPIRED'].includes(s)) throw new Error(`Instagram could not process the file (${s})`);
    await sleep(20);
  }
  throw new Error('Instagram took too long to process the file');
}

async function post() {
  const force = e.MODE === 'post-now';                     // started by hand: ignores the clock, keeps the daily limit
  const now = ny(NOW()), limit = perDay(now.date);
  if (!force && !due(NOW())) return;
  if (Object.values(state.memes).some(x => x.status === 'posting')) { console.log('Another meme is still being checked.'); return; }
  if (force && doneOn(now.date) >= limit) { console.log(`Not posted: today's ${limit} posts are done (New York date).`); await say(`Not posted: today's ${limit} posts are already done (New York date).`); return; }
  const m = nextMeme(now.date);
  if (!m) { if (state.emptyWarned !== now.date) { state.emptyWarned = now.date; await save('Nothing to post'); await say('There is no approved meme to post.'); } return; }

  const tries = (st(m.day).tries || 0) + 1;
  state.memes[m.day] = { status: 'posting', started: new Date(NOW()).toISOString(), tries };
  await save(`Posting meme ${m.day}`, true);

  const files = m.media.map(f => `${e.MEDIA_BASE}/${f}`), box = b => ig(`${e.IG_USER_ID}/media`, b).then(r => r.id);
  let id;
  try {
    if (m.type === 'REELS') id = await box({ media_type: 'REELS', video_url: files[0], caption: m.caption, share_to_feed: true });
    else if (files.length === 1) id = await box({ image_url: files[0], caption: m.caption, alt_text: m.alt || undefined });
    else { const kids = []; for (const f of files) { const k = await box({ image_url: f, is_carousel_item: true }); await ready(k); kids.push(k); }
      id = await box({ media_type: 'CAROUSEL', children: kids.join(','), caption: m.caption }); }
    await ready(id);
  } catch (x) {                                            // nothing is live yet, so trying again is safe
    const last = tries >= 3;
    state.memes[m.day] = { status: last ? 'failed' : 'approved', tries, error: x.message };
    await save(`Meme ${m.day} not posted`);
    if (last) await say(`Meme ${m.day} failed 3 times: ${x.message}\nIt was not posted. To retry, reply: ok ${m.day}`);
    console.log(`Meme ${m.day} not posted, try ${tries}:`, x.message); return;
  }
  let pub;
  try { pub = await ig(`${e.IG_USER_ID}/media_publish`, { creation_id: id }, 1); }        // never repeated
  catch (x) { console.log(`Meme ${m.day}: no clear answer from Instagram, checking in 30 minutes:`, x.message); return; }
  const link = await ig(`${pub.id}?fields=permalink`).then(r => r.permalink || '', () => '');
  state.memes[m.day] = { status: 'posted', ig_media_id: String(pub.id), permalink: link, posted_at: new Date(NOW()).toISOString() };
  await save(`Posted meme ${m.day}`);
  const n = left();
  await say(`Posted meme ${m.day}\n${link}\n\nReply to comments in the first hour.` + (n < 9 ? `\nOnly ${n} approved meme(s) left.` : ''));
  console.log('Posted meme', m.day);
}

async function report() {
  const d = new Date(NOW() + 5.5 * 36e5), key = d.toISOString().slice(0, 10);              // Sunday from 10 am, India time
  if (d.getUTCDay() !== 0 || d.getUTCHours() < 10 || state.lastReport === key) return;
  const rows = []; let bad = 0;
  for (const m of queue) {
    const s = st(m.day); if (s?.status !== 'posted') continue;
    try { const r = { m }; for (const x of (await ig(`${s.ig_media_id}/insights?metric=views,reach,likes,shares,saved,comments`)).data) r[x.name] = Number(x.values?.[0]?.value ?? x.total_value?.value ?? 0); rows.push(r); } catch { bad++; }
  }
  state.lastReport = key; await save('Weekly report');
  const rate = r => r.reach ? r.shares / r.reach * 100 : 0; rows.sort((a, b) => rate(b) - rate(a) || b.views - a.views);
  const line = r => `#${r.m.day} ${r.m.caption.split('\n')[0].slice(0, 45)}: ${r.views} views, ${r.shares} shares (${rate(r).toFixed(1)}% of people reached)`;
  if (rows.length) await say(['WEEKLY REPORT', '', 'Most shared:', ...rows.slice(0, 3).map(line), ...(rows.length > 3 ? ['', 'Least shared:', line(rows.at(-1))] : []), ...(bad ? ['', `Could not read ${bad} post(s).`] : []), '', 'Send this to Claude to plan next week.'].join('\n'));
}

// tells post.yml when to run the bot once more, if something is due within the next 3 hours
function planNext() {
  if (!e.GITHUB_OUTPUT) return;
  let t = 0; const now = NOW();
  if (Object.values(state.memes).some(x => x.status === 'posting')) t = now + 31 * 60000;
  else for (let x = now + 10 * 60000; x <= now + MAX_WAIT && !t; x += 5 * 60000) if (due(x) && nextMeme(ny(x).date)) t = x;
  if (t) { fs.appendFileSync(e.GITHUB_OUTPUT, `wake=${Math.floor(t / 1000)}\n`); console.log('Next post planned for', new Date(t).toISOString()); }
}

(async () => {
  const missing = ['IG_TOKEN', 'IG_USER_ID', 'TG_TOKEN', 'TG_CHAT'].filter(k => !e[k]);
  if (missing.length) { console.log('Missing secrets:', missing.join(', ')); process.exit(1); }
  if (e.MODE === 'check') {
    const a = await ig(`${e.IG_USER_ID}?fields=username`); console.log('Instagram OK:', a.username);
    await tg('sendMessage', { text: 'GitHub is connected to Telegram. Nothing was posted.' }); console.log('Telegram OK'); return;
  }
  if (e.POSTING_ENABLED !== 'true') { console.log('Posting is switched off (POSTING_ENABLED is not true).'); return; }
  let failed = false;
  // rescue comes before post, and post is skipped if replies or rescue could not finish
  for (const [name, f] of [['reading replies', readReplies], ['checking a stuck meme', rescue], ['posting', post], ['sending previews', previewNew], ['weekly report', report]]) {
    try { await f(); } catch (x) {
      failed = true; console.log(`Problem while ${name}:`, x.message);
      if (!x.message.startsWith('Connection')) await say(`Problem on GitHub while ${name}: ${x.message}`);
      if (name !== 'weekly report') break;
    }
  }
  planNext();
  process.exit(failed ? 1 : 0);
})().catch(x => { console.log('Failed:', x.message); process.exit(1); });

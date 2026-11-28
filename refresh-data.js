#!/usr/bin/env node
// Run on a schedule by the GitHub Action below. Fetches the 3 published sheets,
// rebuilds static-data.json, and leaves it untouched if anything looks wrong
// (fewer games than before, an incomplete response, etc.) rather than risk
// overwriting good data with bad.
const fs = require('fs');
const path = require('path');
const { csvToObjects, buildBoxscores, buildPlayers, buildRoster } = require('./pipeline.js');
// keep a copy of this run's log in the data file (field "runLog"), so problems can be checked from the repo
const RUN_LOG = [];
for (const k of ['log', 'error']) { const orig = console[k].bind(console);
  console[k] = (...args) => { RUN_LOG.push((k === 'error' ? 'ERROR ' : '') + args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ').slice(0, 600)); orig(...args); }; }

const CSV_URLS = {
  data:        'https://docs.google.com/spreadsheets/d/e/2PACX-1vQZ8tBkOvTwOJO9-hnZdQKpdVB5q2PTEHPyWR7q8G1Xu1cuYnw3zKxoblh0a_jAhvUnZH9QST1WbdLU/pub?gid=2098354828&single=true&output=csv',
  playerStats: 'https://docs.google.com/spreadsheets/d/e/2PACX-1vQZ8tBkOvTwOJO9-hnZdQKpdVB5q2PTEHPyWR7q8G1Xu1cuYnw3zKxoblh0a_jAhvUnZH9QST1WbdLU/pub?gid=493990934&single=true&output=csv',
  roster:      'https://docs.google.com/spreadsheets/d/e/2PACX-1vQZ8tBkOvTwOJO9-hnZdQKpdVB5q2PTEHPyWR7q8G1Xu1cuYnw3zKxoblh0a_jAhvUnZH9QST1WbdLU/pub?gid=698787605&single=true&output=csv',
};
const EXPECT = { data: 'Match Date', playerStats: 'Player', roster: 'Name' };

async function get(url, kind) {
  const res = await fetch(url + (url.includes('?') ? '&' : '?') + '_cb=' + Date.now());
  if (!res.ok) throw new Error(`${kind}: HTTP ${res.status}`);
  const text = await res.text();
  if (!text.includes(EXPECT[kind])) throw new Error(`${kind}: unexpected response (published link may have changed)`);
  return text;
}

const LEAGUE_TABLE_URL = 'https://ehl.entuziasti.com/statistika/tabula';
const CALENDAR_URL = 'https://ehl.entuziasti.com/kalendars';

// abbreviations as used in the calendar/standings pages -> full team names
const TEAM_ABBR = { SP2:'Sparta II', MT2:'Moltto Plus', WRS:'Warriors', ZLG:'Zemgales Leģions',
  WF2:'Ice Wolves II', MDG:'Mad Dogs', BLC:'Blackout', STV:'Steevice', LDV:'Ledus Veči',
  PTR:'Patrioti', NMJ:'Namejs', MTH:'Iecava/Mammoths', MZO:'Mežoņi', JUR:'Jūrmala',
  HLG:'Huligan', PL2:'Leģendas V' };

// a plain script request can get a different response than a real browser does (some sites
// vary what they serve based on this) - a realistic header makes the request look like one
const BROWSER_HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9,lv;q=0.8' };

async function fetchLeagueTable(previous, divisionId = '400', label = 'E5') {
  try {
    // the site's division switcher (E5 = division 400) may set a cookie a real browser
    // carries automatically; try setting it first, then reuse it on the actual request
    let cookie = '';
    try {
      const switchRes = await fetch('https://ehl.entuziasti.com/switch/division/' + divisionId, { headers: BROWSER_HEADERS, redirect: 'manual' });
      cookie = (switchRes.headers.get('set-cookie') || '').split(';')[0];
      console.log(`league table ${label}: division-switch status`, switchRes.status, cookie ? '(got a cookie)' : '(no cookie set)');
    } catch (e) { console.log('league table: division-switch request itself failed:', e.message); }

    const res = await fetch(LEAGUE_TABLE_URL + '?_cb=' + Date.now(),
      { headers: cookie ? { ...BROWSER_HEADERS, Cookie: cookie } : BROWSER_HEADERS });
    console.log(`league table ${label}: response status`, res.status, '| final URL:', res.url);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const html = await res.text();
    const divisions = parseLeagueTable(html);
    const total = divisions.reduce((n, d) => n + d.teams.length, 0);
    if (total < 10) {
      // log enough of the actual response to see WHY, if this happens again
      console.error('league table: unexpected response, first 400 chars:', html.slice(0, 400).replace(/\s+/g, ' '));
      throw new Error(`only found ${total} teams (page layout may have changed)`);
    }
    console.log(`league table ${label}: ${divisions.map(d => `${d.division} (${d.teams.length})`).join(', ')}`);
    return { divisions, fetchedAt: new Date().toISOString() };
  } catch (err) {
    console.error(`league table ${label} fetch failed, keeping previous table:`, err.message);
    return previous || null;
  }
}

function parseLeagueTable(html) {
  const divisions = [];
  const headerRe = /<h2 class="subtitle color-orange">([^<]+)<\/h2>/g;
  let m, marks = [];
  while ((m = headerRe.exec(html))) marks.push({ name: m[1].trim(), pos: m.index });
  for (const { name, pos } of marks) {
    const tableRe = /<table[^>]*class="[^"]*\bstandings-table\b(?!-teams)[^"]*"[^>]*>([\s\S]*?)<\/table>/g;
    tableRe.lastIndex = pos;
    const tm = tableRe.exec(html);
    if (!tm) continue;
    const rowRe = /<tr>([\s\S]*?)<\/tr>/g;
    const teams = [];
    let rm;
    while ((rm = rowRe.exec(tm[1]))) {
      const row = rm[1];
      const nameM = row.match(/<span class="teams_name">([^<]+)<\/span>/);
      if (!nameM) continue;
      const gpM = row.match(/class="mobile-hide gray">(\d+)</);
      const ptsM = row.match(/<td>(\d+)<\/td>\s*$/);
      teams.push({ team: nameM[1].trim(), gp: gpM ? parseInt(gpM[1], 10) : null, points: ptsM ? parseInt(ptsM[1], 10) : null });
    }
    if (teams.length) divisions.push({ division: name, teams });
  }
  return divisions;
}



// players not looked up yet are fetched - one at a time, to go easy on the EHL site.
async function fetchBirthdays(roster, previous) {
  const out = { ...(previous || {}) };
  const todo = roster.filter(p => p.ehl && !out[p.name]);
  let added = 0, missed = 0;
  for (const p of todo) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 10000);
    try {
      const res = await fetch(p.ehl, { headers: BROWSER_HEADERS, signal: ctl.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const html = await res.text();
      const m = html.match(/Dzim\S*\s+dati[\s\S]{0,300}?(\d{1,2})\.(\d{1,2})\.(\d{4})/i);
      if (m) { out[p.name] = `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; added++; } else missed++;
    } catch (err) { missed++; }
    finally { clearTimeout(timer); }
  }
  console.log(`birthdays: ${Object.keys(out).length} known, ${added} new, ${missed} not found this run`);
  return out;
}

// name days from the official Latvian list (namedays.json, name -> "MM-DD"); names that aren't
// in it get 22 May, the day for uncommon names
function buildNameDays(roster) {
  const list = JSON.parse(fs.readFileSync(path.join(__dirname, 'namedays.json'), 'utf8'));
  const out = {};
  for (const p of roster) {
    const first = p.name.split(' ')[0];
    out[p.name] = list[first] ? { d: list[first] } : { d: '05-22', special: true };
  }
  return out;
}

// ---------- E5 team stats (GF, GA, PP%, PK% ... for the E5 table) ----------
// The league's "Statistika > Komandas" page, regular season, for one division.
async function fetchTeamStats(previous, divisionId = '400', label = 'E5') {
  try {
    let cookie = '';
    try {
      const sw = await fetch('https://ehl.entuziasti.com/switch/division/' + divisionId, { headers: BROWSER_HEADERS, redirect: 'manual' });
      cookie = (sw.headers.get('set-cookie') || '').split(';')[0];
    } catch (e) { /* the page may still answer for the right division */ }
    const res = await fetch('https://ehl.entuziasti.com/statistika/komandas?_cb=' + Date.now(),
      { headers: cookie ? { ...BROWSER_HEADERS, Cookie: cookie } : BROWSER_HEADERS });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const html = await res.text();
    const table = (html.match(/<table class="team-stats color-columns stat-div-(\d+)">([\s\S]*?)<\/table>/) || []);
    if (!table[2]) throw new Error('team stats table not found');
    if (table[1] !== divisionId) throw new Error(`page shows division ${table[1]}, not ${divisionId}`);
    const num = v => { const n = parseFloat(String(v).replace(',', '.')); return isNaN(n) ? null : n; };
    const teams = {};
    for (const row of table[2].matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
      const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(c => c[1]);
      if (cells.length < 17) continue;
      const name = cells[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();
      const [gp, w, l, t, otw, otl, pts, gf, ga, pp, pk, s, sa, fow, pim] = cells.slice(2, 17).map(num);
      teams[name.toUpperCase()] = { gp, w, l, t, otw, otl, pts, gf, ga, pp, pk, s, sa, fow, pim };
    }
    if (Object.keys(teams).length < 8) throw new Error('only ' + Object.keys(teams).length + ' teams found');
    console.log(`team stats ${label}: ${Object.keys(teams).length} teams`);
    return { teams, fetchedAt: new Date().toISOString() };
  } catch (err) {
    console.error(`team stats ${label} failed, keeping previous:`, err.message);
    return previous || null;
  }
}

function parseCrossTable(html, divisionId) {
  const k = html.indexOf(`standings-table division-${divisionId}`); if (k < 0) return null;
  const t = html.slice(k, html.indexOf('</table>', k));
  const teams = [];
  for (const row of t.matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
    const nm = row[1].match(/teams_name">([^<]+)</); if (!nm) continue;
    const tds = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(m => m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim());
    teams.push({ team: nm[1].trim(), gp: parseInt(tds[1]) || 0, points: parseInt(tds[tds.length - 1]) || 0 });
  }
  return teams.length ? teams : null;
}
// protocol links of every played game in the cross table: { protocolId: [clubIdA, clubIdB] }
function crossTableProtocols(html) {
  const out = {};
  for (const m of html.matchAll(/data-teams_id="(\d+)-(\d+)"><a href="\/protokols\/(\d+)"/g)) out[m[3]] = [m[1], m[2]];
  return out;
}

// ---------- game protocols (E7 / E9): goals, assists, penalties, shots, faceoffs, goalies, players ----------
const LV_MONTH_FULL = { 'janvāris':1,'februāris':2,'marts':3,'aprīlis':4,'maijs':5,'jūnijs':6,'jūlijs':7,'augusts':8,'septembris':9,'oktobris':10,'novembris':11,'decembris':12 };
const fixCase = n => String(n || '').trim().split(/\s+/).map(w => /^[IVX]+$/.test(w) ? w : (w.length > 1 && w === w.toUpperCase() ? w[0] + w.slice(1).toLowerCase() : w)).join(' ');
const pidOf = href => (String(href).match(/\/personas\/[a-z0-9-]+\/(\d+)/) || [])[1] || null;
// The description of a YouTube video, without an API key. YouTube sometimes answers GitHub's servers with a
// consent or "not a bot" page instead of the video page, so three ways are tried in turn and the log says which failed.
async function ytDescription(id) {
  const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
  const fails = [];
  // 1) the watch page
  try {
    const res = await fetch(`https://www.youtube.com/watch?v=${id}&hl=lv&bpctr=9999999999&has_verified=1`, { headers: {
      'User-Agent': UA, 'Accept-Language': 'lv,en;q=0.8', 'Cookie': 'CONSENT=YES+cb; SOCS=CAI' } });
    const html = await res.text();
    const raw = (html.match(/"shortDescription":"((?:[^"\\]|\\.)*)"/) || [])[1];
    if (raw) return JSON.parse(`"${raw}"`);
    fails.push(`watch page ${res.status}, ${html.length} bytes${/consent\.youtube|before you continue/i.test(html) ? ', consent page' : ''}${/not a bot/i.test(html) ? ', bot check' : ''}`);
  } catch (e) { fails.push('watch page: ' + e.message); }
  // 2) YouTube's own player API, as the web player and the Android app call it
  const api = async (endpoint, client) => {
    const res = await fetch(`https://www.youtube.com/youtubei/v1/${endpoint}?prettyPrint=false`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': client.ua || UA, 'Origin': 'https://www.youtube.com' },
      body: JSON.stringify({ videoId: id, context: { client: { ...client.c, hl: 'lv', gl: 'LV' } } }) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const WEB = { c: { clientName: 'WEB', clientVersion: '2.20241126.01.00' } };
  const ANDROID = { c: { clientName: 'ANDROID', clientVersion: '19.44.38', androidSdkVersion: 34 },
    ua: 'com.google.android.youtube/19.44.38 (Linux; U; Android 14) gzip' };
  for (const [name, client] of [['web', WEB], ['android', ANDROID]]) {
    try {
      const r = await api('player', client);
      const d = r.json && r.json.videoDetails && r.json.videoDetails.shortDescription;
      if (d) return d;
      fails.push(`player/${name} ${r.status}${r.json && r.json.playabilityStatus ? ' ' + r.json.playabilityStatus.status : ''}`);
    } catch (e) { fails.push(`player/${name}: ${e.message}`); }
  }
  // 3) the "next" API (the page beside the video), which carries the description too
  try {
    const r = await api('next', WEB);
    const found = [];
    (function walk(o) { if (!o || typeof o !== 'object') return;
      if (o.attributedDescriptionBodyText && o.attributedDescriptionBodyText.content) found.push(o.attributedDescriptionBodyText.content);
      if (o.attributedDescription && o.attributedDescription.content) found.push(o.attributedDescription.content);
      for (const k in o) walk(o[k]); })(r.json);
    const d = found.sort((a, b) => b.length - a.length)[0];
    if (d) return d;
    fails.push(`next ${r.status}`);
  } catch (e) { fails.push('next: ' + e.message); }
  console.error(`video ${id}: description not read (${fails.join('; ')})`);
  return null;
}

// ---- goal times from the YouTube description of an EHL game video ----
// Reads the description from the watch page and gives each protocol goal a link that opens the video at that goal.
// Goals are matched by the running score ("Vārti 1:0"), so a missing or extra line does not shift the rest.
async function addGoalVideos(gm) {
  const id = (String(gm.video).match(/(?:embed\/|v=|youtu\.be\/)([\w-]{11})/) || [])[1];
  if (!id) return false;
  const text = await ytDescription(id);
  if (!text) return false;
  const marks = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.trim().match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})\s+V[āa]rti\s+(\d+)\s*:\s*(\d+)/i);
    if (m) marks.push({ sec: (+m[1] || 0) * 3600 + +m[2] * 60 + +m[3], score: `${m[4]}:${m[5]}` });
  }
  if (!marks.length) { console.log(`video ${id}: description has no goal lines yet`); return false; }
  // running score after each goal, home:away and away:home; the description's own order is whichever matches more
  const toSec = t => { const [a, b] = String(t).split(':').map(Number); return a * 60 + (b || 0); };
  const goals = gm.goals.filter(x => x.period <= 4).slice().sort((a, b) => a.period - b.period || toSec(a.time) - toSec(b.time));
  let h = 0, a = 0;
  const after = goals.map(x => { ((x.side === 'us') === (gm.ourSide === 'home')) ? h++ : a++; return { x, ha: `${h}:${a}`, ah: `${a}:${h}` }; });
  const has = sc => marks.some(m => m.score === sc);
  const key = after.filter(r => has(r.ha)).length >= after.filter(r => has(r.ah)).length ? 'ha' : 'ah';
  let n = 0;
  for (const r of after) {
    const m = marks.find(mk => mk.score === r[key]);
    if (m) { r.x.video = `https://www.youtube.com/watch?v=${id}&t=${m.sec}s`; n++; }
  }
  return n > 0;
}

function parseProtocol(html, url, ourClubId) {
  const strip = s => String(s).replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const dm = html.match(/<div class="date">\s*(\d{1,2})\.\s*([A-ZĀČĒĢĪĶĻŅŠŪŽa-zāčēģīķļņšūž]+),\s*(\d{4})/);
  if (!dm) return null;
  const month = LV_MONTH_FULL[dm[2].toLowerCase()]; if (!month) return null;
  const date = `${dm[3]}-${String(month).padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
  const place = (html.match(/<div class="place">([\s\S]*?)<\/div>/) || [])[1] || '';
  const pl = place.split(/<br\s*\/?>/i).map(strip);
  const arenaTime = (pl[1] || '').match(/^(.*?),\s*(\d{1,2}:\d{2})/) || [];
  const sideIds = [...html.matchAll(/<div class="team_data( team_b)?">[\s\S]*?\/komandas\/[^"\/]+\/(\d+)/g)].map(m => m[2]);
  const abbrs = [...html.matchAll(/<div class="team_name">\s*<div class="name">([^<]+)<\/div>/g)].map(m => m[1].trim());
  const sa = html.match(/id="score_a">(\d+)</), sb = html.match(/id="score_b">(\d+)</);
  const num = id => +((html.match(new RegExp(`id="${id}">(\\d+)<`)) || [])[1] || 0);
  if (sideIds.length < 2 || abbrs.length < 2) return null;
  const weHome = sideIds[0] === String(ourClubId), weAway = sideIds[1] === String(ourClubId);
  if (!weHome && !weAway) return null;
  const usAbbr = weHome ? abbrs[0] : abbrs[1], themAbbr = weHome ? abbrs[1] : abbrs[0];
  const g = { date, protocol: url, time: arenaTime[2] || null, arena: arenaTime[1] || null,
    home: { abbr: abbrs[0], id: sideIds[0], name: fixCase((pl[0] || '').split(' vs ')[0]) },
    away: { abbr: abbrs[1], id: sideIds[1], name: fixCase((pl[0] || '').split(' vs ')[1]) },
    played: !!(sa && sb), hg: sa ? +sa[1] : null, ag: sb ? +sb[1] : null,
    video: (html.match(/<a href="(https:\/\/www\.youtube\.com\/embed\/[^"]+)"[^>]*>\s*SPĒLES VIDEO/i) || [])[1] || null,
    shots: { us: weHome ? num('stats_sog_a') : num('stats_sog_b'), them: weHome ? num('stats_sog_b') : num('stats_sog_a') },
    faceoffs: { us: weHome ? num('stats_foff_a') : num('stats_foff_b'), them: weHome ? num('stats_foff_b') : num('stats_foff_a') },
    goals: [], penalties: [], goalies: [], players: [], ourSide: weHome ? 'home' : 'away' };
  // events, period by period
  let period = 1;
  for (const blk of html.matchAll(/<span class="title">([^<]+)<\/span>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/g)) {
    const pm = blk[1].match(/(\d)\./); period = pm ? +pm[1] : (/papild/i.test(blk[1]) ? 4 : period);
    for (const ev of blk[2].matchAll(/<tr class="([^"]+)">([\s\S]*?)<\/tr>/g)) {
      const cells = [...ev[2].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(c => c[1]);
      if (cells.length < 4) continue;
      const time = strip(cells[0]), team = strip(cells[1]), type = strip(cells[2]), side = team === usAbbr ? 'us' : 'them';
      const people = [...cells[3].matchAll(/#(\d+)\s*<a href="([^"]+)">([^<]+)<\/a>/g)].map(m => ({ nr: +m[1], pid: pidOf(m[2]), name: fixCase(m[3]) }));
      if (/goal/.test(ev[1])) {
        g.goals.push({ side, period, time, type: (type.match(/\(([A-Z]+)\)/) || [])[1] || '', pp: /\(PP/.test(type),
          scorer: people[0] ? people[0].name : null, a1: people[1] ? people[1].name : null, a2: people[2] ? people[2].name : null, video: null });
      } else if (/penalty/.test(ev[1])) {
        const pen = strip(cells[3]).match(/-\s*(.*?)\s*\((\d+)\s*min\)/);
        g.penalties.push({ side, period, time, player: people[0] ? people[0].name : null, min: pen ? +pen[2] : 2, reason: pen ? pen[1] : '' });
      } else if (/gk_in|gk_out/.test(ev[1]) && side === 'us' && people[0]) {
        g.goalies.push({ name: people[0].name, ev: /gk_in/.test(ev[1]) ? 'in' : 'out', time });
      }
    }
  }
  // player of the game (MVP) of each team: <div class="mvp"><span>MVP: </span> <a href="/personas/...">Name</a></div>
  const mvps = [...html.matchAll(/<div class="mvp">[\s\S]*?<a href="[^"]*">([^<]+)<\/a>/g)].map(m => fixCase(m[1]));
  g.mvp = mvps.length >= 2 ? { us: weHome ? mvps[0] : mvps[1], them: weHome ? mvps[1] : mvps[0] } : null;
  // overtime / shootout
  const titles = [...html.matchAll(/<span class="title">([^<]+)<\/span>/g)].map(m => m[1].trim());
  const pdata = strip((html.match(/id="periodData">([\s\S]*?)<\/div>\s*<div class="score/) || [])[1] || '');
  const so = titles.some(x => /metien|bull|shoot|\bSO\b/i.test(x)) || /\bSO\b|metien/i.test(pdata);
  // regulation = 3 x 15 min, so a goal after 45:00 is an overtime goal (EHL lists it under the 3rd period)
  const lateGoal = g.goals.some(x => { const [m, s] = String(x.time).split(':').map(Number); return m * 60 + (s || 0) > 45 * 60; });
  const ot = !so && (titles.some(x => /papild|\bOT\b/i.test(x)) || /\bOT\b|papild/i.test(pdata) || g.goals.some(x => x.period >= 4) || lateGoal);
  g.decided = g.hg != null && g.hg === g.ag ? '' : so ? 'SO' : ot ? 'OT' : '';   // a draw gets no OT / SO mark
  g.v = 4;   // reader version: older copies get read again once (v4: overtime goals after 45:00)
  // our players' stats table (number, position, G, A, P, PIM)
  for (const tb of html.matchAll(/<table class="protocol-stats"><thead><tr><th[^>]*>#<\/th><th class="img-inlcuded"><a href="\/komandas\/[^"\/]+\/(\d+)"[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/g)) {
    if (tb[1] !== String(ourClubId)) continue;
    for (const row of tb[2].matchAll(/<tr>([\s\S]*?)<\/tr>/g)) {
      const c = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => x[1]);
      const a = c[1] && c[1].match(/<a href="([^"]+)">([^<]+)<\/a>/); if (!a) continue;
      g.players.push({ nr: +strip(c[0]) || null, name: fixCase(a[2]), pid: pidOf(a[1]), ehl: 'https://ehl.entuziasti.com' + a[1],
        pos: ({ F: 'F', D: 'D', GK: 'G' })[strip(c[2])] || null, g: +strip(c[3]) || 0, a: +strip(c[4]) || 0, pim: +strip(c[6]) || 0 });
    }
  }
  // our goalie(s): shots and goals against while each was in net
  const tSec = s => { const [m, ss] = String(s).split(':').map(Number); return m * 60 + (ss || 0); };
  const ins = g.goalies.filter(x => x.ev === 'in');
  const stints = ins.map(x => { const out = g.goalies.find(y => y.ev === 'out' && y.name === x.name && tSec(y.time) >= tSec(x.time));
    return { name: x.name, from: tSec(x.time), to: out ? tSec(out.time) : 99999 }; });
  const totalTime = stints.reduce((s, x) => s + Math.max(0, Math.min(x.to, 3600) - x.from), 0) || 1;
  g.goalie = stints.length ? stints.map(x => ({ name: x.name,
    ga: g.goals.filter(q => q.side === 'them' && tSec(q.time) >= x.from && tSec(q.time) <= x.to).length,
    sa: Math.round(g.shots.them * Math.max(0, Math.min(x.to, 3600) - x.from) / totalTime) }))
    .sort((p, q) => q.sa - p.sa)[0] : null;
  g.goalieList = stints.length > 1 ? stints : undefined;
  delete g.goalies;
  return g;
}

// ---------- Ledus Veči II / III lineups: your Google Sheet tab (one row per game) ----------
// Columns: Datums | Komanda (E7 / E9) | 1 LW | 1 C | 1 RW | 1 LD | 1 RD | 2 LW ... 3 RD | GK
// Cells hold a player's name or jersey number. The tab is found by its name (anything with "sastāv"/"lineup").
const LINEUP_TAB_HINT = /sast[aā]v|lineup|mai[nņ]/i;
const LINEUP_CSV_URL = '';   // paste the tab's published CSV link here if the lookup by name can't find it
async function fetchClubLineups(previous, gameDates = {}) {
  try {
    const base = CSV_URLS.data.split('/pub?')[0];
    let csvUrl = LINEUP_CSV_URL, tabName = 'link';
    const html = csvUrl ? '' : await (await fetch(base + '/pubhtml?_cb=' + Date.now())).text();
    // the published page lists its tabs either as buttons or in a script (name: "...", gid: "..."), where
    // letters like "ņ" can be written as \u0146
    const unesc = s => s.replace(/\\u([0-9a-fA-F]{4})/g, (m, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\\//g, '/');
    const tabs = [...html.matchAll(/sheet-button-(\d+)"[^>]*>\s*<a[^>]*>([^<]+)</g)].map(m => ({ gid: m[1], name: m[2].trim() }))
      .concat([...html.matchAll(/name:\s*"((?:[^"\\]|\\.)*)"[^}]*?gid:\s*"(\d+)"/g)].map(m => ({ gid: m[2], name: unesc(m[1]).trim() })));
    if (!csvUrl) {
      const tab = tabs.find(t => LINEUP_TAB_HINT.test(t.name));
      if (!tab) throw new Error(`no lineup tab found (published tabs: ${tabs.map(t => t.name).join(', ') || 'none'}; page starts: ${html.replace(/\s+/g, ' ').slice(0, 200)})`);
      csvUrl = `${base}/pub?gid=${tab.gid}&single=true&output=csv`; tabName = tab.name;
    }
    const text = await (await fetch(csvUrl + (csvUrl.includes('?') ? '&' : '?') + '_cb=' + Date.now())).text();
    const rows = csvToObjects(text);
    const out = { E7: {}, E9: {} };
    const slotKey = k => { const m = String(k).replace(/\s+/g, '').toUpperCase().match(/^([123])[-_.]?(LW|C|RW|LD|RD)$/); return m ? `${m[1]} ${m[2]}` : /^(GK|V[ĀA]RTSARGS)$/i.test(String(k).trim()) ? 'GK' : null; };
    for (const row of rows) {
      const keys = Object.keys(row), get = re => { const k = keys.find(x => re.test(String(x).trim())); return k ? String(row[k] || '').trim() : ''; };
      // dates like "2026 09 09", "2026-09-09", "09.09.2026" or "9/9/2026"
      const dv = get(/^datums$|^date$/i), ymd = dv.match(/^(\d{4})[\s./-]+(\d{1,2})[\s./-]+(\d{1,2})$/), dmy = dv.match(/^(\d{1,2})[\s./-]+(\d{1,2})[\s./-]+(\d{4})$/);
      if (!ymd && !dmy) continue;
      const team = get(/^komanda$|^team$/i).toUpperCase();
      const div = /E9|III/.test(team) ? 'E9' : /E7|II/.test(team) ? 'E7' : null;
      if (!div) continue;
      // the sheet mixes "2026 19 09" (year day month) and "2026 11 21" (year month day), so both readings are tried:
      // the one that is a real game date of that team wins, then the one that is a real date at all
      const [y, a, b] = ymd ? [ymd[1], +ymd[2], +ymd[3]] : [dmy[3], +dmy[2], +dmy[1]];
      const iso = (m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const cands = [iso(a, b), iso(b, a)].filter(d => +d.slice(5, 7) >= 1 && +d.slice(5, 7) <= 12 && +d.slice(8) >= 1 && +d.slice(8) <= 31);
      const played = gameDates[div] || new Set();
      const date = cands.find(d => played.has(d)) || cands[0];
      if (!date) { console.log(`lineups II/III: date "${dv}" not read`); continue; }
      if (!played.has(date)) console.log(`lineups II/III: ${div} ${dv} matches no game date`);
      const lineup = {};
      keys.forEach(k => { const s = slotKey(k), v = String(row[k] || '').trim(); if (s && v) lineup[s] = v; });
      if (Object.keys(lineup).length) out[div][date] = lineup;
    }
    console.log(`lineups II/III (${tabName}): E7 ${Object.keys(out.E7).length} games, E9 ${Object.keys(out.E9).length} games`);
    return out;
  } catch (err) {
    console.error('lineups II/III failed, keeping previous:', err.message);
    return previous || null;
  }
}

// ---------- Home page: all three club teams (E5, E7, E9) from the EHL calendar ----------
// Each team's own calendar view (the same POST the E5 code above uses) lists its played games
// with scores and protocol links, and its upcoming games. The same view for the next opponent
// gives the opponent's last result and form. Team ids are looked up by name in the calendar's
// team dropdown, so nothing has to be typed in by hand; the fallbacks below are used if that fails.
const CLUB_TEAMS = [
  // fallbackId = club id (in /komandas/... links); seasonId = this season's team id, which the calendar's team filter uses
  { div: 'E5', name: 'Ledus Veči',     slug: 'ledus-veci',     fallbackId: '293', seasonId: '3528', divisionId: '400' },
  { div: 'E7', name: 'Ledus Veči II',  slug: 'ledus-veci-ii',  fallbackId: '334', seasonId: '3681', divisionId: '402' },
  { div: 'E9', name: 'Ledus Veči III', slug: 'ledus-veci-iii', fallbackId: '527', seasonId: '3680', divisionId: '404' },
];
const EHL = 'https://ehl.entuziasti.com';
const plain = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
// "LEDUS VEČI III" -> "Ledus Veči III" (roman numerals and short abbreviations stay in capitals)
const niceName = s => String(s || '').trim().split(/\s+/).map(w =>
  /^(I{1,3}|IV|V|VI{0,3}|[A-Z0-9]{1,3})$/.test(w) && w.length <= 4 && !/^[A-Z][a-z]/.test(w) && /^[IVX]+$|^[A-Z0-9]{1,2}$/.test(w)
    ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');

async function getHtml(url, opts = {}) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(url, { headers: BROWSER_HEADERS, signal: ctl.signal, ...opts });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.text();
  } finally { clearTimeout(timer); }
}

// team id -> name, from the <select> on the calendar page
async function fetchTeamDirectory() {
  const html = await getHtml(CALENDAR_URL + '?_cb=' + Date.now());
  const dir = {};
  for (const m of html.matchAll(/<option[^>]*value="(\d+)"[^>]*>\s*([^<]+?)\s*<\/option>/g)) dir[m[1]] = m[2].replace(/&amp;/g, '&');
  console.log(`team directory: ${Object.keys(dir).length} teams in the calendar dropdown`);
  return dir;
}

function isoFromText(text) {
  const t = String(text || '').replace(/&nbsp;/g, ' ').toLowerCase();
  const num = t.match(/(\d{1,2})\.(\d{1,2})\.(\d{4})/);
  if (num) return `${num[3]}-${num[2].padStart(2, '0')}-${num[1].padStart(2, '0')}`;
  const m = t.match(/(\d{1,2})\.?\s*([a-zāčēģīķļņšūž]+)(?:\s*(\d{4}))?/);
  if (!m) return null;
  const keys = ['jan','feb','mar','apr','mai','jūn','jūl','aug','sep','okt','nov','dec'];
  let mi = keys.findIndex(k => m[2].startsWith(k));
  if (mi < 0) mi = { jun: 5, jul: 6 }[m[2].slice(0, 3)] ?? -1;
  if (mi < 0) return null;
  let y = m[3] ? +m[3] : null;
  if (!y) { const now = new Date(), start = now.getMonth() >= 6 ? now.getFullYear() : now.getFullYear() - 1; y = mi >= 6 ? start : start + 1; }
  return `${y}-${String(mi + 1).padStart(2, '0')}-${String(+m[1]).padStart(2, '0')}`;
}

// every game row of one team's calendar view, any division
function parseTeamView(html) {
  const dayRe = /<li><div class="day"><span>([^<]+)<\/span><h2>([^<]+)<\/h2><\/div>([\s\S]*?)<\/li>/g;
  const games = [];
  let d;
  while ((d = dayRe.exec(html))) {
    const date = isoFromText(d[2]);
    const rowRe = /<tr class="div_(e\d+)">([\s\S]*?)<\/tr>/g;
    let m;
    while ((m = rowRe.exec(d[3]))) {
      const row = m[2];
      const abbrs = [...row.matchAll(/<span class="team_name">([A-Z0-9]{2,3})<\/span>/g)].map(x => x[1]);
      if (abbrs.length !== 2) continue;
      const ids = [...new Set([...row.matchAll(/\/komandas\/[^"'\/]+\/(\d+)/g)].map(x => x[1]))];
      // the score cell: "5:2", but games decided in overtime / shootout are marked up differently (e.g. "5:4 (ot)"),
      // so read the first "number:number" anywhere in the score cell
      const cell = (row.match(/<td class="score-td[^"]*">([\s\S]*?)<\/td>/) || [])[1] || '';
      const score = cell.replace(/<[^>]+>/g, ' ').match(/(\d+)\s*:\s*(\d+)/);
      const extra = cell.replace(/<[^>]+>/g, ' ').toLowerCase();
      const prot = (row.match(/\/protokols\/(\d+)/) || [])[1] || null;
      const imgs = [...row.matchAll(/team_(\d+)\.png/g)].map(x => x[1]);
      const titles = [...row.matchAll(/<a href="\/komandas\/[^"]+"[^>]*title="([^"]+)"/g)].map(x => x[1].replace(/&amp;/g, '&'));
      games.push({
        date, division: m[1].toUpperCase(),
        time: (row.match(/<td>(\d{1,2}:\d{2})<\/td>/) || [])[1] || null,
        arena: (row.match(/<div class="calendar_arena_block">([^<]+)<\/div>/) || [])[1] || null,
        home: { abbr: abbrs[0], id: ids.length === 2 ? ids[0] : null, img: imgs.length === 2 ? imgs[0] : null, name: titles.length === 2 ? titles[0] : null },
        away: { abbr: abbrs[1], id: ids.length === 2 ? ids[1] : null, img: imgs.length === 2 ? imgs[1] : null, name: titles.length === 2 ? titles[1] : null },
        played: !!score, hg: score ? +score[1] : null, ag: score ? +score[2] : null,
        decided: !score || +score[1] === +score[2] ? '' : /\b(so|bullīt|shoot)/.test(extra) ? 'SO' : /\b(ot|papild)/.test(extra) ? 'OT' : '',
        protocol: prot ? `${EHL}/protokols/${prot}` : null,
      });
    }
  }
  return games;
}

// the calendar remembers the chosen division in a cookie; without it the team filter can come back empty,
// so if the first try fails, switch to the team's division first and try again with that cookie
async function divisionCookie(divisionId) {
  try {
    const sw = await fetch(`${EHL}/switch/division/${divisionId}`, { headers: BROWSER_HEADERS, redirect: 'manual' });
    const all = (sw.headers.getSetCookie ? sw.headers.getSetCookie() : [sw.headers.get('set-cookie') || '']).filter(Boolean);
    return all.map(c => c.split(';')[0]).join('; ');
  } catch (e) { return ''; }
}
async function fetchTeamView(seasonTeamId, divisionId) {
  // the calendar's team filter: <select name="team_div_id"> (this season's team id), sent with search=search,
  // while the calendar is switched to the team's division (cookie)
  const body = () => new URLSearchParams({ team_div_id: seasonTeamId, arena: '', month: '', search: 'search' });
  const cookie = divisionId ? await divisionCookie(divisionId) : '';
  const html = await getHtml(CALENDAR_URL + '?_cb=' + Date.now(), { method: 'POST', body: body(),
    headers: { ...BROWSER_HEADERS, 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}) } });
  const teamId = seasonTeamId;
  if (!html.includes('id="main_calendar"') || !new RegExp(`value="${seasonTeamId}"\\s+selected`).test(html)) {
    console.log(`team view ${teamId}: page start:`, html.replace(/\s+/g, ' ').slice(0, 300));
    throw new Error('response did not look like the team-filtered view');
  }
  const games = parseTeamView(html);
  // check: every game row on the page should have become a game; log any that didn't, so they can be fixed
  const rows = [...html.matchAll(/<tr class="div_[^"]*">([\s\S]*?)<\/tr>/g)].map(m => m[1]);
  if (rows.length !== games.length) {
    const txt = s => s.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
    console.log(`team view ${seasonTeamId}: ${rows.length} game rows on the page, ${games.length} read. Rows:`);
    rows.forEach((row, i) => console.log(`  row ${i + 1}: ${txt(row).slice(0, 140)}${/protokols\/(\d+)/.test(row) ? ' · protokols ' + row.match(/protokols\/(\d+)/)[1] : ''}`));
    const days = [...html.matchAll(/<div class="day">([\s\S]*?)<\/div>/g)].map(m => txt(m[1]));
    console.log(`  days on the page: ${days.join(' | ')}`);
  }
  { const today = new Date().toISOString().slice(0, 10), odd = games.filter(g => g.date && g.date < today && !g.played);
    if (odd.length) console.log(`team view ${seasonTeamId}: ${odd.length} past game(s) without a result: ` + odd.map(g => `${g.date} ${g.home.abbr}-${g.away.abbr}${g.protocol ? ' (' + g.protocol.split('/').pop() + ')' : ''}`).join(', ')); }
  if (!games.length) {
    const i = html.indexOf('<tr class="div_');
    console.log(`team view ${teamId}: no game rows parsed; sample:`, i >= 0 ? html.slice(i, i + 500).replace(/\s+/g, ' ') : '(no div_ rows at all)');
  }
  return games;
}

const mostCommonAbbr = games => {
  const n = {}; games.forEach(g => [g.home.abbr, g.away.abbr].forEach(a => n[a] = (n[a] || 0) + 1));
  return Object.entries(n).sort((a, b) => b[1] - a[1])[0]?.[0] || null;
};


// the biggest version of an EHL team logo that exists (the site keeps several sizes)
const LOGO_CACHE = {};
async function ehlLogo(img) {
  if (LOGO_CACHE[img]) return LOGO_CACHE[img];
  for (const size of ['px150', 'px100', 'px50']) {
    const url = `${EHL}/uploads/team/${size}/team_${img}.png`;
    try { const res = await fetch(url, { method: 'HEAD', headers: BROWSER_HEADERS }); if (res.ok) return (LOGO_CACHE[img] = url); } catch (e) {}
  }
  return (LOGO_CACHE[img] = `${EHL}/uploads/team/px50/team_${img}.png`);
}
async function fetchClubTeams(previous) {
  const prev = previous || {};
  let dir = {};
  try { dir = await fetchTeamDirectory(); } catch (err) { console.error('team directory failed:', err.message); }
  const byName = n => Object.keys(dir).find(id => plain(dir[id]) === plain(n));
  const out = {};
  for (const t of CLUB_TEAMS) {
    const id = t.fallbackId || prev[t.div]?.id || byName(t.name);   // club id (the dropdown now lists season ids)
    const seasonId = byName(t.name) || t.seasonId;                  // this season's team id, for the calendar filter
    if (!id) { console.error(`club ${t.div}: team id not found (no "${t.name}" in the dropdown) - keeping previous`); if (prev[t.div]) out[t.div] = prev[t.div]; continue; }
    try {
      const games = (await fetchTeamView(seasonId, t.divisionId)).filter(g => !/-07-/.test(g.date) || g.played);   // 1 July = placeholder date
      const abbr = mostCommonAbbr(games);
      const today = new Date().toISOString().slice(0, 10);
      const next = games.filter(g => !g.played && g.date && g.date >= today).sort((a, b) => a.date < b.date ? -1 : 1)[0];
      let opponent = prev[t.div]?.opponent || null;
      if (next) {
        const opp = next.home.abbr === abbr ? next.away : next.home;
        const oppName = opp.name ? niceName(opp.name) : (opp.id && dir[opp.id]) ? niceName(dir[opp.id]) : (TEAM_ABBR[opp.abbr] || opp.abbr);
        let oppGames = [];
        if (opp.img || opp.id) { try { oppGames = (await fetchTeamView(opp.img || opp.id, t.divisionId)).filter(g => g.played); } catch (e) { console.error(`club ${t.div}: opponent view failed:`, e.message); } }
        opponent = { id: opp.id, abbr: opp.abbr, name: oppName, games: oppGames };
      }
      // names for every team id seen, so the page can show full names instead of abbreviations
      const names = {};
      games.concat(opponent?.games || []).forEach(g => [g.home, g.away].forEach(s => { if (s.name) names[s.abbr] = niceName(s.name); else if (s.id && dir[s.id]) names[s.abbr] = niceName(dir[s.id]); }));
      // logos: a file in the logos folder named after the team wins (logos/kalniesi.png), otherwise the EHL logo
      const logos = {};
      const fileSlug = n => plain(n).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      for (const g of games.concat(opponent?.games || [])) for (const s of [g.home, g.away]) {
        if (logos[s.abbr] || s.abbr === abbr) continue;
        const nm = names[s.abbr] || (opponent && opponent.abbr === s.abbr ? opponent.name : null);
        const own = nm && fs.existsSync(path.join(__dirname, 'logos', fileSlug(nm) + '.png')) ? `logos/${fileSlug(nm)}.png` : null;
        if (own) logos[s.abbr] = own;
        else if (s.img) logos[s.abbr] = await ehlLogo(s.img);
      }
      out[t.div] = { div: t.div, id, name: t.name, slug: t.slug, abbr, games, opponent, names, logos, fetchedAt: new Date().toISOString() };
      console.log(`club ${t.div}: id ${id} (${abbr}), ${games.filter(g => g.played).length} played, ${games.filter(g => !g.played).length} upcoming` +
        (opponent ? `, next opponent ${opponent.name} (${opponent.games.length} results)` : ''));
    } catch (err) {
      console.error(`club ${t.div}: failed, keeping previous:`, err.message);
      if (prev[t.div]) out[t.div] = prev[t.div];
    }
  }
  return out;
}

// E7 / E9 players with birthdays and name days (E5 already has these from the roster sheet).
// Team pages are re-read once a day; each player's profile is only opened once, ever.
async function fetchTeamRosters(club, previous) {
  const prev = previous || { people: {}, teams: {} };
  const out = { people: { ...(prev.people || {}) }, teams: { ...(prev.teams || {}) }, fetchedAt: prev.fetchedAt || null, slugFix: 1 };
  const complete = ['E5', 'E7', 'E9'].every(d => ((prev.teams || {})[d] || []).length) && Object.values(prev.people || {}).every(p => p.v === 3) && prev.slugFix === 1;
  if (complete && prev.fetchedAt && Date.now() - new Date(prev.fetchedAt) < 20 * 3600 * 1000) { console.log('team rosters: fresh (less than a day old), skipped'); return prev; }
  let list = {};
  try { list = JSON.parse(fs.readFileSync(path.join(__dirname, 'namedays.json'), 'utf8')); } catch (e) {}
  const plainList = {}; Object.entries(list).forEach(([n, d]) => { if (!plainList[plain(n)]) plainList[plain(n)] = d; });
  for (const div of ['E5', 'E7', 'E9']) {   // E5: only to know who is on this season's team (Roster tab)
    const team = club[div];
    if (!team) continue;
    try {
      const html = await getHtml(`${EHL}/komandas/${CLUB_TEAMS.find(t => t.div === div).slug}/${team.id}`);
      // player links are relative (/personas/name/personId/teamSeasonId). The page also lists other teams'
      // top scorers in a sidebar, so keep only links with this team's own season id (the most common one).
      const all = [...html.matchAll(/href="(?:https?:\/\/ehl\.entuziasti\.com)?\/personas\/([^\/"]+)\/(\d+)\/(\d+)"/g)];   // any name slug (e.g. "...-jr.")
      const cnt = {}; all.forEach(m => cnt[m[3]] = (cnt[m[3]] || 0) + 1);
      const ownTeam = Object.entries(cnt).sort((x, y) => y[1] - x[1])[0]?.[0];
      const links = [...new Set(all.filter(m => m[3] === ownTeam).map(m => `${EHL}/personas/${m[1]}/${m[2]}/${m[3]}`))];
      if (!links.length) console.log(`team roster ${div}: no player links found; sample:`, (html.match(/personas[^"]{0,80}/) || ['(none)'])[0]);
      const ids = [];
      for (const url of links) {
        const pid = url.match(/\/personas\/[^\/]+\/(\d+)/)[1];
        ids.push(pid);
        if (out.people[pid] && out.people[pid].v === 3) continue;   // v3 = also has height / weight / hand / photo
        try {
          const ph = await getHtml(url);
          const nm = (ph.match(/<h1[^>]*>\s*([^<]{3,60}?)\s*<\/h1>/) || ph.match(/<h2[^>]*class="[^"]*name[^"]*"[^>]*>\s*([^<]{3,60}?)\s*<\/h2>/) || [])[1];
          const slugName = decodeURIComponent(url.match(/\/personas\/([^\/]+)\//)[1]).split('-').filter(Boolean).map(w => w[0].toUpperCase() + w.slice(1)).join(' ');
          const b = ph.match(/Dzim\S*\s+dati[\s\S]{0,300}?(\d{1,2})\.(\d{1,2})\.(\d{4})/i);
          // profile table rows look like <td>Augums</td><td>187&nbsp;cm</td>
          const field = label => { const m = ph.match(new RegExp(`<td>\\s*${label}\\s*</td>\\s*<td>([\\s\\S]*?)</td>`, 'i'));
            return m ? m[1].replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim() : ''; };
          const hgt = (field('Augums').match(/\d{3}/) || [])[0], wgt = (field('Svars').match(/\d{2,3}/) || [])[0];
          const hand = field('Nūjas satvēriens'), posTxt = field('Pozīcija');
          const img = (ph.match(/<img src="(\/uploads\/player\/px\d+\/player_\d+\.jpg[^"]*)"[^>]*class="player-img"/) || [])[1];
          out.people[pid] = { name: nm ? niceName(nm) : slugName, ehl: url,
            birthday: b ? `${b[3]}-${b[2].padStart(2, '0')}-${b[1].padStart(2, '0')}` : null,
            height: hgt ? hgt + 'cm' : null, weight: wgt ? wgt + 'kg' : null,
            hand: /^kreis/i.test(hand) ? 'LEFT' : /^lab/i.test(hand) ? 'RIGHT' : null,
            pos: /uzbr/i.test(posTxt) ? 'F' : /aizs/i.test(posTxt) ? 'D' : /v.rtsarg/i.test(posTxt) ? 'G' : null,
            photo: img ? EHL + img : null, v: 3 };
        } catch (e) { /* try again next day */ }
      }
      // name days from the official list (exact name first, then the same name without accents)
      ids.forEach(pid => { const p = out.people[pid]; if (!p) return; const first = p.name.split(' ')[0];
        const d = list[first] || plainList[plain(first)]; p.nameDay = d ? { d } : { d: '05-22', special: true }; });
      out.teams[div] = ids.filter(pid => out.people[pid]);
      console.log(`team roster ${div}: ${out.teams[div].length} players, ${out.teams[div].filter(pid => out.people[pid].birthday).length} with birthdays`);
    } catch (err) { console.error(`team roster ${div} failed, keeping previous:`, err.message); }
  }
  out.fetchedAt = new Date().toISOString();
  return out;
}

// ---------- Calendar tab data: birthdays, name days, extra practices ----------
// Extra or cancelled practices: the "Practice" tab of the same Google Sheet. The tab's id (gid) is looked up
// by its name on the sheet's published page, so nothing has to be pasted here. Columns (row 1):
// Datums | Laiks | Halle | Piezīme | Atcelts   (Atcelts: "jā" = the regular practice that day is cancelled)
const PRACTICE_TAB_NAME = 'Practice';
const PRACTICES_CSV_URL = '';   // optional: a direct published CSV link overrides the lookup

async function practicesCsvUrl() {
  if (PRACTICES_CSV_URL) return PRACTICES_CSV_URL;
  const base = CSV_URLS.data.split('/pub?')[0];   // same published spreadsheet as the game data
  const html = await (await fetch(base + '/pubhtml?_cb=' + Date.now())).text();
  const esc = PRACTICE_TAB_NAME.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = html.match(new RegExp(`sheet-button-(\\d+)"[^>]*>\\s*<a[^>]*>\\s*${esc}\\s*<`, 'i'))
    || html.match(new RegExp(`name:\\s*"${esc}"[^}]*?gid:\\s*"(\\d+)"`, 'i'))
    || html.match(new RegExp(`gid=(\\d+)[^>]*>\\s*${esc}\\s*<`, 'i'));
  if (!m) {
    const tabs = [...html.matchAll(/sheet-button-\d+"[^>]*>\s*<a[^>]*>([^<]+)</g)].map(x => x[1].trim());
    throw new Error(`no published tab named "${PRACTICE_TAB_NAME}" (published tabs: ${tabs.join(', ') || 'none found'}) - check File > Share > Publish to web`);
  }
  return `${base}/pub?gid=${m[1]}&single=true&output=csv`;
}

async function fetchPracticeExtras(previous) {
  try {
    const url = await practicesCsvUrl();
    const res = await fetch(url + '&_cb=' + Date.now());
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const text = await res.text();
    const rows = csvToObjects(text).map(r => { const o = {}; Object.entries(r).forEach(([k, v]) => o[String(k).trim().toLowerCase()] = String(v ?? '').trim()); return o; });
    const col = (r, ...names) => { for (const n of names) if (r[n] != null && r[n] !== '') return r[n]; return ''; };
    const toIso = v => {
      v = String(v || '').trim();
      const m = v.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})$/);
      if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
      return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
    };
    const list = rows.map(r => ({ date: toIso(col(r, 'datums', 'date')), time: col(r, 'laiks', 'time'), rink: col(r, 'halle', 'rink'),
      note: col(r, 'piezīme', 'piezime', 'note'), cancelled: /^(j|y|x|atc)/i.test(col(r, 'atcelts', 'cancelled')) })).filter(x => x.date);
    console.log(`practices: ${list.filter(x => !x.cancelled).length} extra, ${list.filter(x => x.cancelled).length} cancelled (from the "${PRACTICE_TAB_NAME}" tab)`);
    return list;
  } catch (err) {
    console.error('practices sheet failed, keeping previous list:', err.message);
    return previous || [];
  }
}

(async () => {
  const file = path.join(__dirname, 'static-data.json');
  const STATIC = JSON.parse(fs.readFileSync(file, 'utf8'));

  const [d, p, r] = await Promise.all([
    get(CSV_URLS.data, 'data'), get(CSV_URLS.playerStats, 'playerStats'), get(CSV_URLS.roster, 'roster'),
  ]);

  const boxscores = buildBoxscores(csvToObjects(d), STATIC.team, STATIC.situations || {});
  const { skaterRows, goalieRows } = buildPlayers(csvToObjects(p), boxscores, STATIC.gaOverrides || {});
  const roster = buildRoster(csvToObjects(r));

  if (boxscores.length < STATIC.boxscores.length) throw new Error('fewer games than the current file - aborting');
  if (skaterRows.length < 0.98 * STATIC.skaterRows.length) throw new Error('player rows look incomplete - aborting');
  const badRows = skaterRows.filter(x => !/^[123](LW|C|RW|LD|RD)$/.test(x.lineSlot || '')).length;
  if (badRows > 0.02 * skaterRows.length) throw new Error('player rows have an unexpected format - aborting');

  // an outer safety net around BOTH of these: even a bug neither function's own try/catch
  // anticipates must never stop the real game/player data above from being saved
  let leagueTable = STATIC.leagueTable, upcomingGames = STATIC.upcomingGames;
  try { leagueTable = await fetchLeagueTable(STATIC.leagueTable); }
  catch (err) { console.error('league table: unexpected error, keeping previous value:', err.message); }

  const finalRoster = roster.length ? roster : STATIC.roster;
  let birthdays = STATIC.birthdays, nameDays = STATIC.nameDays, practiceExtras = STATIC.practiceExtras;
  try { birthdays = await fetchBirthdays(finalRoster, STATIC.birthdays); }
  catch (err) { console.error('birthdays: unexpected error, keeping previous value:', err.message); }
  try { nameDays = buildNameDays(finalRoster); }
  catch (err) { console.error('name days: could not build (is namedays.json in the repo?):', err.message); }
  try { practiceExtras = await fetchPracticeExtras(STATIC.practiceExtras); }
  catch (err) { console.error('practices: unexpected error, keeping previous value:', err.message); }

  // home page: E7 / E9 tables, all three teams' games and opponents, E7 / E9 players
  const leagueTables = { ...(STATIC.leagueTables || {}), E5: leagueTable };
  const crossHtml = {};
  for (const t of CLUB_TEAMS.filter(t => t.div !== 'E5')) {
    try {
      const cookie = await divisionCookie(t.divisionId);
      const html = await getHtml(`${EHL}/statistika/tabula?_cb=${Date.now()}`, { headers: { ...BROWSER_HEADERS, ...(cookie ? { Cookie: cookie } : {}) } });
      crossHtml[t.div] = html;
      // only E7 is one long cross table; E9 has groups, which the normal reader below handles
      const cross = t.div !== 'E7' || !/standings-table-teams/.test(html) ? null : parseCrossTable(html, t.divisionId);
      if (cross) { leagueTables[t.div] = { divisions: [{ division: t.div, teams: cross }], fetchedAt: new Date().toISOString() }; console.log(`league table ${t.div}: ${cross.length} teams (cross table)`); continue; }
    } catch (e) { console.error(`league table ${t.div} (cross table):`, e.message); }
    try { leagueTables[t.div] = await fetchLeagueTable(leagueTables[t.div], t.divisionId, t.div); }
    catch (err) { console.error(`league table ${t.div}: unexpected error, keeping previous value:`, err.message); }
  }
  // E5 upcoming games: the team calendar read for the home page (club.E5) has the whole schedule, while the older
  // E5 reader often falls back to the site's header strip, which only shows the next few days. Use the full one.
  const fromClub = (c) => {
    const e5 = c && c.E5; if (!e5 || !e5.games) return null;
    const MON = ['Janvāris','Februāris','Marts','Aprīlis','Maijs','Jūnijs','Jūlijs','Augusts','Septembris','Oktobris','Novembris','Decembris'];
    const WD = ['Svētdiena','Pirmdiena','Otrdiena','Trešdiena','Ceturtdiena','Piektdiena','Sestdiena'];
    const today = new Date().toISOString().slice(0, 10);
    const fut = e5.games.filter(g => !g.played && g.date && g.date >= today).sort((a, b) => a.date < b.date ? -1 : 1);
    if (!fut.length) return null;
    return fut.map(g => { const [y, m, d] = g.date.split('-').map(Number), home = g.home.abbr === e5.abbr, o = home ? g.away : g.home;
      return { date: `${d}. ${MON[m - 1]}`, weekday: WD[new Date(y, m - 1, d).getDay()], time: g.time || '', arena: g.arena || '',
        opponent: TEAM_ABBR[o.abbr] || (e5.names || {})[o.abbr] || o.abbr, isHome: home, protocol: g.protocol || null, fetchedAt: new Date().toISOString() }; });
  };
  let leagueStats = STATIC.leagueStats;
  try { leagueStats = await fetchTeamStats(STATIC.leagueStats, '400', 'E5'); }
  catch (err) { console.error('team stats: unexpected error, keeping previous value:', err.message); }
  // (automatic EHL logo downloads are off: the workflow doesn't save new files in the logos folder,
  //  so those copies never reached the site. Logos come from the files you upload to the folder.)
  let club = STATIC.club, teamRosters = STATIC.teamRosters;
  try { club = await fetchClubTeams(STATIC.club); }
  catch (err) { console.error('club teams: unexpected error, keeping previous value:', err.message); }
  try { teamRosters = await fetchTeamRosters(club || {}, STATIC.teamRosters); }
  catch (err) { console.error('team rosters: unexpected error, keeping previous value:', err.message); }
  // E7 / E9 team stats (S, SA, PIM, PP%, PK%, FOW%) from the same EHL page as E5
  const clubTeamStats = { ...(STATIC.clubTeamStats || {}) };
  for (const [div, id] of [['E7', '402'], ['E9', '404']]) {
    try { clubTeamStats[div] = await fetchTeamStats(clubTeamStats[div], id, div); } catch (err) { console.error(`team stats ${div}:`, err.message); }
  }
  // E7 / E9 protocols. Which games: the protocol links in the team calendar (club) and in the cross table.
  // A protocol is read again while its game is recent (corrections) or not finished; older ones are kept.
  const OUR_CLUB = { E7: '334', E9: '527' };
  const clubGames = { ...(STATIC.clubGames || {}) }, clubPlayers = { ...(STATIC.clubPlayers || {}) };
  for (const div of ['E7', 'E9']) {
    try {
      const known = {}; (clubGames[div] || []).forEach(gm => known[gm.protocol] = gm);
      const urls = new Set();
      ((club && club[div] && club[div].games) || []).forEach(gm => { if (gm.protocol) urls.add(gm.protocol); });
      Object.entries(crossTableProtocols(crossHtml[div] || '')).forEach(([pid, ids]) => { if (ids.includes(OUR_CLUB[div])) urls.add(`${EHL}/protokols/${pid}`); });
      const todayIso = new Date().toISOString().slice(0, 10), weekAgo = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
      let read = 0;
      for (const url of urls) {
        const old = known[url];
        if (old && old.v === 4 && old.played && old.date < weekAgo) continue;   // finished, settled, read with the current reader
        // a game still to come: read it again at most once a day, because EHL moves dates (a game first listed on
        // 1 July, EHL's placeholder, gets its real date later)
        if (old && !old.played && old.date > todayIso && old.readAt && Date.now() - Date.parse(old.readAt) < 20 * 3600e3) continue;
        try { const gm = parseProtocol(await getHtml(url), url, OUR_CLUB[div]); if (gm) { gm.readAt = new Date().toISOString(); known[url] = gm; read++; } } catch (e) { /* keep the old copy */ }
      }
      // goal times in the game video: EHL now lists every goal in the YouTube description
      // ("26:02 Vārti 1:0 · LV2 · #15 ..."). Recent games are checked until all their goals have a time,
      // because the description is often filled in a day or two after the game.
      const monthAgo = new Date(Date.now() - 45 * 864e5).toISOString().slice(0, 10);
      for (const gm of Object.values(known)) {
        if (!gm || !gm.played || !gm.video || gm.date < monthAgo || !(gm.goals || []).length) continue;
        if (gm.goals.every(x => x.video || x.period > 4)) continue;
        try { if (await addGoalVideos(gm)) console.log(`video times ${div} ${gm.date}: ${gm.goals.filter(x => x.video).length}/${gm.goals.length} goals`); }
        catch (e) { console.error(`video times ${div} ${gm.date}:`, e.message); }
      }
      // earlier seasons, collected once by the "Collect EHL history" job
      try {
        const hist = JSON.parse(fs.readFileSync(path.join(__dirname, 'history', 'club-games.json'), 'utf8'))[div] || [];
        hist.forEach(gm => { if (gm && gm.protocol && !known[gm.protocol]) known[gm.protocol] = gm; });
      } catch (e) { /* no history yet */ }
      clubGames[div] = Object.values(known).filter(gm => gm && gm.date).sort((a, b) => a.date < b.date ? -1 : 1);
      // player totals from the protocols (games played, goals, assists, penalty minutes, last number and position)
      const tot = {};
      const seasonOf = d => { const [y, m] = d.split('-').map(Number); return m >= 8 ? y : y - 1; };
      const curSeason = Math.max(...clubGames[div].filter(gm => gm.played).map(gm => seasonOf(gm.date)), 0);
      clubGames[div].filter(gm => gm.played && seasonOf(gm.date) === curSeason).forEach(gm => gm.players.forEach(p => {
        const k = p.pid || p.name, t = tot[k] || (tot[k] = { name: p.name, ehl: p.ehl, pos: p.pos, nr: p.nr, gp: 0, g: 0, a: 0, pim: 0 });
        t.gp++; t.g += p.g; t.a += p.a; t.pim += p.pim; t.nr = p.nr ?? t.nr; t.pos = p.pos || t.pos; }));
      clubPlayers[div] = Object.values(tot);
      // results and games from the protocols, so scores stay current even when the team calendar can't be read
      if (club && club[div]) {
        const byProt = {}; (club[div].games || []).forEach(gm => { if (gm.protocol) byProt[gm.protocol] = gm; });
        clubGames[div].forEach(gm => {
          const row = byProt[gm.protocol] || {};
          // games still to come: the team calendar (read fresh every run) knows the current date, time and rink
          const fresh = !gm.played && row.date;
          Object.assign(row, { date: fresh ? row.date : gm.date, time: (fresh && row.time) || gm.time || row.time, arena: (fresh && row.arena) || gm.arena || row.arena, home: { ...(row.home || {}), abbr: gm.home.abbr, id: gm.home.id },
            away: { ...(row.away || {}), abbr: gm.away.abbr, id: gm.away.id }, played: gm.played, hg: gm.hg, ag: gm.ag, protocol: gm.protocol });
          if (!byProt[gm.protocol]) club[div].games.push(row);
          club[div].names = club[div].names || {};
          if (gm.home.name) club[div].names[gm.home.abbr] = club[div].names[gm.home.abbr] || gm.home.name;
          if (gm.away.name) club[div].names[gm.away.abbr] = club[div].names[gm.away.abbr] || gm.away.name;
        });
      }
      console.log(`protocols ${div}: ${read} read this run, ${clubGames[div].length} games, ${clubPlayers[div].length} players`);
    } catch (err) { console.error(`protocols ${div} failed, keeping previous:`, err.message); }
  }
  // every logo in the logos folder, by a simplified name (no accents, case, spaces or punctuation), so a file
  // like "APARĀTI.png" or "ICE WOLVES_CLUBZONE.LV.png" is found for "Aparāti" / "Ice Wolves / Clubzone.lv"
  const logoFiles = {};
  try {
    const keyOf = n => plain(n).replace(/[^a-z0-9]+/g, '');
    fs.readdirSync(path.join(__dirname, 'logos')).filter(f => /\.(png|jpe?g|webp|svg)$/i.test(f))
      .forEach(f => { const k = keyOf(f.replace(/\.[^.]+$/, '')); if (!logoFiles[k]) logoFiles[k] = 'logos/' + encodeURIComponent(f); });
    console.log(`logo files: ${Object.keys(logoFiles).length}`);
  } catch (err) { console.error('logo files:', err.message); }
  let clubLineups = STATIC.clubLineups;
  try { clubLineups = await fetchClubLineups(STATIC.clubLineups, Object.fromEntries(['E7', 'E9'].map(d => [d, new Set((clubGames[d] || []).map(g => g.date))]))); } catch (err) { console.error('lineups II/III:', err.message); }
  const fullE5 = fromClub(club);
  if (fullE5) { upcomingGames = fullE5; console.log(`upcoming E5: ${fullE5.length} games from the team calendar`); }

  delete STATIC.pageSamples;   // old debug copies of EHL pages, no longer kept
  const updated = { ...STATIC, boxscores, skaterRows, goalieRows, roster: finalRoster,
                     leagueTable, leagueTables, leagueStats, clubTeamStats, clubGames, clubPlayers, clubLineups, logoFiles, club, runLog: RUN_LOG.slice(-400), teamRosters, upcomingGames, birthdays, nameDays, practiceExtras, lastRefreshed: new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(updated) + '\n');
  console.log(`updated static-data.json: ${boxscores.length} games, latest ${boxscores[boxscores.length - 1].date}`);
})().catch(err => { console.error('refresh failed, static-data.json left unchanged:', err.message); process.exit(1); });

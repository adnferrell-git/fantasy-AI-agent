// server.js - THE DYNASTY front office. Run: node server.js  (Node 18+, no installs)
// Optional: set ANTHROPIC_API_KEY to wake up the AI staff.
const http = require('http'), fs = require('fs');
const USERNAME = 'AFERR', LEAGUE_NAME = 'THE DYNASTY';
// Pull just the key out, in case extra spaces or lines got pasted into the secret.
// Optional .env file next to this script (ANTHROPIC_API_KEY=sk-ant-...), so the staff can talk on this PC.
try { fs.readFileSync(require('path').join(__dirname, '.env'), 'utf8').split(/\r?\n/).forEach(l => { const m = l.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, ''); }); } catch {}
const RAWKEY = process.env.ANTHROPIC_API_KEY || '', KEY = (RAWKEY.match(/sk-ant-[A-Za-z0-9_-]+/) || [])[0] || RAWKEY.trim(), MODEL = process.env.MODEL || 'claude-sonnet-5-5';
const B = 'https://api.sleeper.app/v1';
const get = async p => { const r = await fetch(B + p); if (!r.ok) throw new Error(p + ' ' + r.status); return r.json(); };
let players = {}, S = null, brief = null, briefAt = 0;
// This week's NFL games from ESPN: who plays whom, kickoff times, and each game's real clock.
// gameMap[team] = { state: 'pre' | 'in' | 'post', left: share of the game still to play, 1 to 0 }.
let byeCache = { key: '', set: new Set() };
let oppMap = {}, kickMap = {}, gameMap = {}, gamesAt = 0, gamesTry = 0;
const teamAbbr = t => t.team.abbreviation === 'WSH' ? 'WAS' : t.team.abbreviation;
function gameClock(s) {
  const state = (s && s.type && s.type.state) || '';
  if (state !== 'in') return { state, left: state === 'post' ? 0 : 1 };
  const q = +s.period || 1, clock = Math.min(Math.max(+s.clock || 0, 0), 900);
  return { state, left: q > 4 ? 0.05 : ((4 - q) * 900 + clock) / 3600 }; // overtime: a drive or two left
}
async function byeSet(season, wk) {
  const key = season + '-' + wk, now = Date.now();
  // The same week is loaded again too: every refresh while a game is on (or about to start), otherwise every 10 minutes,
  // so the clocks are real and a moved kickoff (flexed or postponed game) shows up.
  const on = Object.keys(kickMap).some(t => now > new Date(kickMap[t]).getTime() - 12e4 && (gameMap[t] || {}).state !== 'post');
  if (byeCache.key === key && now - gamesTry < (on ? 45e3 : 6e5)) return byeCache.set;
  gamesTry = now;
  try {
    if (wk >= 1 && wk <= 18) {
      const r = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?seasontype=2&week=${wk}`);
      const j = await r.json(), playing = new Set();
      const opp = {}, kick = {}, game = {};
      (j.events || []).forEach(e => (e.competitions || []).forEach(c => { const ab = (c.competitors || []).map(teamAbbr), gc = gameClock(c.status || e.status); ab.forEach(x => { playing.add(x); kick[x] = e.date; if (gc.state) game[x] = gc; }); if (ab.length === 2) { opp[ab[0]] = ab[1]; opp[ab[1]] = ab[0]; } }));
      if (playing.size >= 20) {
        oppMap = opp; kickMap = kick; gameMap = game; gamesAt = Date.now();
        const set = new Set();
        Object.values(players).forEach(p => { if (p.team && !playing.has(p.team)) set.add(p.team); });
        byeCache = { key, set };
        return set;
      }
    }
  } catch {}
  if (byeCache.key === key) return byeCache.set; // ESPN didn't answer: keep this week's last copy
  oppMap = {}; kickMap = {}; gameMap = {}; // a new week with no schedule yet: last week's kickoffs would be wrong
  return new Set();
}
// How much of a team's game is still to play (1 = all of it, 0 = over) and whether it's on right now.
// ESPN's clock when it's fresh. Without it, guess from the kickoff time (a game takes about 3h15).
const GAME_MS = 3.25 * 36e5;
function gameLeft(team, now = Date.now()) {
  const k = team && kickMap[team], g = gameMap[team];
  if (!k) return { left: 1, live: false };
  if (g && g.state === 'post') return { left: 0, live: false };
  const since = now - new Date(k).getTime();
  if (g && now - gamesAt < 3e5) {
    if (g.state === 'in') return { left: g.left, live: true };
    return { left: 1, live: since >= 0 && since < 9e5 }; // past kickoff but not started on ESPN yet: about to, or delayed
  }
  if (since < 0) return { left: 1, live: false };
  return since < GAME_MS ? { left: 1 - since / GAME_MS, live: true } : { left: 0, live: false };
}
// Which positions can fill a starting slot (for empty slots).
const FLEXPOS = { FLEX: ['RB', 'WR', 'TE'], SUPER_FLEX: ['QB', 'RB', 'WR', 'TE'], REC_FLEX: ['WR', 'TE'], WRRB_FLEX: ['WR', 'RB'] };
const SLOTNAME = { SUPER_FLEX: 'Superflex', REC_FLEX: 'WR/TE flex', WRRB_FLEX: 'W/R flex' };
const fitsSlot = (slot, pos) => !!pos && (slot === pos || (FLEXPOS[slot] || []).includes(pos));
const SERVER = require.main === module; // false when staff.js loads this file on GitHub
const alerted = new Set(), WEBHOOK = process.env.DISCORD_WEBHOOK || '';
async function ping(msg) { if (!WEBHOOK || !SERVER) return; try { await fetch(WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: msg }) }); } catch {} }

// ===== Scoreboard: every matchup for a week, with projections and a win chance =====
let LG = null;
const sbCache = {};
// Ruled out: these starters won't score, so they get no projection (Questionable and Doubtful can still play).
const RULED_OUT = ['Out', 'IR', 'PUP', 'Sus'];
const POSAVG = { QB: 17, RB: 11, WR: 11, TE: 8, K: 8, DEF: 7 };
// Normal CDF (Abramowitz-Stegun erf), for the win chance.
const phi = z => { const t = 1 / (1 + 0.3275911 * Math.abs(z) / Math.SQRT2), e = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-z * z / 2); return z >= 0 ? (1 + e) / 2 : (1 - e) / 2; };
// Playoff brackets (winners + losers/consolation), kept 10 minutes. Empty lists if Sleeper doesn't answer.
let brCache = { at: 0, id: '', W: [], L: [] };
async function brackets() {
  if (brCache.id === LG.id && Date.now() - brCache.at < 6e5) return brCache;
  try {
    const [W, L] = await Promise.all([get(`/league/${LG.id}/winners_bracket`), get(`/league/${LG.id}/losers_bracket`).catch(() => [])]);
    brCache = { at: Date.now(), id: LG.id, W: Array.isArray(W) ? W : [], L: Array.isArray(L) ? L : [] };
  } catch { brCache = { at: Date.now() - 5e5, id: LG.id, W: [], L: [] }; }
  return brCache;
}
async function scoreboard(week) {
  if (!LG) return { error: 'Still loading the league. Try again in a minute.' };
  const cur = LG.week, wk = Math.min(Math.max(+week || cur, 1), cur), past = wk < cur || !!LG.over;
  // A copy saved while this was still the current week (live, projections) is not reused once the week is over:
  // past weeks are fetched again as finals, then kept for 6 hours (Sleeper's stat corrections land a day or two later).
  const c = sbCache[wk];
  if (c && c.past === past && Date.now() - c.at < (past ? 6 * 36e5 : 25e3)) return { ...c.data, current: cur, over: !!LG.over };
  const mu = await get(`/league/${LG.id}/matchups/${wk}`);
  const user = {}; LG.users.forEach(x => user[x.user_id] = x);
  const ros = {}; LG.rosters.forEach(r => ros[r.roster_id] = r);
  const now = Date.now();
  let anyLive = false, anyLeft = false;
  const side = m => {
    const r = ros[m.roster_id] || {}, us = user[r.owner_id] || {}, md = us.metadata || {};
    const av = md.avatar || (us.avatar ? `https://sleepercdn.com/avatars/thumbs/${us.avatar}` : '');
    const st = r.settings || {}, pts = Math.round((m.custom_points != null ? m.custom_points : m.points || 0) * 100) / 100;
    let proj = 0, left = 0, vr = 0, live = false;
    (m.starters || []).forEach((id, i) => {
      const sp = +((m.starters_points || [])[i]) || 0;
      if (past || !id || id === '0') { proj += sp; return; }
      const p = pl(id), k = p.team && kickMap[p.team], gl = gameLeft(p.team, now);
      const s0 = statsFor({ ...p, opp: oppMap[p.team] }) || {}, avg = s0.avg != null ? +s0.avg : (POSAVG[p.pos] || 8);
      const bye = p.team && Object.keys(kickMap).length && !k;
      let rest = 0;
      if (bye || (RULED_OUT.includes(p.inj) && !sp)) rest = 0; // points already = he's playing, the status is just old
      else { rest = avg * gl.left; if (gl.live) live = true; }
      rest = Math.max(rest, 0); proj += sp + rest; left += rest; vr += (0.55 * rest) ** 2;
    });
    if (live) anyLive = true; if (left > 0.5) anyLeft = true;
    const lineup = (m.starters || []).map((id, i) => { if (!id || id === '0') return null; const p = pl(id); return { name: p.name, pos: p.pos, team: p.team, pts: Math.round((+((m.starters_points || [])[i]) || 0) * 100) / 100 }; }).filter(Boolean);
    return { owner: LG.owner[m.roster_id], team: md.team_name || '', avatar: av, mine: r.owner_id === LG.uid, lineup,
      record: `${st.wins || 0}-${st.losses || 0}${st.ties ? '-' + st.ties : ''}`, pts, proj: Math.round(proj * 10) / 10, left: Math.round(left * 10) / 10, vr, live };
  };
  const g = {}; (mu || []).forEach(m => { if (m.matchup_id != null) (g[m.matchup_id] = g[m.matchup_id] || []).push(m); });
  const games = Object.values(g).filter(x => x.length === 2).map(([x, y]) => {
    let a = side(x), b = side(y); if (b.mine) [a, b] = [b, a];
    const sd = Math.sqrt(a.vr + b.vr);
    const win = sd < 0.5 ? (a.proj > b.proj ? 1 : a.proj < b.proj ? 0 : 0.5) : phi((a.proj - b.proj) / sd);
    delete a.vr; delete b.vr;
    let pct = Math.round(win * 100); if (!past && (a.live || b.live)) pct = Math.min(Math.max(pct, 1), 99); // never 0 or 100 while it's still being played
    return { a, b, win: pct, mine: a.mine, live: !past && (a.live || b.live), ra: x.roster_id, rb: y.roster_id };
  }).sort((p, q) => q.mine - p.mine);
  const scored = games.some(x => x.a.pts + x.b.pts > 0);
  // 'live' only while a starter's game is on right now. Between game windows (Thursday night to Sunday, or Sunday
  // night to Monday) the week is 'between': points are in, more games to come, but nothing is being played.
  // Without kickoff times (ESPN down) we can't tell, so it stays 'live' like before.
  const known = Object.keys(kickMap).length > 0;
  const status = past ? 'final' : anyLive ? 'live' : scored && anyLeft ? (known ? 'between' : 'live') : scored ? 'final' : 'upcoming';
  if (!known && status === 'live') games.forEach(x => { x.live = true; });
  const next = past ? null : Object.values(kickMap).map(k => new Date(k).getTime()).filter(t => t > now).sort((p, q) => p - q)[0];
  const standings = LG.rosters.map(r => { const st = r.settings || {}; return { owner: LG.owner[r.roster_id], mine: r.owner_id === LG.uid, w: st.wins || 0, l: st.losses || 0, t: st.ties || 0,
    pf: Math.round(((st.fpts || 0) + (st.fpts_decimal || 0) / 100) * 10) / 10 }; }).sort((p, q) => q.w - p.w || p.l - q.l || q.pf - p.pf);
  // Playoff picture: how many teams get in, when it starts, and which round this week is (rounds are 1 week unless set otherwise).
  const po = LG.po || {};
  let round = po.start && wk >= po.start ? (po.oneWeek ? wk - po.start + 1 : Math.floor((wk - po.start) / 2) + 1) : 0;
  const playoffs = po.start ? { start: po.start, teams: po.teams, round } : null;
  if (round) {
    // Sleeper's brackets say which games are for the title and which are consolation; label each tile with it.
    const br = await brackets(), W = br.W, maxR = W.length ? Math.max(...W.map(e => +e.r || 0)) : 0;
    if (po.type === 1 && maxR) round = playoffs.round = Math.min(wk - po.start + 1, maxR); // only the final is 2 weeks
    const rName = r => r === maxR ? 'Championship' : r === maxR - 1 ? 'Semifinal' : r === maxR - 2 ? 'Quarterfinal' : 'Round ' + r;
    const same = (e, p, q) => (e.t1 === p && e.t2 === q) || (e.t1 === q && e.t2 === p);
    const find = (list, p, q) => list.find(e => +e.r === round && same(e, p, q)) || list.find(e => same(e, p, q));
    games.forEach(x => {
      const e = find(W, x.ra, x.rb), l = !e && find(br.L, x.ra, x.rb);
      if (e) { const pn = +e.p || 0; x.tag = pn > 1 ? { kind: 'place', text: `${pn === 3 ? '3rd' : pn + 'th'} place game` } : { kind: 'title', text: pn === 1 ? 'Championship' : rName(+e.r) }; }
      else if (l) x.tag = { kind: 'cons', text: 'Consolation' };
    });
    if (maxR && round <= maxR) playoffs.name = round === maxR ? 'Championship' : /final$/.test(rName(round)) ? rName(round) + 's' : rName(round);
    // Top seeds that skip this round: placed straight into next round's games (no game feeding that spot).
    const byes = [];
    W.filter(e => +e.r === round + 1).forEach(e => [['t1', 't1_from'], ['t2', 't2_from']].forEach(([t, f]) => { if (e[t] != null && !e[f]) byes.push(LG.owner[e[t]] || 'Team ' + e[t]); }));
    if (byes.length && W.some(e => +e.r === round)) playoffs.byes = byes;
  }
  games.forEach(x => { delete x.ra; delete x.rb; });
  const data = { week: wk, current: cur, over: !!LG.over, status, playoffs, next: next ? new Date(next).toISOString() : null, games, standings, updated: new Date().toISOString() };
  sbCache[wk] = { at: Date.now(), past, data };
  return data;
}

const TL_FILE = 'trade-log.json';
let TL = { done: [], trades: {} };
try { TL = JSON.parse(fs.readFileSync(TL_FILE, 'utf8')); } catch {}
async function updateTradeLog(id, wk, tm, nflWk) {
  try {
    for (let w = 1; w <= wk; w++) {
      if (TL.done.includes(w) && w < wk - 1 && w !== nflWk) continue;
      const txs = await get(`/league/${id}/transactions/${w}`);
      (txs || []).filter(t => t.type === 'trade' && t.status === 'complete').forEach(t => {
        const sides = {};
        const side = rid => (sides[rid] = sides[rid] || { owner: tm(rid), gets: [] });
        Object.entries(t.adds || {}).forEach(([p, rid]) => side(rid).gets.push(pl(p).name + ' (' + (pl(p).pos || '?') + ')'));
        (t.draft_picks || []).forEach(p => side(p.owner_id).gets.push(`${p.season} round ${p.round} pick`));
        TL.trades[t.transaction_id] = { week: w, created: t.created, sides: Object.values(sides) };
      });
      if (w < wk && !TL.done.includes(w)) TL.done.push(w);
    }
    fs.writeFileSync(TL_FILE, JSON.stringify(TL));
  } catch (e) { console.error('trade log failed:', e.message); }
  return Object.values(TL.trades).sort((a, b) => (b.created || 0) - (a.created || 0));
}

const statCache = {};
async function statLinesFor(season, wk, ids, rec) {
  try {
    if (wk <= 1) return [];
    const w = wk - 1, key = season + '-' + w;
    if (!statCache[key]) {
      let data = null;
      for (const u of [`https://api.sleeper.app/stats/nfl/${season}/${w}?season_type=regular`, `${B}/stats/nfl/regular/${season}/${w}`]) {
        try { const r = await fetch(u); if (r.ok) { data = await r.json(); if (data) break; } } catch {}
      }
      const map = {};
      if (Array.isArray(data)) data.forEach(x => { if (x && x.player_id && x.stats) map[x.player_id] = x.stats; });
      else if (data && typeof data === 'object') Object.entries(data).forEach(([k, v]) => { if (v && typeof v === 'object') map[k] = v.stats || v; });
      if (!Object.keys(map).length) return [];
      statCache[key] = map;
    }
    const map = statCache[key], pk = rec >= 1 ? 'pts_ppr' : rec >= 0.5 ? 'pts_half_ppr' : 'pts_std';
    const lines = [];
    for (const id of ids) {
      const st = map[id]; if (!st) continue;
      const n = k => +st[k] || 0, parts = [];
      if (n('pass_yd')) parts.push(`${n('pass_yd')} pass yds`);
      if (n('pass_td')) parts.push(`${n('pass_td')} pass TD`);
      if (n('rush_att') || n('rush_yd')) parts.push(`${n('rush_att')} car, ${n('rush_yd')} rush yds`);
      if (n('rec')) parts.push(`${n('rec')} rec, ${n('rec_yd')} rec yds`);
      const td = n('rush_td') + n('rec_td'); if (td) parts.push(`${td} TD`);
      if (n('fgm')) parts.push(`${n('fgm')} FG`);
      if (!parts.length) continue;
      lines.push(`WK${w} ${pl(id).name}: ${parts.join(', ')}` + (st[pk] != null ? ` (${st[pk]} pts)` : ''));
    }
    return lines.slice(0, 14);
  } catch { return []; }
}

let trendAt = 0, trendRaw = [];
async function trendingFreeAgents(rostered) {
  try {
    if (Date.now() - trendAt > 6e5) { trendRaw = await get('/players/nfl/trending/add?lookback_hours=48&limit=200'); trendAt = Date.now(); }
    // Most trending adds are already rostered in a full league, so look deep into the list.
    const hot = trendRaw.filter(x => !rostered.has(x.player_id)).map(x => ({ ...pl(x.player_id), adds: x.count }))
      .filter(p => FA_POS.includes(p.pos) && !p.inj).slice(0, 10);
    // Plus the best unrostered players by the film study, so the Scout sees real producers, not just hype.
    const seen = new Set(hot.map(p => p.id));
    return [...hot, ...bestFreeAgents(rostered).filter(p => !seen.has(p.id))];
  } catch { return bestFreeAgents(rostered); }
}
const FA_POS = ['QB', 'RB', 'WR', 'TE', 'K'];
let nameIdx = null;
function bestFreeAgents(rostered, n = 15) {
  const K = KNOW; if (!K || !players) return [];
  if (!nameIdx) {
    nameIdx = {};
    for (const [id, p] of Object.entries(players)) if (p.team && FA_POS.includes(p.position)) { const k = nkey(p.full_name || [p.first_name, p.last_name].join(' ')); if (!nameIdx[k]) nameIdx[k] = id; }
  }
  const out = [];
  for (const [k, s] of Object.entries(K.players)) {
    const id = nameIdx[k]; if (!id || rostered.has(id) || (s.games || 0) < 3) continue;
    const p = pl(id); if (!FA_POS.includes(p.pos) || ['Out', 'IR', 'PUP', 'Sus', 'Doubtful'].includes(p.inj)) continue;
    out.push({ ...p, adds: 0, ppr_avg: s.ppr_avg, ppr_last3: s.ppr_last3, score: (s.ppr_avg || 0) + (s.ppr_last3 || 0) });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, n).map(({ score, ...p }) => p);
}

// Sleeper's full player list (names, teams, injury status). Sleeper asks for at most one download a day, so the copy
// on disk is used until it's a day old. If Sleeper doesn't answer, the old copy is better than none (tried again in 10 min).
const DAY = 864e5;
let playersAt = 0;
async function loadPlayers() {
  let old = null, at = 0;
  try { at = fs.statSync('players.json').mtimeMs; old = JSON.parse(fs.readFileSync('players.json', 'utf8')); } catch {}
  if (old && Date.now() - at < DAY) { playersAt = at; return old; }
  try {
    const p = await get('/players/nfl');
    if (!p || !Object.keys(p).length) throw new Error('empty player list');
    playersAt = Date.now();
    try { fs.writeFileSync('players.json', JSON.stringify(p)); } catch (e) { console.error('could not save players.json:', e.message); }
    return p;
  } catch (e) {
    if (!old) throw e;
    console.error('player list not updated, using the last copy:', e.message);
    playersAt = Date.now() - DAY + 6e5;
    return old;
  }
}
// The app stays open on the PC for days, so the list is loaded again once it's a day old. Without this, injuries
// (and new teams) stayed stuck at whatever they were when the server started.
async function keepPlayersFresh() {
  if (Date.now() - playersAt < DAY) return;
  try { players = await loadPlayers(); nameIdx = allNames = null; }
  catch (e) { console.error('player list not updated:', e.message); playersAt = Date.now() - DAY + 6e5; } // keep the one in memory
}
const pl = id => {
  const p = players[id];
  return p ? { id, name: p.full_name || [p.first_name, p.last_name].join(' '), pos: p.position, team: p.team || 'FA', inj: p.injury_status || null, age: p.age } : { id, name: id };
};

// The fantasy season has an end: the last playoff week from the league settings (6 teams from Week 15 = Week 17).
// After it Sleeper's NFL week moves on (18, then starts over at 1 in the NFL playoffs and 0 in the offseason).
// Returns { last, over, off }: over = nothing left to play in this league; off = NFL offseason (also once the league
// is renewed for next year, when its lineups don't count yet). Same rule in watch.js.
function seasonEnd(lg, st) {
  const s = lg.settings || {}, start = +s.playoff_week_start || 0, n = +s.playoff_teams || 0, type = +s.playoff_round_type || 0;
  const rounds = n > 1 ? Math.ceil(Math.log2(n)) : 0; // round type 1 = 2-week final, 2 = every round is 2 weeks
  const last = start && rounds ? Math.min(start + (type === 2 ? rounds * 2 : rounds + (type === 1 ? 1 : 0)) - 1, 18) : 18;
  const t = st.season_type || 'regular';
  return { last, off: t === 'off', over: lg.status === 'complete' || (+s.last_scored_leg > 0 && (t === 'post' || t === 'off')) || (t === 'regular' && +st.week > last) };
}
// This season's THE DYNASTY; in the offseason, until it's renewed on Sleeper, last season's.
async function findLeague(u, st) {
  const named = l => l.name.toLowerCase() === LEAGUE_NAME.toLowerCase();
  const ls = await get(`/user/${u.user_id}/leagues/nfl/${st.season}`) || [];
  const now = ls.find(named); if (now) return now;
  const old = await get(`/user/${u.user_id}/leagues/nfl/${st.previous_season || st.season - 1}`).catch(() => null) || [];
  const lg = old.find(named) || ls[0] || old[0];
  if (!lg) throw new Error('no Sleeper league found for ' + USERNAME);
  return lg;
}

async function refresh() {
  const u = await get('/user/' + USERNAME), st = await get('/state/nfl');
  const lg = await findLeague(u, st), season = lg.season || st.season;
  // Season over: stay on the last fantasy week (its finals stay up) instead of following the NFL week to 18, 1 or 0.
  const { last, over, off } = seasonEnd(lg, st), nflWk = Math.max(+st.week || 1, 1);
  const id = lg.league_id, wk = over ? last : nflWk;
  const [users, rosters, mu, tx] = await Promise.all([
    get(`/league/${id}/users`), get(`/league/${id}/rosters`),
    get(`/league/${id}/matchups/${wk}`),
    over ? Promise.all([...new Set([last, nflWk])].map(w => get(`/league/${id}/transactions/${w}`).catch(() => []))).then(x => x.flat().filter(t => t && Date.now() - (t.status_updated || t.created) < 45 * 864e5))
      : get(`/league/${id}/transactions/${wk}`)]);
  const name = {}; users.forEach(x => name[x.user_id] = x.display_name);
  const owner = {}; rosters.forEach(r => owner[r.roster_id] = name[r.owner_id] || 'Team ' + r.roster_id);
  const ls0 = lg.settings || {};
  LG = { id, season, week: wk, over, uid: u.user_id, users, rosters, owner,
    po: { start: +ls0.playoff_week_start || 0, teams: +ls0.playoff_teams || 0, oneWeek: !+ls0.playoff_round_type, type: +ls0.playoff_round_type || 0 } };
  // Sleeper marks an empty starting spot as '0' (someone was dropped or traded and nobody was moved in).
  // Keep it as a named empty slot so the page and the staff see the hole instead of a player called "0".
  const SLOTS = (lg.roster_positions || []).filter(x => x !== 'BN' && x !== 'IR' && x !== 'TAXI');
  const emptySlot = (r, i) => { const slot = SLOTS[i] || 'FLEX', nm = SLOTNAME[slot] || slot;
    const n = (r.starters || []).slice(0, i).filter((x, j) => (!x || x === '0') && (SLOTS[j] || 'FLEX') === slot).length;
    return { id: '0', name: `Empty ${nm} slot${n ? ' ' + (n + 1) : ''}`, pos: slot, empty: true }; };
  const teams = rosters.map(r => ({
    owner: owner[r.roster_id], mine: r.owner_id === u.user_id,
    record: `${r.settings.wins}-${r.settings.losses}`,
    starters: (r.starters || []).map((x, i) => x && x !== '0' ? pl(x) : emptySlot(r, i)),
    bench: (r.players || []).filter(x => !(r.starters || []).includes(x)).map(pl)
  }));
  const bye = await byeSet(season, wk);
  await loadKnowledge(); await loadLessons();
  teams.forEach(t => [...t.starters, ...t.bench].forEach(p => { p.bye = bye.has(p.team); p.opp = oppMap[p.team] || null; p.kick = kickMap[p.team] || null; p.st = statsFor(p); }));
  // In playoff weeks Sleeper gives teams without a game matchup_id null: skip those (never pair them up).
  const g = {}; mu.forEach(m => { if (m.matchup_id != null) (g[m.matchup_id] = g[m.matchup_id] || []).push({ o: owner[m.roster_id], p: m.points }); });
  // Knocked out / missed the playoffs: Aiden's roster has no opponent this playoff week, so his lineup doesn't count.
  const myR = rosters.find(r => r.owner_id === u.user_id), myM = myR && mu.find(m => m.roster_id === myR.roster_id);
  const noGame = over || off || !!(LG.po.start && wk >= LG.po.start && myR && mu.length &&
    !(myM && myM.matchup_id != null && mu.some(m => m !== myM && m.matchup_id === myM.matchup_id)));
  // League champion: the title game (p 1 in Sleeper's winners bracket) once it has a winner. The HQ puts a trophy on the plaza.
  // Sleeper keeps last season's bracket, so it stays through the offseason until the league is renewed.
  let champ = null;
  if (LG.po.start && wk >= LG.po.start) {
    const e = (await brackets()).W.find(x => +x.p === 1 && x.w);
    if (e) { const r = rosters.find(x => x.roster_id === +e.w); champ = { owner: owner[e.w] || 'Team ' + e.w, runnerUp: e.l ? owner[e.l] || null : null, mine: !!r && r.owner_id === u.user_id }; }
  }
  const games = Object.values(g).filter(x => x.length === 2).map(([a, b]) => ({ a: a.o, ap: a.p, b: b.o, bp: b.p }));
  // Sleeper's trade deadline (settings.trade_deadline, a week; 99 or none = no deadline). Once the week is past it,
  // trades are locked until the season is over (dynasty leagues trade again in the offseason), so no offers to send.
  const tdl = +ls0.trade_deadline || 0, trade = { deadline: tdl > 0 && tdl < 99 ? tdl : null, closed: !over && !off && tdl > 0 && tdl < 99 && wk > tdl };
  const tm = id => owner[id] || 'Team ' + id;
  const moves = (tx || []).filter(t => t.status === 'complete').sort((a, b) => b.created - a.created).slice(0, 15).map(t =>
    `${t.type.toUpperCase()}: ` + [
      ...Object.entries(t.adds || {}).map(([p, r]) => `${tm(r)} adds ${pl(p).name}`),
      ...Object.entries(t.drops || {}).map(([p, r]) => `${tm(r)} drops ${pl(p).name}`)].join(', '));
  const injuries = teams.flatMap(t => [...t.starters, ...t.bench].filter(p => p.inj).map(p => ({ ...p, owner: t.owner, mine: t.mine })));
  const mine = teams.find(t => t.mine), bad = ['Questionable', 'Doubtful', 'Out', 'IR', 'PUP', 'Sus'];
  // Sleeper locks each player when his own game kicks off, so a swap is only possible while the starter's game
  // (or, for a bye, any game left this week) hasn't started, and only for bench players who haven't played yet.
  const now = Date.now(), started = t => !!t && now >= new Date(t).getTime();
  const kicks = Object.values(kickMap), weekOver = kicks.length > 0 && kicks.every(started);
  const canFix = p => p.bye ? !weekOver : !started(p.kick);
  const open = x => !x.inj && !x.bye && !started(x.kick), avg = x => (x.st && x.st.avg) || 0;
  const alerts = mine && !noGame ? mine.starters.filter(p => p.empty ? !weekOver : (p.bye || (p.inj && bad.includes(p.inj))) && canFix(p)).map(p => p.empty ? ({
    name: p.name, pos: p.pos, team: '', status: 'empty', empty: true,
    replacements: mine.bench.filter(x => fitsSlot(p.pos, x.pos) && open(x)).sort((a, b) => avg(b) - avg(a)).map(x => x.name) }) : ({ name: p.name, pos: p.pos, team: p.team, status: (p.inj && bad.includes(p.inj)) ? p.inj : 'on bye', replacements: mine.bench.filter(x => x.pos === p.pos && !x.inj && !x.bye && !started(x.kick)).map(x => x.name) })) : [];
  for (const a of alerts) { const k = a.name + a.status; if (!alerted.has(k)) { alerted.add(k); ping((a.empty ? `EMPTY SLOT on your team: nobody is starting at ${a.pos}.` : `INJURY on your team: ${a.name} (${a.pos}) is ${a.status}.`) + (a.replacements.length ? ` Bench option: ${a.replacements.join(', ')}` : ' No healthy bench player at that position.')); } }
  let lock = null;
  if (mine) {
    const ks = mine.starters.filter(p => p.kick && !p.bye).sort((a, b) => new Date(a.kick) - new Date(b.kick));
    if (ks.length) lock = { at: ks[0].kick, player: ks[0].name, team: ks[0].team };
    // lock = first kickoff (learn.js uses it); lock.next = the next starter still to kick off, for the countdown.
    const nx = ks.find(p => !started(p.kick));
    if (lock && nx && nx.kick !== lock.at) lock.next = { at: nx.kick, player: nx.name, team: nx.team };
    if (lock) lock.all = !nx;
  }
  if (lock) {
    // Warn before the next starter still to kick off (after Thursday's game that's Sunday's lock, not Thursday's).
    const L = lock.next || lock, mins = Math.round((new Date(L.at) - Date.now()) / 6e4), k = 'lock' + L.at;
    const hard = alerts.filter(a => a.status !== 'Questionable');
    if (mins > 0 && mins <= 180 && hard.length && !alerted.has(k)) {
      alerted.add(k);
      ping(`Lineup locks in ${mins} min (${L.player} kicks off ${L === lock ? 'first' : 'next'}). Still needs fixing: ` + hard.map(a => `${a.name} (${a.status})`).join(', '));
    }
  }
  const tradeLog = await updateTradeLog(id, wk, tm, nflWk);
  const tradeCounts = {}; tradeLog.forEach(t => t.sides.forEach(x => { tradeCounts[x.owner] = (tradeCounts[x.owner] || 0) + 1; }));
  const statLines = mine ? await statLinesFor(season, over ? wk + 1 : wk, [...mine.starters, ...mine.bench].map(p => p.id), (lg.scoring_settings || {}).rec) : [];
  const rostered = new Set(rosters.flatMap(r => [...(r.players || []), ...(r.reserve || []), ...(r.taxi || [])]));
  const scout = await trendingFreeAgents(rostered);
  S = { updated: new Date().toISOString(), me: (teams.find(t => t.mine) || {}).owner,
    league: { name: lg.name, season, week: wk, positions: lg.roster_positions, slots: (lg.roster_positions || []).filter(x => x !== 'BN' && x !== 'IR' && x !== 'TAXI'), ppr: (lg.scoring_settings || {}).rec },
    teams, games, moves, injuries, alerts, noGame, champ, over: over || off, trade, tradeLog: tradeLog.slice(0, 60), tradeCounts, statLines, scout, lock,
    film: KNOW ? { season: KNOW.season, through_week: KNOW.through_week, made: KNOW.made } : null };
}

// Nightly NFL film study from nfl_knowledge.py (data/nfl/knowledge.json), matched to Sleeper players by name.
const nkey = n => String(n || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '').split(/\s+/).filter(Boolean).join(' ');
const TEAMFIX = { LAR: 'LA' };
let KNOW = null, knowAt = 0;
const KNOW_URL = 'https://raw.githubusercontent.com/adnferrell-git/fantasy-AI-agent/main/data/nfl/knowledge.json';
async function loadKnowledge() {
  if (KNOW && Date.now() - knowAt < 6 * 36e5) return KNOW;
  // Use whichever copy is newer: the PC's data folder is never auto-updated, so a local copy would go stale.
  let local = null, remote = null;
  try { local = JSON.parse(fs.readFileSync('data/nfl/knowledge.json', 'utf8')); } catch {}
  try { const r = await fetch(KNOW_URL + '?t=' + Date.now()); if (r.ok) remote = await r.json(); } catch {}
  const age = k => [k.season || 0, k.through_week || 0, Date.parse(k.made || 0) || 0];
  const newer = (a, b) => { const x = age(a), y = age(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? a : b; return a; };
  const best = [local, remote].filter(k => k && k.players).reduce((a, b) => a ? newer(a, b) : b, null);
  if (best) KNOW = best;
  knowAt = Date.now(); return KNOW;
}
// What the staff learned from grading its own past calls (learn.js writes data/lessons.json on GitHub).
let LESSONS = null, lessonsAt = 0;
const LESSONS_URL = 'https://raw.githubusercontent.com/adnferrell-git/fantasy-AI-agent/main/data/lessons.json';
async function loadLessons() {
  if (LESSONS && Date.now() - lessonsAt < 36e5) return LESSONS;
  let local = null, remote = null;
  try { local = JSON.parse(fs.readFileSync('data/lessons.json', 'utf8')); } catch {}
  try { const r = await fetch(LESSONS_URL + '?t=' + Date.now()); if (r.ok) remote = await r.json(); } catch {}
  LESSONS = [local, remote].filter(Boolean).sort((a, b) => new Date(b.updated || 0) - new Date(a.updated || 0))[0] || null;
  lessonsAt = Date.now(); return LESSONS;
}
const lessonsCtx = () => LESSONS && { record: LESSONS.record, owner_habits: LESSONS.owner_habits, follow_rates: LESSONS.habits, lessons: LESSONS.lessons, recent_graded_calls: (LESSONS.log || []).slice(0, 10) };
const LEARN_RULE = ' staff_lessons is what this staff learned by grading its own past calls against real results and watching what the owner actually does: apply every lesson, avoid repeating calls that missed, and pitch advice in the way the owner is known to act on.';

// Film-study numbers for one player, plus how his opponent's defense ranks against his position.
function statsFor(p) {
  const K = KNOW; if (!K || !p || !p.name) return null;
  const k = K.players[nkey(p.name)];
  const d = p.opp && p.pos ? (K.defense_vs_pos[TEAMFIX[p.opp] || p.opp] || {})[p.pos] : null;
  if (!k && !d) return null;
  return { avg: k && k.ppr_avg, last3: k && k.ppr_last3, trend: k && k.trend, floor: k && k.ppr_floor, ceil: k && k.ppr_ceiling,
    tgt: k && k.target_share, tpg: k && k.targets_pg, car: k && k.carries_pg, snap: k && k.snap_pct, g: k && k.games, def: d && d.rank, defPts: d && d.ppr_allowed };
}
function nflFor(list) {
  const K = KNOW; if (!K) return null;
  const players = {}, def = {};
  list.forEach(p => {
    const k = K.players[nkey(p.name)];
    if (k) { const { name, pos, team, ...rest } = k; players[p.name] = rest; }
    if (p.opp && p.pos) { const d = (K.defense_vs_pos[TEAMFIX[p.opp] || p.opp] || {})[p.pos]; if (d) def[`${p.opp} vs ${p.pos}`] = d.rank; }
  });
  return { through_week: K.through_week, notes: K.notes, players, defense_rank_vs_pos: def };
}

// With no key on this PC, show the latest report the staff wrote on GitHub (they run there 24/7).
const REPORT_URL = 'https://raw.githubusercontent.com/adnferrell-git/fantasy-AI-agent/main/data/brief.json';
// Same pick as the HQ screens (newest of this folder's data/brief.json and GitHub's copy), so the welcome box
// still has a report when GitHub can't be reached, and never shows an older report than the wall screens.
async function githubBrief() {
  try {
    const b = await staffReport();
    if (b.error) return b;
    const when = new Date(b.made).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
    return { ...b, report: `(Staff report from ${when}) ${b.report || ''}` };
  } catch (e) { return { error: 'Could not load the staff report yet (' + e.message + ').' }; }
}

// The report the HQ wall screens show. With a key, the live brief this PC made; otherwise data/brief.json,
// whichever is newer: the copy in this folder (after a git pull) or the one on GitHub (the overnight staff run).
let ghReport = null, ghAt = 0, ghStatus = null;
const STATUS_URL = REPORT_URL.replace('brief.json', 'staff-status.json');
async function staffReport() {
  if (KEY && brief && !brief.error) return { ...brief, made: new Date(briefAt).toISOString(), source: 'live' };
  let local = null;
  try { local = { ...JSON.parse(fs.readFileSync('data/brief.json', 'utf8')), source: 'file' }; } catch {}
  if (!ghReport || Date.now() - ghAt > 3e5) {
    ghAt = Date.now();
    try { const r = await fetch(REPORT_URL + '?t=' + Date.now()); if (r.ok) ghReport = { ...(await r.json()), source: 'github' }; } catch {}
    try { const r = await fetch(STATUS_URL + '?t=' + Date.now()); if (r.ok) ghStatus = await r.json(); } catch {}
  }
  const best = [local, ghReport].filter(b => b && !b.error).sort((a, b) => new Date(b.made || 0) - new Date(a.made || 0))[0];
  if (!best) return { error: 'No staff report yet. The staff on GitHub writes one on its next run.' };
  // Say so when the staff has stopped updating. A one-off error only counts once the report is over 12 hours old.
  let st = ghStatus;
  if (!st) try { st = JSON.parse(fs.readFileSync('data/staff-status.json', 'utf8')); } catch {}
  const made = new Date(best.made || 0).getTime();
  const paused = st && st.ok === false && new Date(st.since).getTime() > made && (st.kind !== 'other' || Date.now() - made > 12 * 36e5);
  return paused ? { ...best, paused: { kind: st.kind, since: st.since } } : best;
}

async function makeBrief() {
  if (!KEY) return githubBrief();
  if (!S) return { error: 'Still loading the league. Try again in a minute.' };
  const me = S.teams.find(t => t.mine);
  const ctx = { league: S.league, my_team: me, games: S.games, recent_moves: S.moves, completed_trades: S.tradeLog.slice(0, 15), trade_counts: S.tradeCounts, free_agents_trending: S.scout, my_last_week_stats: S.statLines, my_alerts: S.alerts,
    ...(S.over ? { my_matchup: 'SEASON OVER: the fantasy season is finished, no lineup scores until next season. Give no start_sit calls or replacements; focus on trades and roster moves that build for next season.' } : S.noGame ? { my_matchup: 'NO GAME this week: the owner is out of the playoffs (or has a bye), so his lineup does not score. Give no start_sit calls or replacements; focus on waivers, drops and trades that build for next season.' } : {}),
    ...(S.trade && S.trade.closed ? { trade_deadline: `PASSED: the league's trade deadline was Week ${S.trade.deadline}, so trades are locked until the season is over. Return an empty trades list (no offers, no texts); focus on waivers and drops.` } : {}),
    other_teams: S.teams.filter(t => !t.mine).map(t => ({ owner: t.owner, record: t.record, starters: t.starters, bench: t.bench })),
    nfl_data: nflFor([...me.starters, ...me.bench, ...S.scout, ...S.teams.filter(t => !t.mine).flatMap(t => [...t.starters, ...t.bench])]), staff_lessons: lessonsCtx() };
  const system = 'You run the front office of a fantasy football team: Head Coach (lineups), Assistant Coach (briefs the owner, who is the GM making the moves in Sleeper), Scout (bench, waivers), Analyst (trades), Manager (negotiation). Owner profile: likes small safe trades, packages bench depth with a good starter to land a star, picks the higher floor in close matchups but goes high ceiling when a big underdog, and only wants trades that clearly improve his team and are clear wins for the other owner (the league is stingy). Explain the why using the data given plus real NFL knowledge; never invent stats. Go deep: every why is 2-3 sentences that cite the real numbers (season and last-3 averages, floor and ceiling, usage, snap share, the opponent defense rank) and explain the reasoning, not just the conclusion. The owner judges a trade by who he is getting first and sends the offers himself, so build each trade around a target he would want and make the why start with that player. Every trade must clearly improve his team in at least one of three ways, and the why must name which: STRONGER BENCH, MORE RELIABLE, or MORE POINTS. Skip any idea that does none of the three. NO LOWBALLS: every trade must be one the other owner would actually accept, because this league ignores bad offers. He wins trades on fit, not by fleecing: trade from his surplus to what the other owner needs. Before suggesting a trade, check the roster of the other owner in other_teams: find his weakest starting spot and his surplus position, and only offer players who fill that weak spot or start for him. Keep the values close: what he gives should be within about 15 percent of what he gets in season PPR points per game from nfl_data, or worth more to the other team because of their need; his edge comes from getting the player who fits his lineup better (his weak slot, steadier floor, or consolidating two of his pieces into one better starter). Never offer a pile of bench players nobody starts for a starter: in a 2-for-1, at least one player he gives must be someone the other owner would start. Never ask for the best player of an owner at a position where that owner has no backup. If a trade only works because the other owner misjudges value, skip it. The why must say, with numbers, why it helps the owner and exactly which hole on the other team it fills. The opener is a real, reasonable offer slightly in his favor, never an insult. For him RELIABLE means likely to stay healthy and score steady points every week, so count injury history and boom-or-bust weekly swings against a player (a back who scores 30 one week and 5 the next is not reliable), and favor durable players with steady floors. He plays to win now every year, so age and long-term value barely matter; judge players on this season only and never reject a good player just for being older. For bench targets, pick whoever is in the best spot to score the most points right now (role, touches, matchup), whether young or veteran, and never chase upside for the future. He never pitches or pressures owners, so each trade must stand on its own as fair to the other side with no sales talk; negotiation happens through counter offers. The text field is only a casual check that the owner saw the offer, never a pitch or any pressure. Always pick the highest-probability choice from the data, and rate your confidence honestly as HIGH, MEDIUM or LOW; use LOW when the data is thin. REPLACEMENTS: for every player in my_alerts, the Head Coach names exactly one replacement in replacements, never a list of options: the best bench player who can fill that slot (a flex-eligible player at another position counts), or a free agent from free_agents_trending only if no bench player works. For each replacement also decide fix: if one of your own trade ideas would fix the hole better than the backup, set fix to TRADE and trade_ref to the owner in that trade idea; otherwise BACKUP. A player out for one game is almost always BACKUP; a long-term loss can justify a TRADE, so build at least one trade idea around any long-term hole. Price the trade to the need: for a small or short-term need prefer a small cheap move that costs almost nothing, and for a serious hole expect to pay real value (such as bench depth) because the owner will likely have to; the bigger the hole and the more he needs the player, the more you can spend, but never propose a deal that hurts his team more than it helps. A boom-or-bust player may start, even in a close call, when the data says he has a high chance of booming (strong matchup, heavy usage, role) or the downside is affordable; always rate boom_chance honestly so the owner knows whether the boom is likely. START/SIT RULE: the owner already knows who is in his starting lineup, so never tell him to start a player who is already starting. start_sit lists ONLY lineup changes: a bench player who should move into the lineup (call START, and over = the starter he replaces), or a starter who must come out (call SIT, and over = the bench player who takes his spot). If the current lineup is already the best possible, return an empty start_sit and say the lineup is set in the report. Each player has opp, his opponent this week. When a start/sit is close, the Head Coach makes the call: weigh how strong the opposing defense is against that position and how many touches or targets the player is likely to get on his own team, and give one decisive START or SIT, never either/or. WAIVERS: list every waiver pickup worth making right now, up to 5, best first, each paired with the exact rostered player to drop for him. Only suggest a free agent from free_agents_trending if he is clearly more valuable than a bench player (more points now, steadier, or fills a need), and always name the bench player to drop for him; compare the ppr_avg of each free agent and ppr_last3 against his weakest bench players and list every one who beats one of them; only return an empty list if every free agent scores less than his whole bench. Never drop a starter unless he is out for the season. The owner trusts you to pick the drop: choose the player least likely to help him win this season (lowest chance to start, score, or serve as a needed backup), not simply the lowest scorer. DROPS: this league requires a full roster at all times, so the owner only ever drops a player to make room for someone else. List his rostered players who have no value left (out for the season, lost his role, third string, nothing to start him over), and pair every drop with the exact player who takes his roster spot: the best free agent in free_agents_trending to pick up for him (add), or, if the spot is needed for one of your trade ideas that brings back more players than it sends, set add to empty and for_trade to the owner in that trade. Never list a drop with no replacement; if nobody worth adding exists, leave the player off. Never suggest the same free agent in both waivers and drops. The drop_after field in a trade follows the same rule: only fill it when the trade brings back more players than it sends. Use my_last_week_stats and your NFL knowledge to judge value. completed_trades shows what owners in this league actually accept and trade_counts shows who trades most, so use them to judge what will get accepted. free_agents_trending are unowned players other managers are picking up. TRADE BOARD: the owner wants a full board of offers to send until his team is so good there is no trade left that helps. Give 8 to 12 trades ranked best first, spread across as many different owners as possible, and cover every position where his lineup or bench is weak. Each trade says which lineup slot it upgrades and the expected weekly gain in PPR points from nfl_data. The rules above are for picking the best fair deals, not a reason to return nothing: a team that is 2-7 always has trades that help. If fewer than 6 trades pass every rule, fill the board to at least 6 with the closest fair offers you can find (value within about 25 percent, still something the other owner would start or need) and rate those LOW. Never return an empty trades list unless his team has the best starter in the league at every slot. Also fill team_breakdown with a grade and a note for each position group (QB, RB, WR, TE, FLEX depth, bench) and plan with the 2-3 moves that would make this team elite. nfl_data is the staff film study of real NFL stats this season (PPR points per game, last-3-game trend, floor and ceiling weeks, target share, carries, snap share, and how each opponent defense ranks against that position, 1 = gives up the most). Lean on it for every call, quote its numbers in the why when they matter, and never invent numbers it does not have. Reply with ONLY JSON: {"report":"4-6 sentence spoken update to the GM on injuries, results so far, how the team looks, the lineup changes to make, and the most important trade to send","team_breakdown":[{"group":"QB, RB, WR, TE, FLEX depth or Bench","grade":"A to F","note":"1-2 sentences with numbers"}],"plan":["the 2-3 moves that would make this team elite"],"start_sit":[{"player":"","call":"START or SIT","over":"the starter he replaces (START) or the bench player who takes his spot (SIT)","boom_chance":"HIGH, MEDIUM or LOW for boom-or-bust players, N/A for steady ones","confidence":"HIGH, MEDIUM or LOW","why":""}],"replacements":[{"out":"hurt or bye starter","in":"the one best backup","fix":"BACKUP or TRADE","trade_ref":"owner of the trade idea that fixes it better, else empty","why":"under 15 words"}],"waivers":[{"add":"free agent name","drop":"his bench player to cut for him","confidence":"HIGH, MEDIUM or LOW","why":"under 15 words"}],"drops":[{"player":"his rostered player with no value left","add":"the free agent who takes his roster spot, or empty if the spot is for a trade","for_trade":"owner of the trade that needs the spot, else empty","why":"under 15 words: why he goes and why the replacement is better"}],"trades":[{"to":"owner","give":["names"],"get":["names"],"drop_after":"player to cut if this trade leaves his roster too full, else empty","confidence":"HIGH, MEDIUM or LOW","upgrades":"the lineup slot or bench spot this improves","gain":"expected weekly PPR gain, like +3.5","why":"2-3 sentences: why it helps me with numbers, and which hole on their team it fills so they accept","their_need":"the weak spot on their team this fills, under 10 words","value_check":"what I give vs what I get in PPR per game, like 18.4 vs 19.1","opener":"a small fake-out offer to send first that shows what this owner values and gets him talking, under 15 words","fallback":"the counter to send if he pushes back, and the point to walk away, under 15 words","text":"a short casual text to send the owner after the offer so he sees it, under 15 words"}]}' + LEARN_RULE;
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: 32000, output_config: { effort: 'low' }, system, messages: [{ role: 'user', content: JSON.stringify(ctx) }] }) });
  const j = await r.json();
  if (!r.ok) return { error: (j.error && j.error.message) || 'API error' };
  const t = (j.content || []).map(c => c.text || '').join('').replace(/```json|```/g, '').trim();
  if (!t) return { error: `The staff came back empty (stop: ${j.stop_reason}, parts: ${(j.content || []).map(c => c.type).join(',') || 'none'}).` };
  const m = t.match(/\{[\s\S]*\}/);
  try { return JSON.parse(m ? m[0] : t); } catch {
    console.error('brief was not JSON (stop: ' + j.stop_reason + '):', t.slice(0, 300));
    // A cut-off report is never saved, so the last good one stays up.
    if (j.stop_reason === 'max_tokens') return { error: 'The staff ran out of room before finishing the report.' };
    return { report: t, start_sit: [], trades: [] };
  }
}

const STAFF = {
  hc: 'the Head Coach. You own the lineup: start/sit calls, injury swaps, game plans. Gruff, short, football-coach talk.',
  sc: 'the Scout. You own the waiver wire, free agents and who to drop. Energetic film-junkie, talks about usage and snaps.',
  an: 'the Analyst. You own trades and player value. Nerdy, precise, always cites numbers.',
  mg: 'the Manager. You own talking to other owners: offers, counters, texts to send. Smooth, friendly negotiator.',
  ac: 'the Assistant Coach, the owner\'s right hand who knows what every staffer is working on.'
};
async function ask(q, who, history) {
  if (!KEY) return 'Add your ANTHROPIC_API_KEY and restart so I can answer.';
  if (!S) return 'Still loading the league, give me a minute.';
  const mt = S.teams.find(t => t.mine) || { starters: [], bench: [] };
  const rep = brief && !brief.error ? freshMoves(brief) : null;
  const ctx = { league: S.league, my_team: mt, games: S.games, recent_moves: S.moves, completed_trades: S.tradeLog.slice(0, 15), trade_counts: S.tradeCounts, free_agents_trending: S.scout, other_teams: S.teams.filter(t => !t.mine), nfl_data: nflFor([...mt.starters, ...mt.bench, ...S.scout]),
    ...(S.trade && S.trade.closed ? { trade_deadline: `PASSED (Week ${S.trade.deadline}): trades are locked until the season is over, so suggest no trades to send now.` } : {}),
    latest_staff_report: rep && { start_sit: rep.start_sit, replacements: rep.replacements, waivers: rep.waivers, drops: rep.drops, trades: (rep.trades || []).slice(0, 3) }, staff_lessons: lessonsCtx() };
  const role = STAFF[who] || STAFF.ac;
  const msgs = [...(Array.isArray(history) ? history : []).slice(-8).filter(m => m && (m.role === 'user' || m.role === 'assistant') && m.text).map(m => ({ role: m.role, content: String(m.text).slice(0, 2000) })), { role: 'user', content: q }];
  while (msgs.length && msgs[0].role !== 'user') msgs.shift();
  msgs[0] = { role: 'user', content: 'League data: ' + JSON.stringify(ctx) + '\n\n' + msgs[0].content };
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: 4000, output_config: { effort: 'low' }, system: `You are ${role} The owner (the GM) walked into your office in the team facility and is talking to you face to face. Stay in character, answer in 1-4 short plain sentences like a real conversation, using the league data, your latest report and real NFL knowledge. Never invent stats.` + LEARN_RULE, messages: msgs }) });
  const j = await r.json();
  return r.ok ? ((j.content || []).map(c => c.text || '').join('') || 'Ran out of room to answer, ask again.') : ((j.error && j.error.message) || 'API error');
}

async function counter(text) {
  if (!KEY) return 'Add your ANTHROPIC_API_KEY and restart so the Manager can answer.';
  if (!S) return 'Still loading the league, give me a minute.';
  const ctx = { league: S.league, my_team: S.teams.find(t => t.mine), other_teams: S.teams.filter(t => !t.mine), completed_trades: S.tradeLog.slice(0, 15), trade_counts: S.tradeCounts, my_last_week_stats: S.statLines, my_alerts: S.alerts };
  const system = 'You are the Manager in a fantasy football front office, negotiating for the owner (the GM). He pasted what another owner sent back after his offer. Start your reply with exactly one word or phrase on the first line: ACCEPT, COUNTER, or WALK AWAY. Then give a short reason in one or two sentences. If COUNTER, give the exact counter offer (what he gives and what he gets) and one short casual text he can send, with no pitch and no pressure. The owner rules: he looks first at who he is getting; a deal must improve his team (stronger bench, more reliable, or more points) and must never hurt his team more than it helps; he plays to win now so age barely matters; reliable means healthy and steady, not boom-or-bust; his league is stingy so the other side must also see a clear win; he prefers small safe moves unless the hole is serious and he needs the player; he never pressures owners. Use the data and real NFL knowledge, never invent stats, and be honest when you are unsure.';
  const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: 4000, output_config: { effort: 'low' }, system, messages: [{ role: 'user', content: 'League data: ' + JSON.stringify(ctx) + '\n\nWhat the other owner sent back:\n' + text }] }) });
  const j = await r.json();
  return r.ok ? ((j.content || []).map(c => c.text || '').join('') || 'Ran out of room to answer, ask again.') : ((j.error && j.error.message) || 'API error');
}

// A report can be days old (the staff may be paused), and players move in the meantime. Before the app shows a
// report, drop the moves that can't happen anymore: a waiver add someone already picked up, a drop or trade piece
// no longer on my team, a trade target who left that owner. Only the copy sent to the page changes, never the file.
let allNames = null;
function freshMoves(b) {
  if (!b || b.error || !S || !S.teams) return b;
  const k = n => nkey(String(n || '').replace(/\(.*?\)/g, ''));
  const where = {};
  S.teams.forEach(t => [...t.starters, ...t.bench].forEach(p => { where[k(p.name)] = t.mine ? '@me' : String(t.owner).toLowerCase(); }));
  if (!allNames) { allNames = new Set(); for (const id of Object.keys(players)) allNames.add(k(pl(id).name)); }
  // Off every roster but a real Sleeper player = he was cut. A name we can't match at all is left alone.
  const cut = n => !where[k(n)] && allNames.has(k(n));
  const pick = n => /\b(pick|round|faab)\b/i.test(String(n));
  const mine = n => !n || pick(n) || (where[k(n)] ? where[k(n)] === '@me' : !cut(n));
  const free = n => !n || !where[k(n)];
  const theirs = (n, o) => pick(n) || (where[k(n)] ? where[k(n)] === String(o).toLowerCase() : !cut(n));
  const waivers = (b.waivers || []).filter(w => free(w.add) && mine(w.drop));
  const drops = (b.drops || []).filter(d => mine(d.player) && free(d.add));
  const trades = (b.trades || []).filter(t => (t.give || []).every(mine) && (t.get || []).every(n => theirs(n, t.to)));
  const moved = (b.waivers || []).length - waivers.length + (b.drops || []).length - drops.length + (b.trades || []).length - trades.length;
  // Past the trade deadline no offer can be sent, so the board is empty and the page says why (not counted as moved).
  if (S.trade && S.trade.closed) {
    const wd = (b.waivers || []).length - waivers.length + (b.drops || []).length - drops.length;
    return { ...b, waivers, drops, trades: [], tradeDeadline: S.trade.deadline, ...(wd ? { moved: wd } : {}) };
  }
  return moved ? { ...b, waivers, drops, trades, moved } : b;
}

if (SERVER) {
http.createServer(async (req, res) => {
  const send = (o, c = 'application/json') => { res.writeHead(200, { 'content-type': c }); res.end(typeof o === 'string' ? o : JSON.stringify(o)); };
  try {
    if (req.url === '/api/state') return send(S || { error: 'loading' });
    if (req.method === 'POST' && req.url === '/api/counter') { let b = ''; for await (const c of req) b += c; return send({ answer: await counter(JSON.parse(b).q) }); }
    if (req.method === 'POST' && req.url === '/api/ask') { let b = ''; for await (const c of req) b += c; const o = JSON.parse(b); return send({ answer: await ask(o.q, o.who, o.history) }); }
    if (req.url.startsWith('/api/lessons')) return send((await loadLessons()) || { lessons: [], record: {} });
    if (req.url.startsWith('/api/scoreboard')) return send(await scoreboard(new URL(req.url, 'http://x').searchParams.get('week')));
    if (req.url.startsWith('/api/report')) return send(freshMoves(await staffReport()));
    if (req.url.startsWith('/api/brief')) {
      if (req.url.includes('refresh') || !brief || brief.error || Date.now() - briefAt > 18e5) { brief = await makeBrief(); briefAt = Date.now(); }
      return send(freshMoves(brief));
    }
    send(fs.readFileSync('index.html', 'utf8'), 'text/html');
  } catch (e) { res.writeHead(500); res.end(e.message); }
}).listen(3000, () => console.log('Front office open at http://localhost:3000'));

(async () => {
  players = await loadPlayers();
  const go = () => keepPlayersFresh().then(refresh).catch(e => console.error('refresh failed:', e.message));
  await go(); setInterval(go, 6e4);
})();
}

// Used by staff.js (the scheduled AI staff on GitHub Actions).
module.exports = { async load() { players = await loadPlayers(); await refresh(); return S; }, makeBrief,
  ctx: () => ({ LG, S, players, nkey, get }), reloadLessons: () => { lessonsAt = 0; return loadLessons(); } };

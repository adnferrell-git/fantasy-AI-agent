// watch.js - THE DYNASTY watcher. Runs once per call (GitHub Actions runs it every ~15 min).
// Posts new league moves and injuries on your team to Discord, and remembers what it already posted.
// Run locally: node watch.js   (Node 18+, no installs). Set DISCORD_WEBHOOK to post to Discord.
const fs = require('fs');
const USERNAME = 'AFERR', LEAGUE_NAME = 'THE DYNASTY';
const B = 'https://api.sleeper.app/v1';
const WEBHOOK = process.env.DISCORD_WEBHOOK || '';
const STATE_FILE = 'data/watch-state.json', LEAGUE_FILE = 'data/league.json';
const PLAYERS_FILE = 'players.json', PLAYERS_META = 'players-meta.json';
const BAD = ['Questionable', 'Doubtful', 'Out', 'IR', 'PUP', 'Sus'];

const get = async p => { const r = await fetch(B + p); if (!r.ok) throw new Error(p + ' ' + r.status); return r.json(); };
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const writeJSON = (f, o) => { fs.mkdirSync(require('path').dirname(f) || '.', { recursive: true }); fs.writeFileSync(f, JSON.stringify(o, null, 1)); };

async function post(content) {
  console.log('[discord] ' + content);
  if (!WEBHOOK) return;
  try {
    const r = await fetch(WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: content.slice(0, 1900) }) });
    if (!r.ok) console.error('discord failed', r.status);
    await new Promise(s => setTimeout(s, 600)); // stay under Discord rate limits
  } catch (e) { console.error('discord failed', e.message); }
}

// Sleeper asks that the full player list be pulled at most once a day.
async function loadPlayers() {
  const meta = readJSON(PLAYERS_META, {});
  if (fs.existsSync(PLAYERS_FILE) && Date.now() - (meta.fetchedAt || 0) < 864e5) return readJSON(PLAYERS_FILE, {});
  const p = await get('/players/nfl');
  fs.writeFileSync(PLAYERS_FILE, JSON.stringify(p));
  writeJSON(PLAYERS_META, { fetchedAt: Date.now() });
  return p;
}

// The fantasy season has an end: the last playoff week from the league settings (6 teams from Week 15 = Week 17).
// After it Sleeper's NFL week moves on (18, then starts over at 1 in the NFL playoffs and 0 in the offseason).
// Returns { last, over, off }: over = nothing left to play in this league; off = NFL offseason (also once the league
// is renewed for next year, when its lineups don't count yet). Same rule in server.js.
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

async function main() {
  const players = await loadPlayers();
  const pl = id => {
    const p = players[id];
    return p ? { id, name: p.full_name || [p.first_name, p.last_name].join(' '), pos: p.position, team: p.team || 'FA', inj: p.injury_status || null } : { id, name: id };
  };

  const u = await get('/user/' + USERNAME), st = await get('/state/nfl');
  const lg = await findLeague(u, st), season = lg.season || st.season;
  const { last, over, off } = seasonEnd(lg, st), nflWk = Math.max(+st.week || 1, 1);
  const id = lg.league_id, wk = over ? last : nflWk;
  const [users, rosters] = await Promise.all([get(`/league/${id}/users`), get(`/league/${id}/rosters`)]);
  // Check this week and last week, so moves made right as the week flips aren't missed.
  const weeks = [...new Set([Math.max(wk - 1, 1), wk, nflWk])];
  const txs = (await Promise.all(weeks.map(w => get(`/league/${id}/transactions/${w}`).catch(() => [])))).flat();

  const name = {}; users.forEach(x => name[x.user_id] = x.display_name);
  const owner = {}; rosters.forEach(r => owner[r.roster_id] = name[r.owner_id] || 'Team ' + r.roster_id);
  const tm = rid => owner[rid] || 'Team ' + rid;

  const state = readJSON(STATE_FILE, null);
  const firstRun = !state;
  const S = state || { seenTx: [], alerted: [] };
  const seen = new Set(S.seenTx), alerted = new Set(S.alerted);

  // 1) League wire: every completed move we haven't posted yet.
  const fresh = txs.filter(t => t.status === 'complete' && !seen.has(t.transaction_id)).sort((a, b) => a.created - b.created);
  for (const t of fresh) {
    seen.add(t.transaction_id);
    if (firstRun) continue; // first run just learns the history, no spam
    // Old news: when Sleeper's week starts over after the season, Week 1's moves come back around.
    if (Date.now() - (t.status_updated || t.created) > 14 * 864e5) continue;
    if (t.type === 'trade') {
      const sides = {};
      const side = rid => (sides[rid] = sides[rid] || []);
      Object.entries(t.adds || {}).forEach(([p, rid]) => side(rid).push(pl(p).name + ' (' + (pl(p).pos || '?') + ')'));
      (t.draft_picks || []).forEach(p => side(p.owner_id).push(`${p.season} R${p.round} pick`));
      await post('🔁 **TRADE** in THE DYNASTY\n' + Object.entries(sides).map(([rid, g]) => `• ${tm(rid)} gets: ${g.join(', ')}`).join('\n'));
    } else {
      const parts = [
        ...Object.entries(t.adds || {}).map(([p, r]) => `${tm(r)} adds ${pl(p).name} (${pl(p).pos || '?'})`),
        ...Object.entries(t.drops || {}).map(([p, r]) => `${tm(r)} drops ${pl(p).name} (${pl(p).pos || '?'})`)];
      if (parts.length) await post(`📰 **${t.type.replace('_', ' ').toUpperCase()}**: ` + parts.join(', '));
    }
  }

  // 2) Injuries on your team: post once per player per status per week.
  const mine = rosters.find(r => r.owner_id === u.user_id);
  // Playoff week with no opponent for you (out of the playoffs, or a bye): your lineup doesn't score,
  // so an injured starter is just news, not a "swap him out" ping. Same rule as noGame in server.js.
  const poStart = +(lg.settings || {}).playoff_week_start || 0;
  let noGame = over || off; // season over: no lineup to fix until next season
  if (!noGame && mine && poStart && wk >= poStart) {
    const mu = await get(`/league/${id}/matchups/${wk}`).catch(() => []);
    const my = mu.find(m => m.roster_id === mine.roster_id);
    noGame = mu.length > 0 && !(my && my.matchup_id != null && mu.some(m => m !== my && m.matchup_id === my.matchup_id));
  }
  // Bench players only get a ping when their status changes (healthy -> Out, Questionable -> Out, ...), not again
  // every week: a bench guy on IR all season used to get a fresh "Bench player X is Out" ping each Tuesday.
  // benchInj remembers the last status posted per player; it clears when he's healthy or off the roster.
  const seedBench = !S.benchInj; // first run with this field: learn current statuses quietly
  const benchInj = S.benchInj || {};
  if (mine) {
    const starters = new Set(mine.starters || []);
    for (const pid of Object.keys(benchInj)) {
      const p = pl(pid);
      if (!(mine.players || []).includes(pid) || !p.inj || !BAD.includes(p.inj)) delete benchInj[pid];
    }
    for (const pid of mine.players || []) {
      const p = pl(pid);
      if (!p.inj || !BAD.includes(p.inj)) continue;
      // No game this week: a starter's lineup spot doesn't count, so he's news like a bench player and only pings
      // when his status changes (a guy stuck on IR used to ping again in Weeks 15, 16 and 17).
      if (!starters.has(pid) || noGame) {
        if (benchInj[pid] === p.inj) continue;
        benchInj[pid] = p.inj;
        if (firstRun || seedBench) continue;
        await post(starters.has(pid)
          ? `🩹 ${p.name} (${p.pos}, ${p.team}) is ${p.inj}. ${over || off ? 'The season is over, so no swap needed' : `No game for you in Week ${wk}, so no swap needed`}.`
          : `🩹 Bench player ${p.name} (${p.pos}, ${p.team}) is ${p.inj}.`);
        continue;
      }
      // Starters: once per status per week, since the lineup needs fixing again each week.
      const key = `${season}-${wk}-${pid}-${p.inj}`;
      benchInj[pid] = p.inj; // already told: moving him to the bench won't ping again
      if (alerted.has(key)) continue;
      alerted.add(key);
      const backups = (mine.players || []).filter(x => !starters.has(x)).map(pl).filter(x => x.pos === p.pos && !(x.inj && BAD.includes(x.inj)));
      await post(`🚨 **Your starter ${p.name} (${p.pos}, ${p.team}) is ${p.inj}.** ` + (backups.length ? `Healthy bench ${p.pos}: ${backups.map(x => x.name).join(', ')}` : `No healthy ${p.pos} on your bench.`));
    }
  }

  // 3) Save a snapshot for the dashboard, and what we've already posted.
  writeJSON(LEAGUE_FILE, {
    season, week: wk, league: lg.name,
    teams: rosters.map(r => ({
      owner: tm(r.roster_id), mine: r.owner_id === u.user_id, record: `${r.settings.wins}-${r.settings.losses}`,
      starters: (r.starters || []).map(pl), bench: (r.players || []).filter(x => !(r.starters || []).includes(x)).map(pl)
    }))
  });
  writeJSON(STATE_FILE, { seenTx: [...seen].slice(-2000), alerted: [...alerted].slice(-2000), benchInj });
  console.log(`checked week ${wk}: ${fresh.length} new moves${over || off ? ' (season over)' : noGame ? ' (no game for you this week)' : ''}${firstRun ? ' (first run, learned history quietly)' : ''}`);
}

main().catch(e => { console.error('watch failed:', e.message); process.exit(1); });

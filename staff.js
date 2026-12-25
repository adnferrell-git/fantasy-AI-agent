// staff.js - wakes up the AI front office on a schedule (GitHub Actions), with no PC needed.
// Pulls THE DYNASTY, has the staff make their calls, saves data/brief.json and posts the report to Discord.
// Needs ANTHROPIC_API_KEY. DISCORD_WEBHOOK is optional.
const fs = require('fs');
const core = require('./server.js');
const learn = require('./learn.js');
const WEBHOOK = process.env.DISCORD_WEBHOOK || '';

async function post(text) {
  // Discord caps a message at 2000 characters, so split on line breaks.
  const chunks = []; let cur = '';
  for (const line of text.split('\n')) {
    if ((cur + '\n' + line).length > 1900) { chunks.push(cur); cur = line; } else cur = cur ? cur + '\n' + line : line;
  }
  if (cur) chunks.push(cur);
  for (const c of chunks) {
    console.log('[discord]\n' + c);
    if (!WEBHOOK) continue;
    const r = await fetch(WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: c }) });
    if (!r.ok) console.error('discord failed', r.status);
    await new Promise(s => setTimeout(s, 700));
  }
}

// data/staff-status.json tells the app why the report stopped updating. Only a fixed label goes in it, never the raw
// error (the repo is public). It stays the same while the same problem lasts, so a long outage makes just one commit.
const STATUS = 'data/staff-status.json';
const readStatus = () => { try { return JSON.parse(fs.readFileSync(STATUS, 'utf8')); } catch { return null; } };
const writeStatus = o => { fs.mkdirSync('data', { recursive: true }); fs.writeFileSync(STATUS, JSON.stringify(o, null, 1) + '\n'); };
const failKind = m => /credit balance/i.test(m) ? 'credits' : /api[ _-]?key|authentication|unauthorized/i.test(m) ? 'key' : 'other';
const FAIL_TEXT = { credits: 'the Anthropic account is out of credits. Add credits and the staff restarts on its next run.',
  key: 'Anthropic refused the API key. Check the ANTHROPIC_API_KEY secret on GitHub.', other: 'the run hit an error. It tries again on the next run.' };
async function noteFailure(message) {
  const kind = failKind(message), prev = readStatus();
  if (prev && prev.ok === false && prev.kind === kind) return;
  writeStatus({ ok: false, kind, since: new Date().toISOString() });
  if (kind !== 'other') await post(`⚠️ **The staff report is paused:** ${FAIL_TEXT[kind]}`);
}

const list = (title, rows) => rows && rows.length ? `\n**${title}**\n` + rows.join('\n') : '';

(async () => {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is missing');
  const S = await core.load();
  // Film room first: grade last week's calls against what really happened, so this report already uses the lessons.
  let graded = null;
  try { graded = await learn.review(core, { key: process.env.ANTHROPIC_API_KEY, model: process.env.MODEL || 'claude-sonnet-5-5' }); await core.reloadLessons(); }
  catch (e) { console.error('film room failed (report still goes out):', e.message); }
  const b = await core.makeBrief();
  if (b.error) throw new Error(b.error);
  // Past the trade deadline no offer can go out, even if the model wrote some anyway.
  if (S.trade && S.trade.closed) b.trades = [];
  fs.mkdirSync('data', { recursive: true });
  fs.writeFileSync('data/brief.json', JSON.stringify({ made: new Date().toISOString(), week: S.league.week, ...b }, null, 1));
  writeStatus({ ok: true });
  try { learn.saveHistory(S, b); } catch (e) { console.error('history save failed:', e.message); }

  const msg = `🏈 **FRONT OFFICE REPORT · Week ${S.league.week}**\n${b.report || ''}`
    + list('🧑‍🏫 Head Coach: start/sit', (b.start_sit || []).map(x => `• **${x.call}** ${x.player} (${x.confidence || '?'}${x.boom_chance && !/^n\/?a/i.test(x.boom_chance) ? ', boom ' + x.boom_chance : ''}): ${x.why}`))
    + list('🚑 Fixes', (b.replacements || []).map(x => `• ${x.out} out → **${x.in}**${x.fix === 'TRADE' && x.trade_ref ? ` (or the trade to ${x.trade_ref})` : ''}: ${x.why}`))
    + list('🕵️ Scout: waivers', [...(b.waivers || []).map(w => `• Add **${w.add}**, drop ${w.drop} (${w.confidence || '?'}): ${w.why}`),
                                 ...(b.drops || []).map(d => `• Drop **${d.player}** → ${d.add ? `add **${d.add}**` : d.for_trade ? `room for the trade to ${d.for_trade}` : 'make room'}: ${d.why}`)])
    + list('🤓 Analyst: trades to send', (b.trades || []).slice(0, 3).map(x => `• To **${x.to}**: get ${(x.get || []).join(', ')} for ${(x.give || []).join(', ')} (${x.confidence || '?'})${x.their_need ? `\n   Fills their need: ${x.their_need}` : ''}${x.value_check ? ` · value ${x.value_check}` : ''}\n   ${x.why}${x.opener ? `\n   Opener: ${x.opener}` : ''}${x.text ? `\n   📱 Text: "${x.text}"` : ''}`));
  const locked = S.trade && S.trade.closed ? `\n\n🔒 Trades are locked (the deadline was Week ${S.trade.deadline}). They open again after the season.` : '';
  const film = graded && graded.newItems && graded.newItems.length ? `\n\n📼 **Film room:** the staff graded ${graded.newItems.length} of its past calls (${Object.entries(graded.record).map(([k, r]) => `${k} ${r.right}/${r.calls} right`).join(' · ')}).`
    + list('What they learned', (graded.lessons || []).slice(0, 4).map(l => '• ' + l)) : '';
  await post(msg + locked + film);
  console.log('staff report done');
})().catch(async e => {
  console.error('staff failed:', e.message);
  try { await noteFailure(e.message); } catch (e2) { console.error('could not save the failure note:', e2.message); }
  process.exit(1);
});

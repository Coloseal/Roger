// Roger - push-to-talk relay server with locked-down accounts.
// Nobody can use the radio without an account that a moderator created. One WebSocket per player. Per channel, the
// server hands the "floor" to one talker at a time (half-duplex, like a real radio) and relays that talker's audio.
//
// Setup (set these as environment variables on your host - never put them in the code):
//   ADMIN_USER / ADMIN_PASSWORD   your owner login. Created on first start; changing the password here resets it.
//   DATABASE_URL                  a Postgres connection string (Neon, Supabase...). Without it accounts are kept in a file
//                                 that free hosting wipes at every restart.

// After Roger moves, the OLD host runs only a tiny "Roger has moved" notice (set MOVED_TO there). Nothing below runs then.
if (process.env.MOVED_TO) { require('./lib/moved'); return; }

const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const { createStore } = require('./lib/store');
const { Accounts } = require('./lib/accounts');
const { signToken, readToken, Limiter } = require('./lib/auth');

const PORT = process.env.PORT || 3000;
const MAX_TALK_MS = 60_000;            // safety: a stuck mic can't hog a channel forever
const MAX_CHANNELS = 200;
const MAX_NAME = 20;
const MAX_FRAME_BYTES = 16 * 1024;
const TOKEN_LIFE_MS = 30 * 24 * 3600 * 1000;
const KICK_BLOCK_MS = 10 * 60 * 1000;  // kicked from a channel = can't rejoin it for 10 minutes

// Preset channels (name <= 20 chars) and who they are for. `desc` is shown in the app.
const MECH = 'Mechanized crew <-> their assigned squad comms (SL & TLs). Handed out before deployments.';
const DEFAULT_CHANNELS = [
  { name: 'GROUND CHANNEL 1', desc: 'Routine: MAF/SAF <-> TF HQ' },
  { name: 'GROUND CHANNEL 2', desc: 'Emergency: MAF/SAF <-> TF HQ' },
  { name: 'AIR CHANNEL', desc: 'JTAC <-> Air Element' },
  { name: 'GROUND VEHICLES', desc: 'Mechanized/G. Logistics <-> squad-operated vehicles. Ground-operated vehicles <-> TF HQ.' },
  { name: 'MECH CREW 1', desc: MECH },
  { name: 'MECH CREW 2', desc: MECH },
  { name: 'MECH CREW 3', desc: MECH },
  { name: 'MECH CREW 4', desc: MECH },
  { name: 'RECON BROADCAST', desc: 'Recon/FRT intel broadcast to MAF/SAF/TF HQ. Recon/FRT <-> TF HQ routine and emergency.' },
  { name: 'HQ CHANNEL', desc: 'TF HQ <-> Zeus / Zeus 2IC / OPF. Lead' },
  { name: 'RADIO CHECK', desc: 'Open channel for testing your mic and speakers.' },
];

// ---- radio state ---------------------------------------------------------
let nextClientId = 1;
let nextChannelId = 1;
const clients = new Map();   // connection id -> client
const channels = new Map();  // name -> channel
const bans = new Map();      // "userId|CHANNEL" -> time the block ends
// Moderator mute / deafen, per person per channel. Muted = can't transmit there. Deafened = hears nothing from that channel.
// Kept by account (so leaving and rejoining doesn't clear it), lifted by a moderator, and it expires on its own after 12 hours.
// (Held in memory like channel blocks: a server restart clears it.)
const restrictions = new Map();   // "userId|CHANNEL" -> { mute, deaf, by, until }
const RESTRICT_MS = 12 * 60 * 60 * 1000;
const restrictionOf = (c, ch) => { const r = c && c.user && restrictions.get(`${c.user.id}|${ch.name}`); return r && r.until > Date.now() ? r : null; };
const isMuted = (c, ch) => !!(restrictionOf(c, ch) || {}).mute;
const isDeaf = (c, ch) => !!(restrictionOf(c, ch) || {}).deaf;
// Channel modes (set by moderators, remembered in the database):
//   'queue' = one person talks at a time; others wait their turn (like a real radio)   <- default
//   'open'  = open net: everyone can talk at the same time and you hear them all mixed together
// The mode is now ONE setting for the whole radio (a moderator changing it on any channel changes it everywhere):
//   'queue': only ONE person talks at a time across ALL channels. Whoever keyed up first has the air; anyone else, on any
//            channel, waits in a single shared line and goes on air the moment it is free (in the order they asked).
//   'open' : everyone, everywhere, can talk at once.
let globalMode = 'queue';
let floorLine = [];          // the shared line: [{ c: client, ch: channel }] in the order they asked
const talkingNow = () => { const all = []; for (const ch of channels.values()) for (const t of ch.talkers) all.push(t); return all; };
const floorHolder = () => talkingNow().sort((a, b) => (a.talkSince || 0) - (b.talkSince || 0))[0] || null;
const unqueue = (client, ch) => { floorLine = floorLine.filter((w) => !(w.c === client && (!ch || w.ch === ch))); };

// Channel ids ride in a 16-bit field of every audio packet. The top bits are used as format flags (and 0xFFFF / 0xFFFE mark history
// replays), so ids are kept small and reused, however many custom channels come and go over the months.
const MAX_CHANNEL_ID = 0x6FFF;
function allocChannelId() {
  const used = new Set([...channels.values()].map((c) => c.id));
  for (let i = 0; i < MAX_CHANNEL_ID; i++) { nextChannelId = nextChannelId % MAX_CHANNEL_ID + 1; if (!used.has(nextChannelId)) return nextChannelId; }
  return null;
}
function getChannel(name, isDefault = false, desc = '') {
  let ch = channels.get(name);
  if (!ch) {
    if (channels.size >= MAX_CHANNELS) return null;
    const id = allocChannelId(); if (id === null) return null;
    ch = { id, name, isDefault, desc, members: new Set(), talkers: new Set(), mode: globalMode };
    channels.set(name, ch);
  }
  return ch;
}
DEFAULT_CHANNELS.forEach((c) => getChannel(c.name, true, c.desc));

// ---- message history -----------------------------------------------------
// Recent transmissions per channel, kept in memory so late joiners can listen back.
// Free hosting has no disk, so history is cleared whenever the server restarts or sleeps.
const HISTORY_PER_CHANNEL = 40;
const HISTORY_MAX_BYTES = Math.max(5, Number(process.env.HISTORY_MB) || 60) * 1024 * 1024;   // ~30 min of audio across all channels at 60 MB (lower it on a small server)
const HISTORY_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const MIN_MSG_BYTES = 9600;                   // ~0.3 s at 16 kHz Int16: ignore blips
// Voice formats. "pcm" = raw 16 kHz Int16 (works everywhere, ~256 kbps). "opus" = Opus packets, ~24 kbps (about 10x less data).
// An Opus transmission is a series of messages: [count 1..8][count x ([length u16][packet])], each packet being 20 ms of audio.
const OPUS_PACKET_MS = 20, OPUS_MIN_PACKETS = 15, OPUS_MAX_MSG_BYTES = 2400, OPUS_MAX_PER_MSG = 8;
const SLOW_CLIENT_BYTES = 128 * 1024;         // a listener this far behind (about 4 s of raw audio) gets live audio only, not a growing backlog
const opusAll = (ch) => [...ch.members].every((c) => !c.user || c.opus);   // can everyone in this channel decode Opus?
// Is this a well-formed Opus message? (the server relays it untouched, but never forwards garbage)
function opusPackets(buf) {
  if (!buf || buf.length < 3 || buf.length > OPUS_MAX_MSG_BYTES) return 0;
  const n = buf[0]; if (n < 1 || n > OPUS_MAX_PER_MSG) return 0;
  let p = 1;
  for (let i = 0; i < n; i++) { if (p + 2 > buf.length) return 0; const len = buf.readUInt16BE(p); p += 2 + len; if (len < 1 || p > buf.length) return 0; }
  return p === buf.length ? n : 0;
}
let nextMsgId = 1, history = [], historyBytes = 0;

const metaOf = (m) => ({ id: m.id, from: m.from, ts: m.ts, ms: m.ms });

function addHistory(item) {
  history.push(item); historyBytes += item.pcm.length;
  const cutoff = Date.now() - HISTORY_MAX_AGE_MS;
  let n = 0;
  for (let i = history.length - 1; i >= 0; i--) if (history[i].ch === item.ch && ++n > HISTORY_PER_CHANNEL) { historyBytes -= history[i].pcm.length; history.splice(i, 1); }
  while (history.length && (historyBytes > HISTORY_MAX_BYTES || history[0].ts < cutoff)) historyBytes -= history.shift().pcm.length;
}

function finalizeRecording(client) {
  const rec = client.rec; client.rec = null;
  if (!rec) return;
  const opus = rec.codec === 'opus';
  if (opus ? rec.frames < OPUS_MIN_PACKETS : rec.bytes < MIN_MSG_BYTES) return;
  const pcm = Buffer.concat(rec.chunks, rec.bytes);          // (for an Opus message this holds the packets, not raw audio)
  const item = { id: nextMsgId++, ch: rec.ch.name, from: client.name, ts: rec.ts, ms: opus ? rec.frames * OPUS_PACKET_MS : Math.round(pcm.length / 32), codec: rec.codec || 'pcm', pcm };
  addHistory(item);
  const msg = JSON.stringify({ type: 'history_add', ch: item.ch, item: metaOf(item) });
  for (const m of rec.ch.members) sendText(m, msg);
}

const cleanName = (s, max) =>
  String(s || '').replace(/[^\p{L}\p{N} _\-.#]/gu, '').trim().slice(0, max);

let accounts;   // set in main()

// ---- who is online -------------------------------------------------------
const authed = () => [...clients.values()].filter((c) => c.user);
// (the same account's older session doesn't count: it is about to be replaced)
const callsignTaken = (name, except, ownUserId) =>
  authed().some((c) => c !== except && c.user.id !== ownUserId && c.name.toLowerCase() === name.toLowerCase());
const isStaff = (c) => !!c.user && (c.user.role === 'admin' || c.user.role === 'mod');

function memberView(c, forStaff) {
  const u = c.user, tag = u.role === 'joint' ? [accounts.factionName(u), u.title].filter(Boolean).join(' · ') : (u.title || '');
  const m = { id: c.id, name: c.name, role: u.role, tag };
  if (forStaff) m.u = u.username;               // only moderators can see which account is behind a callsign
  return m;
}

function snapshot(forStaff) {
  return [...channels.values()].map((ch) => ({
    id: ch.id,
    name: ch.name,
    desc: ch.desc || '',
    restricted: ch.isDefault && ch.name !== 'RADIO CHECK',   // preset operational channels: only join if your element is listed
    mode: ch.mode,
    opusOk: opusAll(ch),                                          // true when everyone here can use the compressed voice format
    talker: ch.talkers.size ? [...ch.talkers][0].id : null,       // the first one talking (in queue mode, the only one)
    talkers: [...ch.talkers].map((c) => c.id),                    // everyone talking right now (several in an open net)
    members: [...ch.members].filter((c) => c.user).map((c) => {
      const v = memberView(c, forStaff), r = restrictionOf(c, ch);
      if (r && r.mute) v.mute = true;                                   // everyone can see who is muted / deafened here
      if (r && r.deaf) v.deaf = true;
      return v;
    }),
  }));
}

// Who has the air right now (one-at-a-time mode only), so people on OTHER channels see that the radio is busy and get in line.
function floorInfo() {
  if (globalMode === 'open') return null;
  const h = floorHolder(); if (!h || !h.talkingIn) return null;
  return { id: h.id, name: h.name, ch: h.talkingIn.name };
}
// The full picture (every channel with everyone in it) is big, and it goes to everyone. So changes that happen within a few
// hundredths of a second are merged into one message, and when only "who is talking" changed (every key press) a tiny "air" message is
// sent instead. Apps that don't know the "air" message (older pages) still get the full picture.
let statePending = null;                                      // null = nothing waiting, 'air' = only the talkers changed, 'full' = anything else
function scheduleState(kind) {
  if (statePending === null) setTimeout(flushState, 25);
  if (statePending !== 'full') statePending = kind;
}
const broadcastState = () => scheduleState('full');
const broadcastAir = () => scheduleState('air');
function flushState() {
  const kind = statePending; statePending = null;
  const floor = floorInfo(), full = {}; let air = null;
  for (const c of clients.values()) {
    if (!c.user || c.ws.readyState !== 1) continue;
    if (kind === 'air' && c.air) {
      if (!air) { const t = {}; for (const ch of channels.values()) if (ch.talkers.size) t[ch.id] = [...ch.talkers].map((x) => x.id); air = JSON.stringify({ type: 'air', t, floor }); }
      sendText(c, air);
    } else {
      const staff = isStaff(c);
      sendText(c, full[staff] || (full[staff] = JSON.stringify({ type: 'state', channels: snapshot(staff), floor, mode: globalMode })));
    }
  }
}

function sendText(c, text) { if (c.ws.readyState === 1) { c.ws.send(text); countOut(text.length); } }
const sendTo = (c, obj) => { if (c.ws.readyState === 1) sendText(c, JSON.stringify(obj)); };
// Ends a connection. From this moment nothing it still sends is obeyed (see onMessage), and an app that ignores the close is cut off.
function endConnection(c, code, reason) {
  try { c.ws.close(code, reason); } catch {}
  setTimeout(() => { try { c.ws.terminate(); } catch {} }, 3000).unref();
}
function notifyStaff(obj) { for (const c of clients.values()) if (isStaff(c)) sendTo(c, obj); }

// Gives a client the floor and starts recording their message.
function grantFloor(ch, client) {
  if (client.talkingIn) releaseFloor(client.talkingIn, client, true);
  unqueue(client);
  client.talkSince = Date.now(); lastVoiceAt = Date.now();
  // Compressed voice only if the talker asked for it, can do it, and everyone on the channel can decode it right now.
  const codec = client.wantCodec === 'opus' && client.opus && opusAll(ch) ? 'opus' : 'pcm';
  client.txCodec = codec;
  ch.talkers.add(client); client.talkingIn = ch; client.lastFrame = Date.now();
  client.rec = { ch, chunks: [], bytes: 0, frames: 0, ts: Date.now(), codec };
  clearTimeout(client.talkTimer);
  client.talkTimer = setTimeout(() => {                         // nobody can hold the channel forever
    if (ch.talkers.has(client)) { releaseFloor(ch, client); sendTo(client, { type: 'timeout', ch: ch.name }); broadcastAir(); }
  }, MAX_TALK_MS);
  sendTo(client, { type: 'granted', ch: ch.name, codec });
}

// People who tried to talk while the channel was busy are waiting in line. The moment the floor frees up it goes
// straight to the next one in line (no gap for someone else to jump in), so a queued message is never lost.
// (The line is shared by every channel: someone waiting on AIR CHANNEL goes on air after the person talking on GROUND CHANNEL 1.)
function serveWaiters() {
  let granted = false;
  while (floorLine.length) {
    if (globalMode !== 'open' && talkingNow().length) break;
    const { c, ch } = floorLine.shift();
    if (!ch.members.has(c) || c.ws.readyState !== 1 || isMuted(c, ch) || channels.get(ch.name) !== ch) continue;
    grantFloor(ch, c); granted = true;
  }
  return granted;
}

function releaseFloor(ch, client, noServe) {
  if (!ch.talkers.has(client)) return;
  clearTimeout(client.talkTimer);
  ch.talkers.delete(client);
  client.talkingIn = null;
  finalizeRecording(client);
  if (!noServe && serveWaiters()) broadcastAir();
}

function leaveChannel(client, ch) {
  unqueue(client, ch);
  releaseFloor(ch, client);
  ch.members.delete(client);
  client.channels.delete(ch);
  if (!ch.isDefault && ch.members.size === 0) channels.delete(ch.name);
}

// ---- monthly data limit (for hosts that bill outgoing data) ------------------
// DATA_CAP_GB = the most voice data Roger may SEND in a calendar month (0 or unset = no limit). Every byte of voice, replay and
// status message sent out is counted; the count is saved, so restarts don't reset it. Moderators get a warning at 80%. At 100% nobody can
// key up until the 1st of next month (listening to what's already playing finishes), so the host bill can't go past the free amount.
const DATA_CAP = Math.max(0, Number(process.env.DATA_CAP_GB) || 0) * 1e9;
let dataMonth = '', dataBytes = 0, dataWarned = false, dataDirty = false;
const monthKey = () => new Date().toISOString().slice(0, 7);
function countOut(n) {
  const m = monthKey(); if (m !== dataMonth) { dataMonth = m; dataBytes = 0; dataWarned = false; }
  dataBytes += n; dataDirty = true;
  if (DATA_CAP && !dataWarned && dataBytes >= DATA_CAP * 0.8) { dataWarned = true; notifyStaff({ type: 'data_warning', usedGb: +(dataBytes / 1e9).toFixed(2), capGb: DATA_CAP / 1e9 }); console.log('Data use passed 80% of DATA_CAP_GB this month.'); }
}
const dataCapped = () => { countOut(0); return !!DATA_CAP && dataBytes >= DATA_CAP; };
async function saveDataMeter() { if (!dataDirty || !store) return; dataDirty = false; try { await store.setMeta('data_meter', JSON.stringify({ month: dataMonth, bytes: dataBytes, warned: dataWarned })); } catch {} }

// ---- going to sleep when nobody talks ---------------------------------------
// Free hosting is billed in hours the server is awake, and it only sleeps when NOBODY is connected. People leave Roger open (AFK,
// in the tray, phones in pockets), which kept it awake around the clock. So: when no voice has gone through for IDLE_MINUTES,
// everyone is told Roger is going to sleep and disconnected. Their apps do NOT reconnect by themselves (they show a
// "Reconnect" button), so the host can put the server to sleep. Two minutes before, everyone sees a warning with "Stay connected".
const IDLE_MS = Math.max(0.1, Number(process.env.IDLE_MINUTES) || 15) * 60_000;
const IDLE_WARN_MS = Math.min(2 * 60_000, IDLE_MS / 3), RECONNECT_GRACE_MS = Math.min(5 * 60_000, IDLE_MS / 2);
let lastVoiceAt = Date.now(), idleWarned = false;
// Pages from before December 4 don't understand "you were disconnected" and reconnect by themselves a second later. When such a page
// (it doesn't send its version, "pv") comes straight back after a disconnect, it is turned away with a message telling the person to
// restart Roger. That message makes those old pages stop reconnecting while keeping their saved sign-in.
const sleptAt = new Map();                                    // account id -> when it was last disconnected (idle or by a moderator)
const OUTDATED_TEXT = 'Roger was updated. Restart Roger to continue (Windows app: right-click the tray icon, Quit, then open it again)';
function putToSleep(c, reason, by) {
  if (c.user) sleptAt.set(c.user.id, Date.now());
  sendTo(c, { type: 'sleep', reason, by, minutes: Math.round(IDLE_MS / 60_000) });
  endConnection(c, reason === 'mod' ? 4011 : 4010, reason === 'mod' ? 'disconnected by a moderator' : 'idle');
}
function idleCheck() {
  const signedIn = [...clients.values()].filter((c) => c.user);
  if (!signedIn.length) { idleWarned = false; return; }
  if (talkingNow().length) { lastVoiceAt = Date.now(); idleWarned = false; return; }
  const quiet = Date.now() - lastVoiceAt;
  if (quiet >= IDLE_MS) {
    for (const c of [...clients.values()]) putToSleep(c, 'idle');
    lastVoiceAt = Date.now(); idleWarned = false;
    console.log(`No voice for ${Math.round(IDLE_MS / 60_000)} minutes: disconnected ${signedIn.length} idle people so the server can sleep.`);
  } else if (quiet >= IDLE_MS - IDLE_WARN_MS && !idleWarned) {
    idleWarned = true;
    for (const c of signedIn) sendTo(c, { type: 'idle_warning', seconds: Math.round((IDLE_MS - quiet) / 1000), minutes: Math.round(IDLE_MS / 60_000) });
  }
}

// Ends a person's sessions (kick, disable, delete, password reset). Their app returns to the sign-in screen.
function disconnectUser(userId, reason) {
  for (const c of [...clients.values()]) if (c.user && c.user.id === userId) {
    sendTo(c, { type: 'kicked_app', reason });
    endConnection(c, 4001, reason);
  }
}

// ---- http ----------------------------------------------------------------
const PUBLIC = path.join(__dirname, 'public');
// The version written in the page (PAGE_VER). Sent to every app when it connects, so a page that was opened before an update
// reloads itself and picks up the new behaviour.
let PAGE_VER = '';
try { const m = /const PAGE_VER = '([^']+)'/.exec(fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8')); PAGE_VER = m ? m[1] : ''; } catch {}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.apk': 'application/vnd.android.package-archive', '.txt': 'text/plain; charset=utf-8', '.woff2': 'font/woff2' };
// Strict per account (6 wrong tries locks that account for 5 min); loose per IP address, because a whole squad
// can share one connection and a few typos must not lock everyone out.
const loginLimiter = new Limiter({ max: 6, lockMs: 5 * 60_000 });
const ipLimiter = new Limiter({ max: 60, lockMs: 5 * 60_000 });
const pwLimiter = new Limiter({ max: 5, lockMs: 10 * 60_000 });
let SECRET = '';

// Which address is this visitor really on? Never the FIRST x-forwarded-for entry: visitors can write that one themselves, which made
// the per-address login limit useless (every attempt could claim to come from a new address). Roger runs behind Cloudflare and
// Render's front door, so we use the address Cloudflare itself recorded (cf-connecting-ip, which Cloudflare overwrites on every request),
// or else the entry the first trusted proxy added (second from the end: "...visitor, cloudflare"), or else the connection's own address.
// An IPv6 visitor owns a whole block of addresses (a /64), so limits count the block, not each address in it.
function ipKey(ip) {
  if (net.isIP(ip) !== 6 || /^::ffff:/i.test(ip)) return ip;
  const [a, b = ''] = ip.split('::'), left = a ? a.split(':') : [], right = b ? b.split(':') : [];
  const full = ip.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return full.slice(0, 4).map((x) => parseInt(x, 16) || 0).join(':') + '/64';
}
const asIp = (s) => { s = String(s || '').trim(); return net.isIP(s) ? s : ''; };
// On Fly.io there is no Cloudflare in front, so a visitor could fake cf-connecting-ip there: only Fly's own header counts
// (Fly-Client-IP, which Fly's proxy sets on every request).
const ON_FLY = !!process.env.FLY_APP_NAME;
function clientIp(req) {
  if (ON_FLY) return asIp(req.headers['fly-client-ip']) || req.socket.remoteAddress || '?';
  const cf = asIp(req.headers['cf-connecting-ip']); if (cf) return cf;
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',').map((s) => s.trim()).filter(Boolean);
  const pick = fwd.length >= 2 ? asIp(fwd[fwd.length - 2]) : asIp(fwd[0]);
  return pick || req.socket.remoteAddress || '?';
}
function json(res, code, obj) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); }
const mintToken = (u) => signToken({ u: u.id, v: u.tokver, e: Date.now() + TOKEN_LIFE_MS }, SECRET);

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (d) => { size += d.length; if (size > limit) { reject(new Error('too big')); req.destroy(); } else chunks.push(d); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const LOGIN_PARALLEL = 3, LOGIN_QUEUE_MAX = 120;
let loginRunning = 0; const loginQueue = [];
function loginSlot() {
  return new Promise((resolve, reject) => {
    if (loginRunning < LOGIN_PARALLEL) { loginRunning++; return resolve(); }
    if (loginQueue.length >= LOGIN_QUEUE_MAX) return reject(new Error('busy'));
    loginQueue.push(resolve);
  });
}
function loginDone() { const next = loginQueue.shift(); if (next) next(); else loginRunning--; }

async function handleLogin(req, res) {
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { ok: false, error: 'Bad request.' }); }
  const username = String(body.username || '').trim().slice(0, 40), password = String(body.password || '').slice(0, 200);
  const ip = clientIp(req), kUser = 'u:' + username.toLowerCase(), kIp = 'ip:' + ipKey(ip);
  const a = loginLimiter.check(kUser), b = ipLimiter.check(kIp);
  if (!a.ok || !b.ok) return json(res, 429, { ok: false, error: `Too many attempts. Try again in ${Math.max(a.wait, b.wait)} seconds.` });
  // Checking a password is deliberately slow (that is what protects the hashes), so only a few run at once; the rest wait in line.
  // Without this, a flood of sign-in attempts could keep the whole server busy.
  try { await loginSlot(); } catch { return json(res, 503, { ok: false, error: 'Roger is busy right now. Try again in a few seconds.' }); }
  let r;
  try {
    // Look again now that it's our turn: many guesses sent at the same moment all passed the first check before any had failed.
    const a2 = loginLimiter.check(kUser), b2 = ipLimiter.check(kIp);
    if (!a2.ok || !b2.ok) return json(res, 429, { ok: false, error: `Too many attempts. Try again in ${Math.max(a2.wait, b2.wait)} seconds.` });
    r = await accounts.authenticate(username, password);
    if (!r.ok && r.error === 'bad_credentials') { loginLimiter.fail(kUser); ipLimiter.fail(kIp); }
  } finally { loginDone(); }
  if (!r.ok) {
    if (r.error === 'bad_credentials') {
      await new Promise((ok) => setTimeout(ok, 400));                  // slows down guessing
      return json(res, 401, { ok: false, error: 'Wrong username or password.' });
    }
    return json(res, 403, { ok: false, error: r.error === 'faction_disabled'
      ? 'Your group\'s access has been switched off. Ask a moderator.' : 'This account is disabled. Ask a moderator.' });
  }
  loginLimiter.success(kUser);
  r.user.lastLogin = Date.now(); await store.saveUser(r.user);
  json(res, 200, { ok: true, token: mintToken(r.user), user: { username: r.user.username, role: r.user.role, lastCallsign: r.user.lastCallsign || '' } });
}

// Content-Security-Policy for the Roger page. The page has one inline <script>; instead of allowing all inline scripts, the policy
// names that exact script by its hash (computed from the file being served, so it can never go out of step), which blocks any
// script an attacker might manage to inject. Everything else may only come from this server.
function scriptHashes(html) {
  const hashes = [];
  for (const m of html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) hashes.push(`'sha256-${crypto.createHash('sha256').update(m[1], 'utf8').digest('base64')}'`);
  return hashes;
}
function cspFor(hashes, host) {
  const h = String(host || '').replace(/[^a-zA-Z0-9.:\-\[\]]/g, '');
  return [
    "default-src 'self'",
    `script-src 'self' ${hashes.join(' ')} blob:`.replace(/\s+/g, ' '),   // blob: = the microphone-capture worklet
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob: data:",
    `connect-src 'self' wss://${h} ws://${h}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "font-src 'self' data:",
    "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; ');
}

// The few files of the website are read once at start and served from memory. Only these exact files can ever be served.
const FILES = new Map();
(function load(dir, base) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name), url = base + e.name;
    if (e.isDirectory()) { load(full, url + '/'); continue; }
    const data = fs.readFileSync(full), ext = path.extname(e.name);
    FILES.set(url, { data, type: MIME[ext] || 'application/octet-stream', tag: crypto.createHash('sha256').update(data).digest('base64url').slice(0, 22), scripts: ext === '.html' ? scriptHashes(data.toString('utf8')) : null });
  }
})(PUBLIC, '/');
// Downloads cost data too, and anyone on the internet can ask for them. Per address: 15 MB at once (about 90 page loads), then 15 MB an
// hour. For everyone together: 1 GB a day. Pages the browser already has cost almost nothing. (Kept apart from the voice allowance, so
// nobody outside can use that up.)
const DOWNLOAD_RATE = { cap: 15e6, perSec: 15e6 / 3600 }, DOWNLOAD_DAY = 1e9;
const downloads = new Map(); let downDay = '', downBytes = 0;
function mayDownload(ip, bytes) {
  const day = new Date().toISOString().slice(0, 10); if (day !== downDay) { downDay = day; downBytes = 0; }
  if (downBytes + bytes > DOWNLOAD_DAY) return false;
  let b = downloads.get(ip);
  if (!b) { if (downloads.size >= 5000) downloads.delete(downloads.keys().next().value); b = { tokens: DOWNLOAD_RATE.cap, last: Date.now() }; downloads.set(ip, b); }
  if (!takeToken(b, bytes, DOWNLOAD_RATE)) return false;
  downBytes += bytes; return true;
}

const onRequest = async (req, res) => {
  // A request line the URL parser rejects (for example "GET // HTTP/1.1") must get a plain 400, never crash the server.
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); return res.end(); }
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=(), payment=(), usb=(), serial=(), display-capture=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');       // keep Roger out of Google and other search engines
  // Tell browsers to only ever use HTTPS for this site (only sent over HTTPS: the host's front door sets x-forwarded-proto).
  if (String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https') res.setHeader('Strict-Transport-Security', 'max-age=15552000');
  try {
    if (url.pathname === '/health') { res.writeHead(200); return res.end('ok'); }
    if (url.pathname === '/api/status') return json(res, 200, { ready: accounts ? [...store.users.values()].some((u) => u.role === 'admin') : false });
    if (url.pathname === '/api/login' && req.method === 'POST') return await handleLogin(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    let rel = '/index.html';
    if (url.pathname !== '/') { try { rel = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); } }
    const f = FILES.get(rel);
    if (!f) { res.writeHead(404); return res.end('Not found'); }
    const hdr = { 'Content-Type': f.type, 'Cache-Control': rel.endsWith('.woff2') ? 'public, max-age=31536000, immutable' : 'no-cache', ETag: `W/"${f.tag}"` };
    if (f.scripts) hdr['Content-Security-Policy'] = cspFor(f.scripts, req.headers.host);
    const known = String(req.headers['if-none-match'] || '').includes(f.tag);
    if (!mayDownload(ipKey(clientIp(req)), known || req.method === 'HEAD' ? 500 : f.data.length)) { res.writeHead(429, { 'Retry-After': '600' }); return res.end('Too many downloads. Try again later.'); }
    if (known) { res.writeHead(304, hdr); return res.end(); }
    res.writeHead(200, hdr); res.end(req.method === 'HEAD' ? undefined : f.data);
  } catch (e) { console.error('http error:', e.message); if (!res.headersSent) { res.writeHead(500); } res.end(); }
};
const server = http.createServer((req, res) => {
  onRequest(req, res).catch((e) => { console.error('http error:', e && e.message); try { if (!res.headersSent) res.writeHead(500); res.end(); } catch {} });
});
server.headersTimeout = 15_000; server.requestTimeout = 30_000;        // a client that dribbles its request in slowly is cut off
// Last line of defence: one unexpected error in one request or message is logged, not allowed to take the whole radio down.
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', (e && e.stack) || e));
process.on('uncaughtException', (e) => console.error('uncaught exception:', (e && e.stack) || e));

// ---- websocket -----------------------------------------------------------
const wss = new WebSocketServer({
  server, path: '/ws', maxPayload: MAX_FRAME_BYTES,
  // Only our own page may open a socket (blocks other websites from trying).
  verifyClient: ({ origin, req }) => { if (!origin) return true; try { return new URL(origin).host === req.headers.host; } catch { return false; } },
});

async function handleHello(client, msg) {
  if (client.user) return;
  client.helloTries = (client.helloTries || 0) + 1;
  if (client.helloTries > 6) { try { client.ws.close(4003, 'too many tries'); } catch {} return; }
  const payload = readToken(msg.token, SECRET);
  const user = accounts.userForToken(payload);
  if (!user) { sendTo(client, { type: 'error', code: 'invalid_token' }); try { client.ws.close(4002, 'invalid token'); } catch {} return; }
  if (!msg.pv && Date.now() - (sleptAt.get(user.id) || 0) < 10 * 60_000) {   // an outdated page reconnecting by itself after being disconnected
    sendTo(client, { type: 'error', code: 'callsign_taken', name: OUTDATED_TEXT });    // (old pages show this and stop, keeping the sign-in)
    try { client.ws.close(4012, 'outdated page'); } catch {}
    return;
  }
  const name =cleanName(msg.name, MAX_NAME) || cleanName(user.lastCallsign, MAX_NAME) || cleanName(user.username, MAX_NAME);
  if (callsignTaken(name, client, user.id)) { sendTo(client, { type: 'error', code: 'callsign_taken', name }); return; }
  disconnectUser(user.id, 'signed_in_elsewhere');                      // one live session per account (no sharing logins)
  client.user = user; client.name = name; client.air = !!msg.air; user.lastCallsign = name;
  // Someone (re)connecting gets at least 5 minutes before an idle sleep, but an app that reconnects by itself can't keep Roger awake forever.
  lastVoiceAt = Math.max(lastVoiceAt, Date.now() - IDLE_MS + RECONNECT_GRACE_MS);
  if (Date.now() - lastVoiceAt < IDLE_MS - IDLE_WARN_MS) idleWarned = false;
  store.saveUser(user).catch((e) => console.error('save failed:', e.message));
  sendTo(client, {
    type: 'welcome', id: client.id, name, maxTalkMs: MAX_TALK_MS, pageVer: PAGE_VER,
    token: mintToken(user),                                            // a fresh 30-day sign-in each time, so regulars never have to type their password

    user: { username: user.username, role: user.role, title: user.title || '', faction: accounts.factionName(user) },
    storage: isStaff(client) ? store.kind : undefined,
  });
  broadcastState(); notifyStaff({ type: 'admin_changed' });
}

async function handleAdmin(client, msg) {
  const reply = (r) => sendTo(client, { type: 'admin_result', rid: msg.rid, op: msg.op, ...r });
  const actor = client.user;
  if (!accounts.isStaff(actor)) return reply({ ok: false, error: 'forbidden' });
  try {
    let r;
    switch (msg.op) {
      case 'list': {
        r = accounts.list(actor);
        if (r.ok) r.data.online = authed().map((c) => ({ id: c.id, callsign: c.name, username: c.user.username, role: c.user.role, tag: memberView(c, false).tag, channels: [...c.channels].map((x) => x.name) }));
        break;
      }
      case 'create_user': r = await accounts.createUser(actor, msg); break;
      case 'delete_user': r = await accounts.deleteUser(actor, msg.userId); break;
      case 'set_disabled': r = await accounts.setDisabled(actor, msg.userId, msg.disabled); break;
      case 'reset_password': r = await accounts.resetPassword(actor, msg.userId, msg.password); break;
      case 'set_role': r = await accounts.setRole(actor, msg.userId, msg.role); break;
      case 'set_title': r = await accounts.setTitle(actor, msg.userId, msg.title); break;
      case 'create_faction': r = await accounts.createFaction(actor, msg); break;
      case 'add_faction_user': r = await accounts.addFactionUser(actor, msg); break;
      case 'faction_enabled': r = await accounts.setFactionEnabled(actor, msg.factionId, msg.enabled); break;
      case 'rename_faction': r = await accounts.renameFaction(actor, msg.factionId, msg.name); break;
      case 'delete_faction': r = await accounts.deleteFaction(actor, msg.factionId); break;
      default: r = { ok: false, error: 'Unknown request.' };
    }
    reply(r);
    if (r.ok && msg.op !== 'list') { notifyStaff({ type: 'admin_changed' }); broadcastState(); }
  } catch (e) {
    console.error('admin error:', e.message);
    reply({ ok: false, error: 'The server could not save that. Try again in a moment.' });
  }
}

// Flood protection. Everyone who is signed in is trusted to talk, but nobody should be able to make the server do unlimited work.
//  - control messages (join, leave, key up/down ...): a steady 30 a second, with room for a burst of 60
//  - audio: a steady 128 KB a second (real voice is 32 KB a second uncompressed, far less compressed), with room for a 384 KB burst
//  - at most 24 channels per person, and at most 150 connections that haven't signed in yet
const MSG_RATE = { cap: 60, perSec: 30 }, BYTE_RATE = { cap: 384 * 1024, perSec: 128 * 1024 };
const MAX_CHANNELS_PER_USER = 24, MAX_UNSIGNED = 150, MAX_UNSIGNED_PER_IP = 30;
// Replays: up to 12 MB at once, then 200 KB a second (a full minute of uncompressed talk is 1.9 MB; compressed, about 0.2 MB)
const REPLAY_RATE = { cap: 12e6, perSec: 200e3 }, REPLAY_BACKLOG = 6e6;
function takeToken(bucket, cost, rate) {
  const now = Date.now();
  bucket.tokens = Math.min(rate.cap, bucket.tokens + (now - bucket.last) * rate.perSec / 1000); bucket.last = now;
  if (bucket.tokens < cost) return false;
  bucket.tokens -= cost; return true;
}
function strike(client) {                                       // too many over-limit messages in a short time: disconnect
  const now = Date.now();
  if (now - (client.strikeAt || 0) > 10_000) { client.strikeAt = now; client.strikes = 0; }
  if (++client.strikes > 300) { try { client.ws.close(4008, 'too fast'); } catch {} }
}

wss.on('connection', (ws, req) => {
  const ip = ipKey(clientIp(req)); let unsigned = 0, mine = 0;
  for (const c of clients.values()) if (!c.user) { unsigned++; if (c.ip === ip) mine++; }
  if (unsigned >= MAX_UNSIGNED || mine >= MAX_UNSIGNED_PER_IP) { try { ws.close(1013, 'busy'); } catch {} return; }
  const client = { id: nextClientId++, name: '', user: null, ws, ip, replay: { tokens: REPLAY_RATE.cap, last: Date.now() }, channels: new Set(), talkingIn: null, alive: true,
    rlMsg: { tokens: MSG_RATE.cap, last: Date.now() }, rlBytes: { tokens: BYTE_RATE.cap, last: Date.now() } };
  clients.set(client.id, client);
  const authTimer = setTimeout(() => { if (!client.user) { try { ws.close(4000, 'no sign-in'); } catch {} } }, 15_000);
  ws.on('pong', () => { client.alive = true; });

  const onMessage = async (data, isBinary) => {
    if (ws.readyState !== 1) return;                                   // already being disconnected (kicked, removed, disabled ...): obey nothing more
    // Binary = one chunk of 16 kHz mono Int16 PCM from the current talker.
    if (isBinary) {
      const ch = client.talkingIn;
      if (!client.user || !ch || !ch.talkers.has(client)) return;
      if (!takeToken(client.rlBytes, data.length, BYTE_RATE)) { strike(client); return; }          // sending far more audio than a microphone can make: dropped
      if (isMuted(client, ch)) { releaseFloor(ch, client); sendTo(client, { type: 'muted', ch: ch.name }); broadcastState(); return; }   // muted while talking: cut off
      const opus = client.txCodec === 'opus';
      const packets = opus ? opusPackets(data) : 0;
      if (opus && !packets) return;                                    // not a valid Opus message: never forwarded
      client.lastFrame = Date.now(); lastVoiceAt = client.lastFrame;
      // 6-byte header: which channel (2 bytes) + WHO is speaking (4 bytes), so several speakers in an open net stay separate.
      // The top bit of the channel field (0x8000) marks an Opus message; without it the payload is raw 16 kHz Int16 audio.
      const out = Buffer.allocUnsafe(6 + data.length);
      out.writeUInt16BE(opus ? (0x8000 | ch.id) : ch.id, 0); out.writeUInt32BE(client.id, 2);
      data.copy ? data.copy(out, 6) : Buffer.from(data).copy(out, 6);
      for (const m of ch.members) {
        if (m === client || m.ws.readyState !== 1) continue;
        if (m.selfDeaf || isDeaf(m, ch)) continue;                       // deafened (by themselves or a moderator): they get no audio, so no data is spent on them
        if (opus && !m.opus) continue;                                   // (can't decode it; the talker is only given Opus when everyone can)
        if (m.ws.bufferedAmount > SLOW_CLIENT_BYTES) continue;           // far behind: skip rather than pile up a backlog and delay everything
        m.ws.send(out, { binary: true }); countOut(out.length);
      }
      if (client.rec) {
        if (opus) { if (client.rec.frames < MAX_TALK_MS / OPUS_PACKET_MS) { client.rec.chunks.push(Buffer.from(data)); client.rec.bytes += data.length; client.rec.frames += packets; } }
        else if (client.rec.bytes < MAX_TALK_MS * 32) { client.rec.chunks.push(Buffer.from(data)); client.rec.bytes += data.length; }
      }
      return;
    }

    if (!takeToken(client.rlMsg, 1, MSG_RATE)) { strike(client); return; }
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'hello') { await handleHello(client, msg); return; }
    if (!client.user) return;                                          // nothing else works until you've signed in

    if (msg.type === 'caps') {                                          // what this device can do (sent right after signing in)
      const opus = !!msg.opus;
      if (opus !== !!client.opus) { client.opus = opus; broadcastState(); }
      return;
    }
    if (msg.type === 'deaf') { client.selfDeaf = !!msg.on; return; }   // "Deafen" on their own device: stop sending them audio altogether

    if (msg.type === 'join') {
      const name = cleanName(msg.ch, MAX_NAME).toUpperCase();
      if (!name) return;
      const until = bans.get(`${client.user.id}|${name}`);
      if (until && until > Date.now()) { sendTo(client, { type: 'join_denied', ch: name, reason: 'blocked', minutes: Math.ceil((until - Date.now()) / 60000) }); return; }
      const existing = channels.get(name);
      if (!(existing && client.channels.has(existing)) && client.channels.size >= MAX_CHANNELS_PER_USER) return;   // (one person can't join, or create, endless channels)
      const ch = getChannel(name);
      if (!ch) return;
      ch.members.add(client); client.channels.add(ch);
      const rs = restrictionOf(client, ch); if (rs) sendTo(client, { type: 'restricted', ch: ch.name, mute: !!rs.mute, deaf: !!rs.deaf, by: rs.by, quiet: true });   // still muted / deafened from before
      broadcastState(); notifyStaff({ type: 'admin_changed' });
      sendTo(client, { type: 'history', ch: ch.name, items: history.filter((h) => h.ch === ch.name).slice(-HISTORY_PER_CHANNEL).map(metaOf) });
    } else if (msg.type === 'get_audio') {
      // Replay a past message. Only members of that message's channel may fetch it.
      const item = history.find((h) => h.id === msg.id);
      if (!item || ![...client.channels].some((c) => c.name === item.ch) || isDeaf(client, channels.get(item.ch))) { sendTo(client, { type: 'audio_missing', id: msg.id }); return; }   // (deafened = no replays either)
      if (item.codec === 'opus' && !client.opus) { sendTo(client, { type: 'audio_missing', id: msg.id }); return; }   // (this device can't decode Opus)
      if (dataCapped() || ws.bufferedAmount > REPLAY_BACKLOG || !takeToken(client.replay, item.pcm.length, REPLAY_RATE)) { sendTo(client, { type: 'audio_missing', id: msg.id }); return; }
      const out = Buffer.allocUnsafe(6 + item.pcm.length);
      out.writeUInt16BE(item.codec === 'opus' ? 0xFFFE : 0xFFFF, 0); out.writeUInt32BE(item.id, 2); item.pcm.copy(out, 6);   // 0xFFFF = raw audio, 0xFFFE = Opus messages
      ws.send(out, { binary: true }); countOut(out.length);
    } else if (msg.type === 'leave') {
      const ch = channels.get(String(msg.ch));
      if (ch) { leaveChannel(client, ch); broadcastState(); notifyStaff({ type: 'admin_changed' }); }
    } else if (msg.type === 'ptt_start') {
      const ch = channels.get(String(msg.ch));
      if (!ch || !ch.members.has(client)) return;
      if (dataCapped()) { sendTo(client, { type: 'data_cap', capGb: DATA_CAP / 1e9 }); return; }
      if (isMuted(client, ch)) { sendTo(client, { type: 'muted', ch: ch.name }); return; }
      if (globalMode !== 'open') {                                       // one at a time across ALL channels: whoever got the air first keeps it
        const holder = floorHolder();
        if (holder && holder !== client) { sendTo(client, { type: 'denied', ch: ch.name, by: holder.name, on: holder.talkingIn && holder.talkingIn.name }); return; }
      }
      client.wantCodec = msg.codec === 'opus' ? 'opus' : 'pcm';
      grantFloor(ch, client);
      broadcastAir();
    } else if (msg.type === 'ptt_wait') {
      if (dataCapped()) { sendTo(client, { type: 'data_cap', capGb: DATA_CAP / 1e9 }); return; }
      // "I want the floor as soon as it's free": joins the line, and is granted automatically when it's their turn.
      const ch = channels.get(String(msg.ch));
      if (!ch || !ch.members.has(client) || ch.talkers.has(client)) return;
      if (isMuted(client, ch)) { sendTo(client, { type: 'muted', ch: ch.name }); return; }
      client.wantCodec = msg.codec === 'opus' ? 'opus' : 'pcm';
      unqueue(client); floorLine.push({ c: client, ch });                // one place in the shared line (asking again moves you to the channel you asked on)
      serveWaiters(); broadcastAir();
    } else if (msg.type === 'ptt_unwait') {
      unqueue(client);
    } else if (msg.type === 'still_here') {                              // "Stay connected" after the going-to-sleep warning
      lastVoiceAt = Date.now(); idleWarned = false;
      for (const c of clients.values()) if (c.user) sendTo(c, { type: 'idle_cancel', by: client.name });
    } else if (msg.type === 'ptt_end') {
      if (client.talkingIn) { releaseFloor(client.talkingIn, client); broadcastAir(); }

    } else if (msg.type === 'set_callsign') {
      const name = cleanName(msg.name, MAX_NAME);
      if (!name) { sendTo(client, { type: 'callsign_result', ok: false, error: 'Type a callsign.' }); return; }
      if (callsignTaken(name, client)) { sendTo(client, { type: 'callsign_result', ok: false, error: `"${name}" is in use right now. Pick another.` }); return; }
      client.name = name; client.user.lastCallsign = name;
      store.saveUser(client.user).catch(() => {});
      sendTo(client, { type: 'callsign_result', ok: true, name });
      broadcastState(); notifyStaff({ type: 'admin_changed' });

    } else if (msg.type === 'change_password') {
      const key = 'pw:' + client.user.id, lim = pwLimiter.check(key);
      if (!lim.ok) { sendTo(client, { type: 'password_result', ok: false, error: `Too many tries. Wait ${lim.wait} seconds.` }); return; }
      if (client.pwBusy) return;                                       // one try at a time, so a burst can't slip past the limit
      client.pwBusy = true;
      let r; try { r = await accounts.changeOwnPassword(client.user, String(msg.current || '').slice(0, 200), String(msg.next || '').slice(0, 200)); } finally { client.pwBusy = false; }
      if (!r.ok) pwLimiter.fail(key); else pwLimiter.success(key);
      sendTo(client, r.ok ? { type: 'password_result', ok: true, token: mintToken(client.user) } : { type: 'password_result', ok: false, error: r.error });

    // ---- moderation ----
    } else if (msg.type === 'mod_kick_channel') {
      const target = clients.get(Number(msg.id)), ch = channels.get(String(msg.ch));
      if (!isStaff(client) || !target || !target.user || target === client || !accounts.canManage(client.user, target.user) || !ch || !ch.members.has(target)) return;
      leaveChannel(target, ch);
      bans.set(`${target.user.id}|${ch.name}`, Date.now() + KICK_BLOCK_MS);
      sendTo(target, { type: 'kicked', ch: ch.name, by: client.name, minutes: KICK_BLOCK_MS / 60000 });
      store.addAudit(client.user.username, 'kicked_from_channel', target.user.username, ch.name);
      broadcastState(); notifyStaff({ type: 'admin_changed' });
    } else if (msg.type === 'mod_restrict') {
      // Moderators mute (can't talk) and/or deafen (can't hear) someone on one channel. Same rules as kicking: only people you may manage.
      const target = clients.get(Number(msg.id)), ch = channels.get(String(msg.ch));
      if (!isStaff(client) || !target || !target.user || target === client || !accounts.canManage(client.user, target.user) || !ch || !ch.members.has(target)) return;
      const key = `${target.user.id}|${ch.name}`, cur = restrictionOf(target, ch) || { mute: false, deaf: false };
      const next = { mute: msg.mute === undefined ? !!cur.mute : !!msg.mute, deaf: msg.deaf === undefined ? !!cur.deaf : !!msg.deaf, by: client.name, until: Date.now() + RESTRICT_MS };
      if (!next.mute && !next.deaf) restrictions.delete(key); else restrictions.set(key, next);
      if (next.mute && !cur.mute) { unqueue(target, ch); releaseFloor(ch, target); }          // muted: off the air now
      if (next.mute !== !!cur.mute) store.addAudit(client.user.username, next.mute ? 'muted' : 'unmuted', target.user.username, ch.name);
      if (next.deaf !== !!cur.deaf) store.addAudit(client.user.username, next.deaf ? 'deafened' : 'undeafened', target.user.username, ch.name);
      sendTo(target, { type: 'restricted', ch: ch.name, mute: next.mute, deaf: next.deaf, by: client.name });
      broadcastState(); notifyStaff({ type: 'admin_changed' });
    } else if (msg.type === 'mod_set_mode') {
      // Moderators switch the WHOLE radio between "one at a time" and "open net" (it can be changed from any channel's page).
      const mode = msg.mode === 'open' ? 'open' : 'queue';
      if (!isStaff(client) || globalMode === mode) return;
      globalMode = mode;
      for (const ch of channels.values()) ch.mode = mode;
      if (mode === 'queue') {                                            // back to one at a time: whoever started talking first keeps the air
        const keep = floorHolder();
        for (const t of talkingNow()) if (t !== keep) { const was = t.talkingIn; releaseFloor(was, t, true); sendTo(t, { type: 'timeout', ch: was.name }); }
      }
      serveWaiters();                                                    // switching to open net: everyone waiting goes on air now
      store.setMeta('global_mode', mode).catch((e) => console.error('could not save the mode:', e.message));
      store.addAudit(client.user.username, 'set_channel_mode', 'ALL CHANNELS', mode === 'open' ? 'open net' : 'one at a time');
      for (const m of clients.values()) if (m.user) sendTo(m, { type: 'mode_changed', ch: 'ALL CHANNELS', mode, by: client.name });
      broadcastState(); notifyStaff({ type: 'admin_changed' });
    } else if (msg.type === 'mod_disconnect') {
      // Disconnect one person (for example someone AFK). Unlike "sign out", they keep their sign-in and can reconnect with one click.
      const target = clients.get(Number(msg.id));
      if (!isStaff(client) || !target || !target.user || target === client || !accounts.canManage(client.user, target.user)) return;
      putToSleep(target, 'mod', client.name);
      store.addAudit(client.user.username, 'disconnected', target.user.username);
      notifyStaff({ type: 'admin_changed' });
    } else if (msg.type === 'mod_disconnect_all') {
      // Disconnect everyone this moderator may manage, except whoever is talking right now.
      if (!isStaff(client)) return;
      let n = 0;
      for (const t of [...clients.values()]) if (t.user && t !== client && !t.talkingIn && accounts.canManage(client.user, t.user)) { putToSleep(t, 'mod', client.name); n++; }
      store.addAudit(client.user.username, 'disconnected_all', `${n} people`);
      notifyStaff({ type: 'admin_changed' });
    } else if (msg.type === 'mod_kick_app') {
      const target = clients.get(Number(msg.id));
      if (!isStaff(client) || !target || !target.user || target === client || !accounts.canManage(client.user, target.user)) return;
      target.user.tokver++;                                              // their saved login stops working: they must sign in again
      store.saveUser(target.user).catch(() => {});
      sendTo(target, { type: 'kicked_app', reason: 'kicked', by: client.name });
      store.addAudit(client.user.username, 'kicked_from_app', target.user.username);
      endConnection(target, 4001, 'kicked');
      notifyStaff({ type: 'admin_changed' });

    } else if (msg.type === 'admin') {
      await handleAdmin(client, msg);
    }
  };
  ws.on('message', (data, isBinary) => { onMessage(data, isBinary).catch((e) => console.error('message error:', e.message)); });

  ws.on('close', () => {
    clearTimeout(authTimer);
    for (const ch of [...client.channels]) leaveChannel(client, ch);
    clients.delete(client.id);
    if (client.user) { broadcastState(); notifyStaff({ type: 'admin_changed' }); }
  });
  ws.on('error', () => {});
});

// Drop dead connections so a vanished player can't keep holding the floor.
setInterval(() => {
  for (const c of clients.values()) {
    if (!c.alive) { c.ws.terminate(); continue; }
    c.alive = false; c.ws.ping();
  }
}, 8_000);

// Hosting proxies can take a while to report a dropped player. A live talker sends audio
// every ~20 ms, so if the floor holder goes silent for 3 s, take the floor back.
setInterval(() => {
  const now = Date.now();
  let changed = false;
  for (const ch of channels.values()) {
    for (const t of [...ch.talkers]) {
      if (now - (t.lastFrame || 0) > 3000) {
        releaseFloor(ch, t);
        sendTo(t, { type: 'timeout', ch: ch.name });
        changed = true;
      }
    }
  }
  let lifted = false;
  for (const [k, r] of restrictions) if (r.until < now) { restrictions.delete(k); lifted = true; }     // a mute / deafen that has run its 12 hours
  if (lifted) broadcastState(); else if (changed) broadcastAir();
  for (const [k, until] of bans) if (until < now) bans.delete(k);
  for (const [k, t] of sleptAt) if (now - t > 10 * 60_000) sleptAt.delete(k);
  idleCheck();
}, 1000);

// ---- start ---------------------------------------------------------------
let store;
async function main() {
  store = await createStore({ databaseUrl: process.env.DATABASE_URL, dataDir: process.env.DATA_DIR });
  if (!store.meta.secret) await store.setMeta('secret', crypto.randomBytes(32).toString('hex'));   // signs login tokens; kept with the accounts
  SECRET = store.meta.secret;
  globalMode = store.meta.global_mode === 'open' ? 'open' : 'queue';    // the radio-wide mode (older per-channel settings are not carried over: one at a time is the default)
  for (const ch of channels.values()) ch.mode = globalMode;
  accounts = new Accounts(store, { disconnectUser, onlineUserIds: () => new Set(authed().map((c) => c.user.id)) });

  const boot = await accounts.bootstrapAdmin(process.env.ADMIN_USER, process.env.ADMIN_PASSWORD);
  const hasAdmin = [...store.users.values()].some((u) => u.role === 'admin');
  console.log(`Accounts stored in: ${store.kind}${store.kind === 'file' ? '  (temporary on free hosting - set DATABASE_URL)' : ''}`);
  if (boot === 'invalid') console.error('ADMIN_USER / ADMIN_PASSWORD are not valid (username 3-24 letters/numbers, password 8+ characters).');
  if (!hasAdmin) console.error('NO ADMIN ACCOUNT YET. Set ADMIN_USER and ADMIN_PASSWORD, then restart. Nobody can sign in until then.');
  else console.log(`Admin account ready (${boot}).`);

  server.listen(PORT, () => console.log(`Roger listening on :${PORT}`));
  try { const d = JSON.parse(store.meta.data_meter || '{}'); if (d.month === monthKey()) { dataMonth = d.month; dataBytes = Number(d.bytes) || 0; dataWarned = !!d.warned; } } catch {}
  setInterval(saveDataMeter, 60_000).unref();
  if (DATA_CAP) console.log(`Monthly data limit: ${DATA_CAP / 1e9} GB (used so far this month: ${(dataBytes / 1e9).toFixed(4)} GB).`);
  const bye = async () => { try { await saveDataMeter(); await store.close(); } catch {} process.exit(0); };
  process.on('SIGTERM', bye); process.on('SIGINT', bye);
}
main().catch((e) => { console.error('Failed to start:', e); process.exit(1); });

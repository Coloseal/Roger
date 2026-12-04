// "Roger has moved" mode. Used on the OLD host after Roger moves (set MOVED_TO=https://new-address there).
// It uses no database and almost no resources, and it only wakes when an old app or an old link still points here:
//  - web pages get a short notice with a link to the new address
//  - old apps that connect are told to restart / update, and stop reconnecting
//  - phones still get the app update (android-version.json + Roger.apk), so the Android app can move itself
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const TO = String(process.env.MOVED_TO).replace(/\/+$/, '');
const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, '..', 'public');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Roger has moved</title><meta name="robots" content="noindex">
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0a0e14;color:#cfd8e3;font:15px/1.5 system-ui,sans-serif}
main{max-width:460px;padding:28px}h1{font-size:20px;color:#7ee787}a{color:#79c0ff}li{margin:6px 0}</style></head><body><main>
<h1>Roger has moved</h1>
<p>Roger now lives at <a href="${esc(TO)}/">${esc(TO.replace(/^https?:\/\//, ''))}</a>. Your account and password are the same.</p>
<ul>
<li><b>Website:</b> use the new address above.</li>
<li><b>Windows app:</b> quit Roger (right-click the tray icon, Quit) and open it again. It updates itself to the new address.</li>
<li><b>Mac / Linux app:</b> download the new version from the Roger releases page.</li>
<li><b>Android app:</b> open Roger. It offers the update; install it.</li>
</ul></main></body></html>`;
const MOVED_TEXT = `Roger moved to ${TO.replace(/^https?:\/\//, '')}. Restart Roger to update it (Windows: tray icon, Quit, open again)`;

const server = http.createServer((req, res) => {
  let p = '/';
  try { p = new URL(req.url, 'http://x').pathname; } catch { res.writeHead(400); return res.end(); }
  const common = { 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex', 'Cache-Control': 'no-cache' };
  if (p === '/health') { res.writeHead(200, common); return res.end('ok'); }
  if (p === '/android-version.json' || p === '/Roger.apk') {           // phones update themselves from here, to a version that uses the new address
    return fs.readFile(path.join(PUBLIC, p.slice(1)), (err, data) => {
      if (err) { res.writeHead(404, common); return res.end(); }
      res.writeHead(200, { ...common, 'Content-Type': p.endsWith('.apk') ? 'application/vnd.android.package-archive' : 'application/json' });
      res.end(data);
    });
  }
  // Ordinary browsers go straight to the new address. The old Windows / Mac / Linux and Android apps get the notice instead
  // (moving them inside the old app would leave their microphone permission on the old address); they update themselves.
  const ua = String(req.headers['user-agent'] || '');
  if (!/Electron|; wv\)|RogerApp/.test(ua) && req.method === 'GET') { res.writeHead(302, { ...common, Location: TO + '/' }); return res.end(); }
  res.writeHead(200, { ...common, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'" });
  res.end(PAGE);
});
server.headersTimeout = 15_000; server.requestTimeout = 30_000;

// Old Roger pages: answer their sign-in with a message they understand and that stops them reconnecting (their sign-in is kept).
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 4096 });
wss.on('connection', (ws) => {
  const t = setTimeout(() => { try { ws.close(4013, 'moved'); } catch {} }, 10_000);
  ws.on('message', (d, bin) => {
    if (bin) return;
    let m; try { m = JSON.parse(String(d)); } catch { return; }
    if (m && m.type === 'hello') {
      try { ws.send(JSON.stringify({ type: 'error', code: 'callsign_taken', name: MOVED_TEXT })); } catch {}
      clearTimeout(t); try { ws.close(4013, 'moved'); } catch {}
    }
  });
  ws.on('error', () => {});
});
process.on('uncaughtException', (e) => console.error('uncaught:', e && e.message));
server.listen(PORT, () => console.log(`Roger "moved" notice listening on :${PORT}, pointing to ${TO}`));

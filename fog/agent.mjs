// Srishti fog PC program.
// The camera (Nikon Z8, "Wi-Fi -> FTP server") sends each photo to this PC. This program
// makes the preview, reads the faces and sends everything to the gallery. Nobody has to touch it.
// Run several PCs at once if you like: each camera points at one PC; the same photo is never added twice.
//
// Start: start.bat   (needs Node.js 22 or newer, and Microsoft Edge or Chrome)
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import FtpSrv from 'ftp-srv';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(process.argv[2] ? path.resolve(process.argv[2]) : path.join(HERE, 'config.json'), 'utf8'));
const FOLDER = path.resolve(HERE, cfg.folder || 'incoming');
const NAME = (cfg.name || os.hostname()).replace(/[^\w .-]/g, '').slice(0, 40) || 'fog';
const SENT_FILE = path.join(FOLDER, '..', 'sent-' + NAME + '.json');
const IMG = /\.(jpe?g|png|webp)$/i;
const TYPE = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

fs.mkdirSync(FOLDER, { recursive: true });
const sent = new Set(fs.existsSync(SENT_FILE) ? JSON.parse(fs.readFileSync(SENT_FILE, 'utf8')) : []);
const stats = { sent: 0, waiting: 0, failed: 0 };

// ---------- local web server: gives the hidden browser its page, the face models, and the photo files ----------
const LOCAL = await new Promise((ok) => {
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let file;
    if (u.pathname === '/') file = path.join(HERE, 'page.html');
    else if (u.pathname.startsWith('/face/')) file = path.join(HERE, 'face', path.normalize(u.pathname.slice(6)));
    else if (u.pathname === '/file') file = path.resolve(u.searchParams.get('p') || '');
    // only this program's own files and photos inside the incoming folder are served
    const okRoot = file && (file === path.join(HERE, 'page.html') || file.startsWith(path.join(HERE, 'face') + path.sep) || file.startsWith(FOLDER + path.sep));
    if (!okRoot || !fs.existsSync(file)) { res.writeHead(404).end(); return; }
    const ext = path.extname(file).slice(1).toLowerCase();
    res.writeHead(200, { 'content-type': TYPE[ext] || { html: 'text/html', js: 'text/javascript', json: 'application/json' }[ext] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  srv.listen(0, '127.0.0.1', () => ok('http://127.0.0.1:' + srv.address().port));
});

// ---------- hidden browser that does the picture work on the graphics card ----------
function findBrowser() {
  const list = [cfg.browser, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe'];
  const f = list.find((p) => p && fs.existsSync(p));
  if (!f) throw new Error('Microsoft Edge or Chrome was not found. Put its full path in config.json as "browser".');
  return f;
}
let browser = null;
async function startBrowser() {
  const port = 9600 + Math.floor(Math.random() * 300);
  const prof = path.join(os.tmpdir(), 'srishti-fog-' + NAME.replace(/\W/g, '_'));
  const proc = spawn(findBrowser(), ['--headless=new', '--remote-debugging-port=' + port, '--user-data-dir=' + prof, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
  let ver;
  for (let i = 0; i < 80 && !ver; i++) { try { ver = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); } catch { await sleep(250); } }
  if (!ver) throw new Error('the hidden browser did not start');
  const ws = new WebSocket(ver.webSocketDebuggerUrl);
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = () => no(new Error('browser link failed')); });
  let n = 0; const waiters = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && waiters.has(m.id)) { const [ok, no] = waiters.get(m.id); waiters.delete(m.id); m.error ? no(new Error(m.error.message)) : ok(m.result); }
  };
  ws.onclose = () => { for (const [, no] of waiters.values()) no(new Error('browser closed')); waiters.clear(); browser = null; };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++n; waiters.set(id, [ok, no]); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetId } = await send('Target.createTarget', { url: LOCAL + '/' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const run = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  for (let i = 0; i < 40; i++) { if (await run(`typeof work === 'function' && typeof faceapi === 'object'`).catch(() => false)) break; await sleep(250); }
  const backend = await run(`loadFace()`);
  log('Face reading ready (' + (backend === 'webgl' ? 'graphics card' : backend) + ')');
  return { run, stop: () => { try { proc.kill(); } catch {} } };
}

// ---------- sending to the gallery ----------
const API = cfg.server.replace(/\/+$/, '') + '/api';
async function post(p, headers, body) {
  const r = await fetch(API + p, { method: 'POST', headers: { 'x-upload-key': cfg.key, ...headers }, body });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${p.split('/')[1]}: ${r.status} ${j.error || ''}`);
  return j;
}
function remember(hash) { sent.add(hash); fs.writeFileSync(SENT_FILE, JSON.stringify([...sent].slice(-20000))); }

async function handle(file) {
  const buf = fs.readFileSync(file);
  const hash = createHash('sha256').update(buf).digest('hex');
  if (sent.has(hash)) return 'already sent';
  if (!browser) browser = await startBrowser();
  const t0 = Date.now();
  const r = await browser.run(`work(${JSON.stringify(LOCAL + '/file?p=' + encodeURIComponent(file))}, ${cfg.shrinkOverBytes ?? 4e6}, ${cfg.longSide ?? 3000})`);
  const body = r.body ? Buffer.from(r.body, 'base64') : buf;
  const type = r.body ? 'image/jpeg' : TYPE[path.extname(file).slice(1).toLowerCase()];
  const up = await post('/photos', { 'content-type': type, 'x-hash': hash }, body);
  if (!up.dup) {
    await post('/thumbs/' + up.file, { 'content-type': 'image/jpeg', 'x-w': String(r.w), 'x-h': String(r.h) }, Buffer.from(r.thumb, 'base64'));
    await post('/faces/' + up.file, { 'content-type': 'application/json' }, JSON.stringify({ faces: r.faces }));
  }
  remember(hash);
  return up.dup ? 'already in the gallery' : `sent, ${r.faces.length} face${r.faces.length === 1 ? '' : 's'}, ${((Date.now() - t0) / 1000).toFixed(1)} s`;
}

// ---------- watch the incoming folder (FTP uploads and files dropped in by hand both land here) ----------
function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out); else if (IMG.test(e.name)) out.push(p);
  }
  return out;
}
const seen = new Map(); // path -> "size|mtime" seen on the last look; a file is taken when that stops changing
const done = new Set(), tries = new Map();
async function loop() {
  for (;;) {
    let todo = [];
    try {
      for (const f of walk(FOLDER)) {
        if (done.has(f)) continue;
        const st = fs.statSync(f), k = st.size + '|' + st.mtimeMs;
        if (!st.size || seen.get(f) !== k) { seen.set(f, k); continue; } // still being written
        todo.push([st.mtimeMs, f]);
      }
    } catch (e) { log('Cannot read the incoming folder:', e.message); }
    todo.sort((a, b) => a[0] - b[0]);
    stats.waiting = todo.length;
    for (const [, f] of todo) {
      try {
        const what = await handle(f);
        done.add(f); stats.waiting--;
        if (!what.startsWith('already')) { stats.sent++; log(path.basename(f), '->', what); }
      } catch (e) {
        const n = (tries.get(f) || 0) + 1; tries.set(f, n);
        log(path.basename(f), 'NOT sent (try ' + n + '):', e.message);
        if (n >= 5) { done.add(f); stats.failed++; stats.waiting--; log(path.basename(f), 'given up. Restart the program to try it again.'); }
        if (browser && /browser|Target|closed/i.test(e.message)) { browser.stop(); browser = null; }
        await sleep(3000); // no internet etc: wait, then carry on; nothing is lost, files stay in the folder
      }
    }
    await sleep(1500);
  }
}

// ---------- FTP server for the camera ----------
const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
const lan = cfg.ip || ips[0] || '127.0.0.1';
const ftp = new FtpSrv({
  url: 'ftp://0.0.0.0:' + cfg.ftpPort,
  pasv_url: (addr) => (addr === '127.0.0.1' || addr === '::1' ? '127.0.0.1' : lan),
  pasv_min: cfg.pasvMin || 50000, pasv_max: cfg.pasvMax || 50050,
  anonymous: false, greeting: 'Srishti fog',
  log: { info() {}, debug() {}, warn() {}, error() {}, trace() {}, fatal() {}, child() { return this; } },
});
ftp.on('login', ({ username, password }, ok, no) => (username === cfg.ftpUser && password === cfg.ftpPass ? ok({ root: FOLDER }) : no(new Error('wrong user name or password'))));
ftp.on('client-error', () => {});
await ftp.listen();

async function report() {
  try { await post('/fog', { 'content-type': 'application/json' }, JSON.stringify({ name: NAME, ...stats })); return true; }
  catch (e) { log('Cannot reach the gallery:', e.message); return false; }
}

console.log(`
Srishti fog PC "${NAME}" is running.

  Set the camera's FTP server to:
    Address    ${lan}${ips.length > 1 ? '   (this PC also has: ' + ips.filter((i) => i !== lan).join(', ') + ')' : ''}
    Port       ${cfg.ftpPort}
    User name  ${cfg.ftpUser}
    Password   ${cfg.ftpPass}
    Passive mode: ON

  Photos arrive in: ${FOLDER}
  You can also drop photos into that folder by hand.
  Gallery: ${cfg.server}
  Leave this window open. Close it to stop.
`);
if (await report()) log('Connected to the gallery.');
setInterval(report, 30000);
browser = await startBrowser().catch((e) => { log('Face reading could not start yet:', e.message); return null; });
loop();

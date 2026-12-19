// Photo gallery Worker, served under /srishti. Storage: one R2 bucket.
//   srishti/photos/<time>-<uuid>   image as uploaded
//   srishti/thumbs/<time>-<uuid>   small preview for the grid, customMetadata w,h = photo size
//   srishti/faces.json             face index: { <photo file>: [<face code>, ...] }
//   srishti/hashes/<sha256>        marker per uploaded file content, so the same photo is not added twice
//   srishti/fog/<pc name>          last status report from each fog PC
//   srishti/assets/...             intro video, logo, face library + models
// Public  = /srishti/media  view only, no login, search by face scan.
// Admin   = /srishti/admin  logs in with ADMIN_USER / ADMIN_PASS (Worker secrets), uploads + deletes.
// Fog PCs = the program in /fog, sends photos with the UPLOAD_KEY secret (can add, cannot delete).
//
// Face search: faces are read in the browser (face-api). A face becomes a 128-number
// code, sent here as 128 bytes in base64. The camera picture itself never leaves the device.
const BASE = "/srishti";
const MEDIA = BASE + "/media"; // public page, and the API / images / assets under it
const PREFIX = "srishti";
const INDEX = PREFIX + "/faces.json";
const MAX_BYTES = 15 * 1024 * 1024;
const MAX_THUMB = 600 * 1024;
// Face distance: 0 = identical, bigger = less alike. Measured on real photos: the same person in two
// photos came out at 0.42-0.49, different people (even relatives) at 0.50 and up.
const MATCH = 0.5; // scanned face to photo face: below this = same person
const LOOSE = 0.6; // fallback: if nothing is under MATCH, the single nearest face counts when under this
const NEAR = 0.45; // photo face to photo face: below this = same person (photos agree more tightly)
const MAYBE = 0.65; // a weaker match is still accepted when it is NEAR a face already matched
const Q = 200; // face code scale: byte = (value + 0.64) * Q
const LIST_TTL = 5; // seconds the public photo list is cached
const FILE_RE = /^\d+-[a-f0-9-]{36}$/;
const HASH_RE = /^[a-f0-9]{64}$/;
const NAME_RE = /^[\w .-]{1,40}$/;
const ASSET_RE = /^[\w-]+(\/[\w.-]+)+$/;
const COOKIE = "ps_admin";
const SESSION_DAYS = 30;
const TYPES = { js: "text/javascript", json: "application/json", bin: "application/octet-stream", png: "image/png", woff2: "font/woff2" };

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

const enc = new TextEncoder();
const hex = (buf) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

async function hmac(env, text) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(`${env.ADMIN_USER}:${env.ADMIN_PASS}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}

// compare without leaking where the strings differ
async function same(a, b) {
  const [x, y] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(x, y);
}

async function isAdmin(request, env) {
  if (!env.ADMIN_USER || !env.ADMIN_PASS) return false;
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)ps_admin=(\d+)\.([a-f0-9]{64})/);
  if (!m || Number(m[1]) < Date.now()) return false;
  return same(m[2], await hmac(env, m[1]));
}

// may add photos: a logged-in admin, or a fog PC holding the upload key
async function canWrite(request, env) {
  const key = request.headers.get("x-upload-key");
  if (key && env.UPLOAD_KEY && (await same(key, env.UPLOAD_KEY))) return true;
  return isAdmin(request, env);
}

async function listAll(bucket, prefix, meta) {
  const out = [];
  let cursor;
  do {
    const r = await bucket.list({ prefix, cursor, include: meta ? ["customMetadata"] : undefined });
    out.push(...r.objects);
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  return out;
}

// newest first: [file, width, height] or [file] when the preview is not made yet
async function listPhotos(env) {
  const [photos, thumbs] = await Promise.all([
    listAll(env.PHOTOS, `${PREFIX}/photos/`),
    listAll(env.PHOTOS, `${PREFIX}/thumbs/`, true),
  ]);
  const dim = {};
  for (const o of thumbs) {
    dim[o.key.split("/").pop()] = [Number(o.customMetadata?.w) || 0, Number(o.customMetadata?.h) || 0];
  }
  return photos
    .map((o) => {
      const f = o.key.split("/").pop();
      return dim[f] ? [f, dim[f][0], dim[f][1]] : [f];
    })
    .reverse();
}

// a face code must be exactly 128 bytes in base64
function faceOk(s) {
  if (typeof s !== "string" || s.length !== 172) return false;
  try {
    return atob(s).length === 128;
  } catch {
    return false;
  }
}

const bytes = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
function dist2(a, b) {
  let d = 0;
  for (let i = 0; i < 128; i++) {
    const x = a[i] - b[i];
    d += x * x;
  }
  return d;
}

// the face index is kept in memory for a few seconds: searches arrive every few seconds per viewer
let memo = { t: 0, v: null };
async function readIndex(env, fresh) {
  if (!fresh && memo.v && Date.now() - memo.t < LIST_TTL * 1000) return memo.v;
  const o = await env.PHOTOS.get(INDEX);
  memo = { t: Date.now(), v: o ? await o.json() : {} };
  return memo.v;
}

// read-change-write with an etag check, so two uploaders cannot overwrite each other
async function updateIndex(env, change) {
  for (let i = 0; i < 15; i++) {
    // several PCs may save at the same moment: the loser waits a random moment and tries again
    if (i) await new Promise((r) => setTimeout(r, 40 + Math.random() * 120 * i));
    const o = await env.PHOTOS.get(INDEX);
    if (!o) {
      await env.PHOTOS.put(INDEX, "{}", { onlyIf: new Headers({ "if-none-match": "*" }) });
      continue;
    }
    const data = await o.json();
    change(data);
    const r = await env.PHOTOS.put(INDEX, JSON.stringify(data), {
      onlyIf: { etagMatches: o.etag },
    });
    if (r) {
      memo = { t: Date.now(), v: data };
      return true;
    }
  }
  return false;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const method = request.method;
    let path = url.pathname.replace(/\/+$/, "");

    if (path === "") return Response.redirect(url.origin + MEDIA, 302);
    if (method === "GET" && path === BASE + "/admin") return html(ADMIN);
    if (path !== MEDIA && !path.startsWith(MEDIA + "/")) {
      return new Response("Not found", { status: 404 });
    }
    path = path.slice(MEDIA.length); // "", "/api/...", "/img/...", "/thumb/...", "/assets/..."

    // the public photo list is cached under this key; uploads and deletes clear it
    const listKey = new Request(url.origin + MEDIA + "/api/photos?public=1");
    const listChanged = () => ctx.waitUntil(caches.default.delete(listKey));

    if (method === "GET" && path === "") return html(PUBLIC);

    // intro video; byte ranges are needed for iPhone/Safari playback
    if (method === "GET" && path === "/intro.mp4") {
      const obj = await env.PHOTOS.get(`${PREFIX}/assets/intro.mp4`, { range: request.headers });
      if (!obj) return new Response("Not found", { status: 404 });
      const h = {
        "content-type": "video/mp4",
        "accept-ranges": "bytes",
        "cache-control": "public, max-age=86400",
        etag: obj.httpEtag,
      };
      if (request.headers.has("range") && obj.range) {
        const off = obj.range.offset ?? obj.size - obj.range.suffix;
        const len = obj.range.length ?? obj.size - off;
        h["content-range"] = `bytes ${off}-${off + len - 1}/${obj.size}`;
        h["content-length"] = String(len);
        return new Response(obj.body, { status: 206, headers: h });
      }
      h["content-length"] = String(obj.size);
      return new Response(obj.body, { headers: h });
    }

    // static files: logo, face library + models
    if (method === "GET" && path.startsWith("/assets/")) {
      const name = path.slice(8);
      if (!ASSET_RE.test(name) || name.includes("..")) return new Response("Not found", { status: 404 });
      const obj = await env.PHOTOS.get(`${PREFIX}/assets/${name}`);
      if (!obj) return new Response("Not found", { status: 404 });
      return new Response(obj.body, {
        headers: {
          "content-type": TYPES[name.split(".").pop()] || "application/octet-stream",
          "cache-control": "public, max-age=604800",
          etag: obj.httpEtag,
        },
      });
    }

    if (method === "GET" && (path.startsWith("/img/") || path.startsWith("/thumb/"))) {
      const thumb = path.startsWith("/thumb/");
      const file = path.slice(thumb ? 7 : 5);
      if (!FILE_RE.test(file)) return new Response("Not found", { status: 404 });
      let obj = thumb ? await env.PHOTOS.get(`${PREFIX}/thumbs/${file}`) : null;
      // no preview yet: send the photo itself, cached only briefly so the preview takes over later
      const fallback = thumb && !obj;
      if (!obj) obj = await env.PHOTOS.get(`${PREFIX}/photos/${file}`);
      if (!obj) return new Response("Not found", { status: 404 });
      return new Response(obj.body, {
        headers: {
          "content-type": obj.httpMetadata?.contentType || "image/jpeg",
          "cache-control": fallback ? "public, max-age=60" : "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        },
      });
    }

    if (method === "POST" && path === "/api/login") {
      const b = await request.json().catch(() => ({}));
      const ok =
        env.ADMIN_USER &&
        env.ADMIN_PASS &&
        (await same(String(b.user || ""), env.ADMIN_USER)) &
          (await same(String(b.pass || ""), env.ADMIN_PASS));
      if (!ok) return json({ error: "Wrong user name or password" }, 401);
      const exp = String(Date.now() + SESSION_DAYS * 86400e3);
      const secure = url.protocol === "https:" ? " Secure;" : "";
      return json({ ok: true }, 200, {
        "set-cookie": `${COOKIE}=${exp}.${await hmac(env, exp)}; Path=${BASE}; HttpOnly;${secure} SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}`,
      });
    }

    if (method === "POST" && path === "/api/logout") {
      return json({ ok: true }, 200, {
        "set-cookie": `${COOKIE}=; Path=${BASE}; HttpOnly; SameSite=Strict; Max-Age=0`,
      });
    }

    // photo list. Public: cached a few seconds (every viewer asks every few seconds).
    // Admin: always fresh, plus which photos still need faces read or a preview made.
    if (method === "GET" && path === "/api/photos") {
      if (await isAdmin(request, env)) {
        const [photos, index, fog] = await Promise.all([
          listPhotos(env),
          readIndex(env, true),
          listAll(env.PHOTOS, `${PREFIX}/fog/`, true),
        ]);
        return json({
          admin: true,
          photos,
          fog: fog.map((o) => ({ ...o.customMetadata, at: o.uploaded.getTime() })),
          unindexed: photos.filter((p) => !(p[0] in index)).map((p) => p[0]),
          nothumb: photos.filter((p) => p.length < 3).map((p) => p[0]),
        });
      }
      // cached at Cloudflare only; the browser must never keep it, or a fresh login would still look logged out
      let body;
      const hit = await caches.default.match(listKey);
      if (hit) body = await hit.text();
      else {
        body = JSON.stringify({ admin: false, photos: await listPhotos(env) });
        ctx.waitUntil(
          caches.default.put(
            listKey,
            new Response(body, { headers: { "content-type": "application/json", "cache-control": `public, max-age=${LIST_TTL}` } }),
          ),
        );
      }
      return new Response(body, { headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }

    // public: which photos contain this face
    if (method === "POST" && path === "/api/match") {
      const b = await request.json().catch(() => ({}));
      // one person may send up to 3 codes: looking straight, and turned to each side
      const codes = String(b.face || "").split(".");
      if (codes.length > 3 || !codes.every(faceOk)) return json({ error: "Bad face" }, 400);
      const mes = codes.map(bytes);
      const index = await readIndex(env);
      if (!memo.dec) memo.dec = Object.entries(index).map(([file, faces]) => [file, faces.map(bytes)]);
      const t1 = (MATCH * Q) ** 2, t2 = (NEAR * Q) ** 2, t3 = (MAYBE * Q) ** 2;
      const hits = new Map(), seeds = [], maybe = [];
      let best = Infinity, bestFile = null, bestFace = null;
      // step 1: photos with a face clearly like the scanned one
      for (const [file, faces] of memo.dec) {
        for (const f of faces) {
          let d = Infinity;
          for (const m of mes) d = Math.min(d, dist2(f, m));
          if (d < best) { best = d; bestFile = file; bestFace = f; }
          if (d < t1) {
            seeds.push(f);
            if (!hits.has(file) || d < hits.get(file)) hits.set(file, d);
          } else if (d < t3) maybe.push([file, f, d]);
        }
      }
      // A phone selfie in different light sits further from the event photos than photo-to-photo does.
      // Nothing clear found: accept the single nearest face if it is still fairly close (LOOSE).
      if (!seeds.length && bestFace && best < (LOOSE * Q) ** 2) {
        seeds.push(bestFace);
        hits.set(bestFile, best);
      }
      // step 2: weaker matches count only if they are very like a face found in step 1
      for (const [file, f, d] of maybe) {
        if (!hits.has(file) && seeds.some((s) => dist2(f, s) < t2)) hits.set(file, d);
      }
      const near = best === Infinity ? null : Math.round((Math.sqrt(best) / Q) * 100) / 100;
      console.log("match", JSON.stringify({ near, found: hits.size, photosWithFaces: memo.dec.filter((x) => x[1].length).length }));
      return json({ files: [...hits].sort((a, c) => a[1] - c[1]).map((h) => h[0]), near });
    }

    // admin: upload
    if (method === "POST" && path === "/api/photos") {
      if (!(await canWrite(request, env))) return json({ error: "Admin only" }, 403);
      const type = request.headers.get("content-type") || "";
      const size = Number(request.headers.get("content-length") || 0);
      if (!/^image\/(jpeg|png|webp|gif|heic|heif|avif)$/.test(type))
        return json({ error: "Images only" }, 415);
      if (!size || size > MAX_BYTES) return json({ error: "Max 15 MB per photo" }, 413);
      // same file content sent before (another fog PC, a restart): do not add it again
      const hash = request.headers.get("x-hash") || "";
      if (hash && !HASH_RE.test(hash)) return json({ error: "Bad hash" }, 400);
      // The hash marker is claimed first, and only one sender can create it (If-None-Match: *),
      // so two PCs sending the same photo at the same instant still end up with one photo.
      let file = `${Date.now()}-${crypto.randomUUID()}`;
      if (hash) {
        const mine = await env.PHOTOS.put(`${PREFIX}/hashes/${hash}`, "", {
          customMetadata: { file },
          onlyIf: new Headers({ "if-none-match": "*" }),
        });
        if (!mine) {
          const seen = await env.PHOTOS.head(`${PREFIX}/hashes/${hash}`);
          const other = seen?.customMetadata?.file;
          if (other && FILE_RE.test(other)) {
            // already stored, or the other sender claimed it moments ago and is still sending
            if ((await env.PHOTOS.head(`${PREFIX}/photos/${other}`)) || Date.now() - seen.uploaded.getTime() < 120000)
              return json({ file: other, dup: true });
            file = other; // the earlier sender never finished: take over its name
          }
        }
      }
      await env.PHOTOS.put(`${PREFIX}/photos/${file}`, request.body, {
        httpMetadata: { contentType: type },
        customMetadata: hash ? { hash } : {},
      });
      listChanged();
      return json({ file });
    }

    // admin: save the small preview of one photo, with the photo's size
    if (method === "POST" && path.startsWith("/api/thumbs/")) {
      if (!(await canWrite(request, env))) return json({ error: "Admin only" }, 403);
      const file = path.slice(12);
      const size = Number(request.headers.get("content-length") || 0);
      const w = Number(request.headers.get("x-w")), h = Number(request.headers.get("x-h"));
      const dimOk = (n) => Number.isInteger(n) && n > 0 && n < 30000;
      if (!FILE_RE.test(file) || request.headers.get("content-type") !== "image/jpeg" || !size || size > MAX_THUMB || !dimOk(w) || !dimOk(h))
        return json({ error: "Bad preview" }, 400);
      if (!(await env.PHOTOS.head(`${PREFIX}/photos/${file}`))) return json({ error: "No such photo" }, 404);
      await env.PHOTOS.put(`${PREFIX}/thumbs/${file}`, request.body, {
        httpMetadata: { contentType: "image/jpeg" },
        customMetadata: { w: String(w), h: String(h) },
      });
      listChanged();
      return json({ ok: true });
    }

    // admin: save the faces found in one photo
    if (method === "POST" && path.startsWith("/api/faces/")) {
      if (!(await canWrite(request, env))) return json({ error: "Admin only" }, 403);
      const file = path.slice(11);
      const b = await request.json().catch(() => ({}));
      if (!FILE_RE.test(file) || !Array.isArray(b.faces) || b.faces.length > 60 || !b.faces.every(faceOk))
        return json({ error: "Bad faces" }, 400);
      if (!(await env.PHOTOS.head(`${PREFIX}/photos/${file}`))) return json({ error: "No such photo" }, 404);
      const ok = await updateIndex(env, (d) => {
        d[file] = b.faces;
      });
      return ok ? json({ ok: true, faces: b.faces.length }) : json({ error: "Busy, try again" }, 503);
    }

    // fog PC: status report, shown on the admin page
    if (method === "POST" && path === "/api/fog") {
      if (!(await canWrite(request, env))) return json({ error: "Admin only" }, 403);
      const b = await request.json().catch(() => ({}));
      if (!NAME_RE.test(b.name || "")) return json({ error: "Bad name" }, 400);
      const n = (v) => String(Math.max(0, Math.floor(Number(v) || 0)));
      await env.PHOTOS.put(`${PREFIX}/fog/${b.name}`, "", {
        customMetadata: { name: b.name, sent: n(b.sent), waiting: n(b.waiting), failed: n(b.failed) },
      });
      return json({ ok: true });
    }

    // admin: delete one photo
    if (method === "DELETE" && path.startsWith("/api/photos/")) {
      if (!(await isAdmin(request, env))) return json({ error: "Admin only" }, 403);
      const file = path.slice(12);
      if (!FILE_RE.test(file)) return json({ error: "Bad file" }, 400);
      const hash = (await env.PHOTOS.head(`${PREFIX}/photos/${file}`))?.customMetadata?.hash;
      const gone = [`${PREFIX}/photos/${file}`, `${PREFIX}/thumbs/${file}`];
      if (hash && HASH_RE.test(hash)) gone.push(`${PREFIX}/hashes/${hash}`);
      await env.PHOTOS.delete(gone);
      await updateIndex(env, (d) => {
        delete d[file];
      });
      listChanged();
      return json({ ok: true });
    }

    return new Response("Not found", { status: 404 });
  },
};

const html = (body) =>
  new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
  });

const STYLE = `
@font-face{font-family:Geist;src:url(${MEDIA}/assets/font/geist.woff2) format("woff2");font-weight:100 900;font-display:swap}
:root{--p:#611684;--o:#fc5300;--ink:#180c25}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font:16px Geist,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#fff;color:#111}
button{font:inherit}
.top{position:sticky;top:0;z-index:3;display:flex;gap:10px;align-items:center;flex-wrap:wrap;
  background:rgba(255,255,255,.92);-webkit-backdrop-filter:blur(10px);backdrop-filter:blur(10px);border-bottom:1px solid #eee;
  padding:8px max(14px,env(safe-area-inset-right)) 8px max(14px,env(safe-area-inset-left))}
.logo{display:flex;align-items:center;gap:8px;text-decoration:none;min-width:0}
.logo img{width:38px;height:38px;border-radius:10px;display:block;flex:none}
.logo b{font-weight:900;font-size:20px;letter-spacing:.06em;color:var(--p);line-height:1;display:block}
.logo i{font-style:normal;font-weight:800;font-size:12px;letter-spacing:.14em;color:var(--o);display:block;margin-top:3px}
.sp{flex:1}
.stats{color:#666;font-size:14px;white-space:nowrap}
.stats b{color:#111;font-size:17px}
.scanbtn{flex:none;width:46px;height:46px;border-radius:50%;border:0;cursor:pointer;background:var(--o);color:#fff;
  display:flex;align-items:center;justify-content:center}
.pill{display:inline-flex;align-items:center;gap:8px;border:0;border-radius:999px;padding:10px 18px;font:inherit;font-weight:700;cursor:pointer;
  background:var(--p);color:#fff;text-decoration:none;white-space:nowrap}
.pill.line{background:#fff;color:#111;border:1px solid #d4d4d4;font-weight:600}
.pill.white{background:#fff;color:var(--p)}
.pill.red{background:#dc2626}

/* hero: the brand and the one big action */
.hero{position:relative;overflow:hidden;color:#fff;text-align:center;background:var(--p);
  padding:34px 20px 38px}
.hero:before,.hero:after{content:"";position:absolute;border-radius:50%;background:var(--o);border:6px solid #fff}
.hero{--b:clamp(190px,46vw,560px)}
.hero:before{width:var(--b);height:var(--b);left:calc(var(--b)*-.6);top:calc(var(--b)*-.66)}
.hero:after{width:var(--b);height:var(--b);right:calc(var(--b)*-.6);bottom:calc(var(--b)*-.72)}
.hero>*{position:relative;z-index:1}
.hero h1{margin:0;font-weight:900;letter-spacing:.08em;font-size:clamp(34px,9vw,64px);line-height:1}
.hero h1 span{color:#ffd9c4}
.hero .tag{margin:8px 0 22px;font-weight:600;letter-spacing:.22em;text-transform:uppercase;font-size:clamp(11px,3vw,14px);opacity:.9}
.bigscan{width:104px;height:104px;border-radius:50%;border:5px solid #fff;cursor:pointer;background:var(--o);color:#fff;
  display:inline-flex;align-items:center;justify-content:center;box-shadow:0 0 0 0 rgba(255,255,255,.55);animation:pulse 2s infinite}
.bigscan:active{transform:scale(.96)}
@keyframes pulse{70%{box-shadow:0 0 0 18px rgba(255,255,255,0)}100%{box-shadow:0 0 0 0 rgba(255,255,255,0)}}
.hero .cta{margin:14px 0 0;font-size:15px;opacity:.95;line-height:1.5}
.hero .cta b{font-size:19px;display:block}

/* result banner after a face scan */
.mine{display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap;color:#fff;background:var(--p);
  padding:16px max(16px,env(safe-area-inset-right)) 16px max(16px,env(safe-area-inset-left))}
.mine b{font-size:19px;display:block}
.mine span{font-size:14px;opacity:.9}
.adminbar{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:10px max(14px,env(safe-area-inset-right)) 2px max(14px,env(safe-area-inset-left))}

.grid{column-width:236px;column-gap:14px;padding:14px max(14px,env(safe-area-inset-right)) 48px max(14px,env(safe-area-inset-left))}
.cell{position:relative;break-inside:avoid;margin:0 0 14px;border-radius:16px;overflow:hidden;cursor:zoom-in;min-height:90px;
  background:linear-gradient(100deg,#eee 30%,#f7f7f7 50%,#eee 70%);background-size:300% 100%;animation:shim 1.4s linear infinite}
.cell.ok{animation:none;background:#eee;min-height:0}
@keyframes shim{from{background-position:100% 0}to{background-position:0 0}}
.cell img{width:100%;height:100%;display:block;object-fit:cover;opacity:0;transition:opacity .35s,transform .3s}
.cell.ok img{opacity:1}
@media(hover:hover){.cell:hover img{transform:scale(1.03)}}
.cell.new{animation:pop .45s ease-out}
@keyframes pop{from{opacity:0;transform:translateY(10px) scale(.97)}}
.cell .dl{position:absolute;right:8px;bottom:8px;width:38px;height:38px;border-radius:50%;border:0;cursor:pointer;background:#fff;color:#111;
  display:flex;align-items:center;justify-content:center;box-shadow:0 1px 5px rgba(0,0,0,.35)}
.cell .del{position:absolute;top:8px;right:8px;padding:6px 12px;font-size:14px}
.empty{padding:56px 24px;text-align:center;color:#777;line-height:1.5}
@media(max-width:560px){
  .grid{column-count:2;column-width:auto;column-gap:8px;padding:8px max(8px,env(safe-area-inset-right)) 40px max(8px,env(safe-area-inset-left))}
  .cell{margin-bottom:8px;border-radius:12px}
  .logo b{font-size:18px}.logo i{font-size:11px}.logo img{width:34px;height:34px}
  .scanbtn{width:42px;height:42px}
  .hero{padding:26px 16px 30px}
  .bigscan{width:96px;height:96px}
}
@media(max-width:340px){.logo i{display:none}}

/* face scan screen */
.modal{position:fixed;inset:0;z-index:6;background:rgba(24,12,37,.96);display:flex;flex-direction:column;gap:16px;align-items:center;justify-content:center;
  padding:max(16px,env(safe-area-inset-top)) 16px max(16px,env(safe-area-inset-bottom))}
.x{position:absolute;top:max(12px,env(safe-area-inset-top));right:14px;width:44px;height:44px;border-radius:50%;border:0;background:rgba(255,255,255,.16);color:#fff;font-size:26px;line-height:1;cursor:pointer;z-index:2}
.ringwrap{position:relative;width:min(76vw,48vh,350px);aspect-ratio:1;cursor:pointer}
.ring{position:absolute;inset:12px;border-radius:50%;overflow:hidden;background:#000}
.ring video{width:100%;height:100%;object-fit:cover;display:block;transform:scaleX(-1)}
.prog{position:absolute;inset:0;width:100%;height:100%;transform:rotate(-90deg)}
.prog circle{fill:none;stroke-width:3.2}
.prog .track{stroke:rgba(255,255,255,.18)}
.prog .bar{stroke:var(--o);stroke-linecap:round;transition:stroke-dasharray .25s}
.prog.spin{animation:spin 1.1s linear infinite}
.prog.done .bar{stroke:#22c55e}
@keyframes spin{from{transform:rotate(-90deg)}to{transform:rotate(270deg)}}
#fmsg{color:#fff;font-size:20px;font-weight:700;text-align:center;min-height:1.3em;max-width:330px;margin:0}
#fsub{color:#cbbfd6;font-size:14px;text-align:center;min-height:1.3em;max-width:330px;margin:-8px 0 0}

/* photo viewer */
.lb{position:fixed;inset:0;z-index:6;background:#0b0610;display:flex;align-items:center;justify-content:center;touch-action:pan-y}
.lb img{max-width:100%;max-height:100%;object-fit:contain;display:block;
  padding:max(8px,env(safe-area-inset-top)) 0 calc(74px + env(safe-area-inset-bottom))}
.lb .nav{position:absolute;top:50%;transform:translateY(-50%);width:46px;height:46px;border-radius:50%;border:0;background:rgba(255,255,255,.16);color:#fff;font-size:28px;line-height:1;cursor:pointer}
.lb .prev{left:10px}.lb .next{right:10px}
@media(hover:none){.lb .nav{display:none}}
.lbbar{position:absolute;left:0;right:0;bottom:0;display:flex;gap:14px;align-items:center;justify-content:center;color:#ddd;font-size:14px;
  padding:12px 16px calc(14px + env(safe-area-inset-bottom))}

.center{min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;gap:14px;align-items:center;justify-content:center;padding:20px;text-align:center}
input[type=text],input[type=password]{padding:12px 16px;border-radius:999px;border:1px solid #ccc;background:#fff;color:#111;font:inherit;width:min(260px,80vw)}
#msg,#lmsg{color:#b45309;font-size:14px;min-height:1em}

/* opening. Wide screens: title on the left, the animation on the right. Upright phones: animation fills the screen. */
#opening{position:fixed;inset:0;z-index:10;background:var(--ink);pointer-events:none;overflow:hidden;
  display:flex;align-items:center;justify-content:center;gap:7vw}
#opening video{height:100%;width:auto;max-width:46vw;display:block;object-fit:contain}
.optext{color:#fff;text-align:left;animation:rise .9s .15s both}
.optext b{display:block;font-weight:900;letter-spacing:.08em;line-height:1;font-size:clamp(44px,8vw,130px)}
.optext i{display:block;font-style:normal;font-weight:900;letter-spacing:.16em;color:var(--o);font-size:clamp(26px,4.4vw,72px);margin-top:.15em}
.optext span{display:block;margin-top:1.1em;font-weight:600;letter-spacing:.3em;text-transform:uppercase;font-size:clamp(12px,1.5vw,22px);opacity:.85}
@keyframes rise{from{opacity:0;transform:translateY(30px)}}
@media(max-aspect-ratio:3/4){
  #opening video{width:100%;height:100%;max-width:none;object-fit:cover}
  .optext{display:none}
}
[hidden]{display:none!important}
`;

const HEAD = `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#611684">
<link rel="preload" href="${MEDIA}/assets/font/geist.woff2" as="font" type="font/woff2" crossorigin>
<link rel="icon" href="${MEDIA}/assets/img/logo.png">
<title>Srishti 2027</title><style>${STYLE}</style>`;

const LOGO = `<a class="logo" href="${MEDIA}"><img src="${MEDIA}/assets/img/logo.png" alt=""><span><b>SRISHTI</b><i>2027</i></span></a>`;

const FACE_SVG = (s) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M3 8V5a2 2 0 0 1 2-2h3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M8 21H5a2 2 0 0 1-2-2v-3"/><circle cx="9" cy="10" r=".7" fill="currentColor"/><circle cx="15" cy="10" r=".7" fill="currentColor"/><path d="M9 15c1.800 1.400 4.200 1.400 6 0"/></svg>`;

// small round face-scan button for the top row
const SCANBTN = `<button class="scanbtn scango" title="Find my photos" aria-label="Find my photos with a face scan">${FACE_SVG(24)}</button>`;

// everything below the top row, shared by both pages
const BODY = `
<section class="mine" id="fres" hidden>
  <div><b id="fcount"></b><span>New photos of you appear here by themselves</span></div>
  <button class="pill white" id="fall">All photos</button>
</section>
<div class="grid" id="grid"></div>
<div class="empty" id="empty" hidden></div>
<div class="modal" id="find" hidden>
  <button class="x" id="fclose" aria-label="Close">&times;</button>
  <div class="ringwrap" id="ring">
    <div class="ring"><video id="cam" autoplay playsinline muted></video></div>
    <svg class="prog" id="fprog" viewBox="0 0 100 100"><circle class="track" cx="50" cy="50" r="48"/><circle class="bar" id="fbar" cx="50" cy="50" r="48" pathLength="100" stroke-dasharray="0 100"/></svg>
  </div>
  <p id="fmsg"></p>
  <p id="fsub"></p>
</div>
<div class="lb" id="view" hidden>
  <img id="vimg" alt="">
  <button class="x" id="vclose" aria-label="Close">&times;</button>
  <button class="nav prev" id="vprev" aria-label="Previous photo">&#8249;</button>
  <button class="nav next" id="vnext" aria-label="Next photo">&#8250;</button>
  <div class="lbbar"><span id="vcount"></span><button class="pill" id="vdl">Save photo</button></div>
</div>`;

// shared script: gallery grid, photo viewer, face scan
const COMMON_JS = `
const B = '${MEDIA}';
const $ = (x) => document.getElementById(x);
const DL = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7 11l5 5 5-5M5 20h14"/></svg>';
let shown = null, unindexed = [], nothumb = [], cur = [], wasAdmin = null;
const cells = new Map();
// the last scanned face code is kept on this device, so new photos of the person keep appearing live
let myFace = localStorage.getItem('ps_face');
if (!myFace || !myFace.split('.').every((c) => c.length === 172)) myFace = null;
let filter = myFace ? new Set() : null;

// save a photo with a real image name so the phone gallery picks it up;
// on iPhone/iPad open the share sheet, where "Save Image" puts it in Photos
const EXT = {'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif','image/heic':'heic','image/heif':'heif','image/avif':'avif'};
const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
async function save(f) {
  const url = B + '/img/' + f;
  try {
    const blob = await (await fetch(url)).blob();
    const name = 'srishti-' + f.slice(0, 13) + '.' + (EXT[blob.type] || 'jpg');
    const file = new File([blob], name, {type: blob.type});
    if (IOS && navigator.canShare && navigator.canShare({files: [file]})) { await navigator.share({files: [file]}); return; }
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  } catch (e) { if (e && e.name === 'AbortError') return; location.href = url; }
}

function makeCell(p, admin) {
  const f = p[0];
  const c = document.createElement('div'); c.className = 'cell new';
  if (p[1] && p[2]) c.style.aspectRatio = p[1] + ' / ' + p[2];
  const i = document.createElement('img'); i.loading = 'lazy'; i.decoding = 'async'; i.alt = '';
  i.onload = () => c.classList.add('ok'); i.src = B + '/thumb/' + f;
  c.onclick = () => openView(f);
  const d = document.createElement('button'); d.className = 'dl'; d.setAttribute('aria-label', 'Save photo'); d.innerHTML = DL;
  d.onclick = (e) => { e.stopPropagation(); save(f); };
  c.append(i, d);
  if (window.EDIT && admin) {
    const x = document.createElement('button'); x.className = 'pill red del'; x.textContent = 'Delete';
    x.onclick = async (e) => {
      e.stopPropagation();
      if (x.textContent !== 'Sure?') { x.textContent = 'Sure?'; return; }
      await fetch(B + '/api/photos/' + f, {method:'DELETE'}); load();
    };
    c.append(x);
  }
  return c;
}

async function load() {
  const d = await (await fetch(B + '/api/photos')).json();
  $('np').textContent = d.photos.length;
  $('nl').textContent = d.photos.length === 1 ? ' photo' : ' photos';
  unindexed = d.unindexed || []; nothumb = d.nothumb || [];
  if ($('fog')) {
    // fog PCs report every half minute; silent for 2 minutes = shown as offline
    $('fog').hidden = !(d.fog && d.fog.length);
    $('fog').textContent = (d.fog || []).map((f) => 'Fog PC "' + f.name + '": ' + (Date.now() - f.at < 120000 ? 'online' : 'OFFLINE') +
      ', ' + f.sent + ' sent' + (+f.waiting ? ', ' + f.waiting + ' waiting' : '') + (+f.failed ? ', ' + f.failed + ' failed' : '')).join('   |   ');
  }
  if (window.onRole) onRole(d.admin);
  if (myFace) {
    try {
      const m = await (await fetch(B + '/api/match', {method:'POST', body: JSON.stringify({face: myFace})})).json();
      if (myFace && m.files) filter = new Set(m.files);
    } catch (e) {}
  }
  const list = filter ? d.photos.filter((p) => filter.has(p[0])) : d.photos;
  $('fres').hidden = !filter;
  if ($('hero')) $('hero').hidden = !!filter;
  if (filter) $('fcount').textContent = list.length + (list.length === 1 ? ' photo' : ' photos') + ' of you';
  $('empty').textContent = filter ? 'No photos of you yet. They will appear here as soon as they are taken.' : 'No photos yet';
  $('empty').hidden = list.length > 0;
  const sig = d.admin + '|' + list.map((p) => p[0]).join();
  if (shown === sig) return;
  const first = shown === null;
  shown = sig;
  if (wasAdmin !== d.admin) { cells.clear(); wasAdmin = d.admin; }
  cur = list.map((p) => p[0]);
  const keep = new Set(cur), nodes = [];
  for (const p of list) {
    let c = cells.get(p[0]);
    if (!c) { c = makeCell(p, d.admin); if (first) c.classList.remove('new'); cells.set(p[0], c); }
    else c.classList.remove('new');
    nodes.push(c);
  }
  for (const k of [...cells.keys()]) if (!keep.has(k)) cells.delete(k);
  $('grid').replaceChildren(...nodes);
  if (openFile) { if (keep.has(openFile)) $('vcount').textContent = (cur.indexOf(openFile) + 1) + ' / ' + cur.length; else closeView(); }
}

// ---- photo viewer: swipe or arrows to move, save button ----
let openFile = null;
function openView(f) {
  openFile = f;
  const im = $('vimg'); im.src = B + '/thumb/' + f;
  const full = new Image(); full.onload = () => { if (openFile === f) im.src = full.src; }; full.src = B + '/img/' + f;
  $('vcount').textContent = (cur.indexOf(f) + 1) + ' / ' + cur.length;
  $('view').hidden = false; document.body.style.overflow = 'hidden';
}
function closeView() { openFile = null; $('view').hidden = true; document.body.style.overflow = ''; }
function step(n) { if (!openFile || !cur.length) return; openView(cur[(cur.indexOf(openFile) + n + cur.length) % cur.length]); }
$('vclose').onclick = closeView;
$('vprev').onclick = () => step(-1);
$('vnext').onclick = () => step(1);
$('vdl').onclick = () => { if (openFile) save(openFile); };
$('view').onclick = (e) => { if (e.target.id === 'view') closeView(); };
let tx = null;
$('view').addEventListener('touchstart', (e) => { tx = e.touches.length === 1 ? e.touches[0].clientX : null; }, {passive: true});
$('view').addEventListener('touchend', (e) => {
  if (tx === null) return;
  const dx = e.changedTouches[0].clientX - tx; tx = null;
  if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1);
}, {passive: true});
addEventListener('keydown', (e) => {
  if (!$('find').hidden && e.key === 'Escape') closeScan();
  if (!openFile) return;
  if (e.key === 'Escape') closeView(); else if (e.key === 'ArrowLeft') step(-1); else if (e.key === 'ArrowRight') step(1);
});

// ---- faces ----
let faceReady = null;
function loadFace() {
  return faceReady || (faceReady = (async () => {
    await new Promise((ok, no) => {
      const s = document.createElement('script'); s.src = B + '/assets/face/face-api.js';
      s.onload = ok; s.onerror = () => no(new Error('face library did not load')); document.head.append(s);
    });
    const m = B + '/assets/face/model';
    // graphics-card backend is many times faster than plain CPU
    try { if (faceapi.tf.getBackend() !== 'webgl') { await faceapi.tf.setBackend('webgl'); } await faceapi.tf.ready(); } catch (e) { console.warn(e); }
    await Promise.all([
      faceapi.nets.ssdMobilenetv1.loadFromUri(m),
      faceapi.nets.faceLandmark68Net.loadFromUri(m),
      faceapi.nets.faceRecognitionNet.loadFromUri(m),
    ]);
  })().catch((e) => { faceReady = null; throw e; }));
}
// 128 numbers -> 128 bytes -> base64
const code = (d) => btoa(String.fromCharCode.apply(null, Array.from(d, (v) => Math.max(0, Math.min(255, Math.round((v + 0.64) * ${Q}))))));
function canvasOf(src, sx, sy, sw, sh, max) {
  const k = Math.min(1, max / Math.max(sw, sh));
  const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(sw * k)); c.height = Math.max(1, Math.round(sh * k));
  c.getContext('2d').drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c;
}
const findFaces = (c, conf) => faceapi.detectAllFaces(c, new faceapi.SsdMobilenetv1Options({minConfidence: conf || 0.5}));
// one located face -> landmarks -> straightened cut-out -> 128-number code.
// (dlib-style alignment is what the recognition model was trained with; the library uses the same.)
// The camera scan and the photo reading both use this, so their codes are made the same way.
async function faceCode(cv, b) {
  const fx = Math.max(0, Math.floor(b.x)), fy = Math.max(0, Math.floor(b.y));
  const fw = Math.max(8, Math.min(cv.width - fx, Math.round(b.width))), fh = Math.max(8, Math.min(cv.height - fy, Math.round(b.height)));
  const lm = await faceapi.detectFaceLandmarks(canvasOf(cv, fx, fy, fw, fh, 1e9));
  const cut = await faceapi.extractFaces(cv, [lm.align({x: fx, y: fy, width: fw, height: fh}, {useDlibAlignment: true})]);
  return {d: await faceapi.computeFaceDescriptor(cut[0]), lm};
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const mid = (pts) => pts.reduce((s, p) => s + p.x, 0) / pts.length;
function meanOf(a) { const m = new Float32Array(128); for (const d of a) for (let i = 0; i < 128; i++) m[i] += d[i] / a.length; return m; }
function tooDark(c) {
  const t = canvasOf(c, 0, 0, c.width, c.height, 16), px = t.getContext('2d').getImageData(0, 0, t.width, t.height).data;
  let s = 0; for (let i = 0; i < px.length; i += 4) s += px[i] * 0.3 + px[i + 1] * 0.59 + px[i + 2] * 0.11;
  return s / (px.length / 4) < 45;
}

// ---- face scan: camera opens in a circle, the face is found and searched by itself ----
const fmsg = (t, s) => { $('fmsg').textContent = t; $('fsub').textContent = s || ''; };
function prog(pct, state) { $('fbar').setAttribute('stroke-dasharray', pct + ' 100'); $('fprog').setAttribute('class', 'prog' + (state ? ' ' + state : '')); }
let stream = null, scanId = 0;
function closeScan() {
  scanId++;
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  $('cam').srcObject = null; $('find').hidden = true;
}
async function scan() {
  const id = ++scanId, v = $('cam');
  const live = () => id === scanId;
  prog(25, 'spin'); fmsg('Starting camera...');
  const models = loadFace(); models.catch(() => {}); // loads while the camera permission is being answered
  try {
    if (!stream) {
      if (!navigator.mediaDevices) throw new Error('no camera');
      const s = await navigator.mediaDevices.getUserMedia({video: {facingMode: 'user', width: {ideal: 640}, height: {ideal: 480}}, audio: false});
      if (!live()) { s.getTracks().forEach((t) => t.stop()); return; }
      stream = s; v.srcObject = s; v.play().catch(() => {});
    }
  } catch (e) { if (live()) { prog(0); fmsg('Camera is blocked', 'Allow the camera for this site, then tap the circle'); } return; }
  try {
    fmsg('Getting ready...', 'The first time takes a few seconds');
    await models;
  } catch (e) { if (live()) { prog(0); fmsg('Could not load face search', 'Check the connection, then tap the circle'); } return; }
  try {
    // Three short steps: straight, then turned to one side, then the other. Photos often catch people
    // side-on, and a side-on face only matches well against a side-on scan.
    // A side step that cannot be done in 7 s is skipped, so the scan never gets stuck.
    const got = {front: [], s1: [], s2: []}, NEED = {front: 3, s1: 2, s2: 2}, TOTAL = 7;
    let step = 'front', firstSide = 0, t0 = Date.now();
    const count = () => got.front.length + got.s1.length + got.s2.length;
    const next = () => { step = step === 'front' ? 's1' : step === 's1' ? 's2' : 'end'; t0 = Date.now(); };
    prog(0); fmsg('Look at the camera');
    while (live() && step !== 'end') {
      if (step !== 'front' && Date.now() - t0 > 7000) { next(); continue; }
      if (!v.videoWidth) { await wait(100); continue; }
      const c = canvasOf(v, 0, 0, v.videoWidth, v.videoHeight, 480);
      const dets = await findFaces(c, step === 'front' ? 0.5 : 0.3);
      if (!live()) return;
      const ask = step === 'front' ? 'Look at the camera' : step === 's1' ? 'Now slowly turn your head to one side' : 'Now turn to the other side';
      if (!dets.length) { fmsg(tooDark(c) ? 'Too dark' : ask, tooDark(c) ? 'Turn towards a light' : step === 'front' ? 'Keep your face inside the circle' : 'Not so far - keep both eyes visible'); await wait(120); continue; }
      // several people may be in view: take the face nearest the middle of the circle
      const off = (o) => Math.hypot((o.box.x + o.box.width / 2) / c.width - 0.5, (o.box.y + o.box.height / 2) / c.height - 0.5);
      dets.sort((a, b) => off(a) - off(b));
      const b = dets[0].box, m = Math.min(c.width, c.height);
      const cx = (b.x + b.width / 2) / c.width, cy = (b.y + b.height / 2) / c.height;
      if (b.width < 0.2 * m) { fmsg('Come closer'); await wait(120); continue; }
      if (b.width > 0.8 * m) { fmsg('Move back a little'); await wait(120); continue; }
      if (cx < 0.2 || cx > 0.8 || cy < 0.2 || cy > 0.8) { fmsg('Centre your face in the circle'); await wait(120); continue; }
      const r = await faceCode(c, b);
      if (!live()) return;
      // where the nose sits between the eyes: 0.5 = straight, towards 0 or 1 = turned
      const le = mid(r.lm.getLeftEye()), re = mid(r.lm.getRightEye()), turn = (r.lm.getNose()[3].x - le) / (re - le || 1) - 0.5;
      if (step === 'front') {
        if (Math.abs(turn) > 0.18) { fmsg('Look straight at the camera'); await wait(120); continue; }
      } else {
        const side = Math.sign(turn);
        if (Math.abs(turn) < 0.2 || (step === 's2' && side === firstSide)) { fmsg(ask, 'A little more'); await wait(120); continue; }
        if (step === 's1') firstSide = side;
      }
      got[step].push(r.d); prog(count() / TOTAL * 100); fmsg(step === 'front' ? 'Hold still...' : 'Good, hold it...');
      if (got[step].length >= NEED[step]) next();
      await wait(60);
    }
    if (!live()) return;
    // straight frames: drop the one that disagrees most with the others, then average
    let mean = meanOf(got.front);
    const far = got.front.map((d) => faceapi.euclideanDistance(d, mean)), w = far.indexOf(Math.max(...far));
    if (far[w] > 0.3 && got.front.length > 2) { got.front.splice(w, 1); mean = meanOf(got.front); }
    const mine = [mean].concat([got.s1, got.s2].filter((g) => g.length).map(meanOf)).map(code).join('.');
    prog(100, 'done'); fmsg('Finding your photos...');
    const res = await (await fetch(B + '/api/match', {method:'POST', body: JSON.stringify({face: mine})})).json();
    if (!live()) return;
    myFace = mine; localStorage.setItem('ps_face', mine);
    filter = new Set(res.files || []);
    fmsg(filter.size ? 'Found you!' : 'No photos of you yet', filter.size ? '' : 'They will appear here as they are taken');
    await wait(500);
    if (!live()) return;
    closeScan(); await load(); scrollTo(0, 0);
  } catch (e) { console.error(e); if (live()) { prog(0); fmsg('That did not work', 'Tap the circle to try again'); } }
}
document.querySelectorAll('.scango').forEach((b) => { b.onclick = () => { $('find').hidden = false; scan(); }; });
$('ring').onclick = scan;
$('fclose').onclick = closeScan;
$('fall').onclick = () => { filter = null; myFace = null; localStorage.removeItem('ps_face'); load(); };
`;

const PUBLIC = `${HEAD}
<header class="top">
  ${LOGO}
  <span class="sp"></span>
  <span class="stats"><b id="np">0</b><span id="nl"> photos</span></span>
  ${SCANBTN}
</header>
<section class="hero" id="hero">
  <h1>SRISHTI <span>2027</span></h1>
  <p class="tag">Cultural Crescendo</p>
  <button class="bigscan scango" aria-label="Find my photos with a face scan">${FACE_SVG(50)}</button>
  <p class="cta"><b>Find my photos</b>Tap and look at the camera</p>
</section>
${BODY}
<div hidden id="opening" aria-hidden="true">
  <div class="optext"><b>SRISHTI</b><i>2027</i><span>Cultural Crescendo</span></div>
  <video id="intro" muted playsinline preload="auto" src="${MEDIA}/intro.mp4?v=1"></video>
</div>
<script>
// opening animation: plays once on load, fades out at the end, never blocks the page
(()=>{const el=document.getElementById('opening'),v=document.getElementById('intro');
if(matchMedia('(prefers-reduced-motion: reduce)').matches){el.remove();return}
el.hidden=false;
function done(){el.remove()}
function update(){let u=Math.min(1,Math.max(0,(v.currentTime-1.85)/.53));el.style.opacity=1-u*u*(3-2*u);if(el.isConnected)requestAnimationFrame(update)}
v.onended=done;v.onerror=done;v.play().catch(done);
update();setTimeout(done,5000)})();
</script>
<script>${COMMON_JS}
load();
setInterval(load, 8000);
</script>`;

const ADMIN = `${HEAD}
<form id="login" class="center" hidden>
  ${LOGO}
  <h2 style="margin:0">Admin login</h2>
  <input type="text" id="user" placeholder="User name" autocomplete="username">
  <input type="password" id="pass" placeholder="Password" autocomplete="current-password">
  <button class="pill">Log in</button>
  <span id="lmsg"></span>
</form>
<div id="app" hidden>
<header class="top">
  ${LOGO}
  <span class="sp"></span>
  <span class="stats"><b id="np">0</b><span id="nl"> photos</span></span>
  <label class="pill">Add photos<input id="file" type="file" accept="image/*" multiple hidden></label>
  ${SCANBTN}
  <button id="out" class="pill line">Log out</button>
</header>
<div class="adminbar">
  <button class="pill line" id="live">Live from camera folder</button>
  <button class="pill line" id="oldbtn" hidden></button>
  <span id="msg"></span>
</div>
<div class="adminbar" id="fog" hidden></div>
${BODY}
</div>
<script>window.EDIT = true;${COMMON_JS}
let busy = false;
function onRole(admin) {
  $('login').hidden = admin; $('app').hidden = !admin;
  if (admin) backfill();
}
const iou = (a, b) => {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  return w * h / (a.w * a.h + b.w * b.h - w * h);
};
// read every face in a photo:
// 1) find faces on the whole photo, and on 4 overlapping parts of big photos so small faces are found
// 2) cut each face out of the full-size photo and read its code from that sharp cut-out
async function facesOf(bmp) {
  await loadFace();
  const W = bmp.width, H = bmp.height;
  const parts = [[0, 0, W, H, 1600]];
  if (Math.max(W, H) > 1600) {
    const w = Math.round(W * 0.6), h = Math.round(H * 0.6);
    parts.push([0, 0, w, h, 1280], [W - w, 0, w, h, 1280], [0, H - h, w, h, 1280], [W - w, H - h, w, h, 1280]);
  }
  const boxes = [];
  for (const p of parts) {
    const c = canvasOf(bmp, p[0], p[1], p[2], p[3], p[4]), k = p[2] / c.width;
    for (const d of await findFaces(c, 0.3)) {
      const b = {x: p[0] + d.box.x * k, y: p[1] + d.box.y * k, w: d.box.width * k, h: d.box.height * k};
      if (!boxes.some((o) => iou(o, b) > 0.35)) boxes.push(b);
    }
  }
  const out = [];
  for (const b of boxes.slice(0, 60)) {
    try {
      const x = Math.max(0, b.x - b.w * 0.5), y = Math.max(0, b.y - b.h * 0.5);
      const x2 = Math.min(W, b.x + b.w * 1.5), y2 = Math.min(H, b.y + b.h * 1.5);
      const big = canvasOf(bmp, x, y, x2 - x, y2 - y, 420), k = big.width / (x2 - x);
      out.push(code((await faceCode(big, {x: (b.x - x) * k, y: (b.y - y) * k, width: b.w * k, height: b.h * k})).d));
    } catch (e) { console.error(e); }
  }
  return out;
}
// small preview for the grid + the photo's size, so the page loads fast and does not jump
async function saveThumb(file, bmp) {
  const c = canvasOf(bmp, 0, 0, bmp.width, bmp.height, 640);
  const b = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.8));
  const r = await fetch(B + '/api/thumbs/' + file, {method:'POST', headers:{'content-type':'image/jpeg', 'x-w': bmp.width, 'x-h': bmp.height}, body: b});
  if (!r.ok) throw new Error('preview not saved');
}
async function saveFaces(file, bmp) {
  let faces = [];
  try { faces = await facesOf(bmp); }
  catch (e) { if (!window.faceapi) throw e; console.error(e); } // unreadable picture: saved with no faces
  const r = await fetch(B + '/api/faces/' + file, {method:'POST', body: JSON.stringify({faces})});
  if (!r.ok) throw new Error('faces not saved');
}
// photos that still need a preview or their faces read (older uploads, or work that was interrupted)
async function backfill() {
  const need = [...new Set([...nothumb, ...unindexed])];
  if (busy || !need.length) return;
  busy = true;
  let n = 0;
  for (const f of need) {
    $('msg').textContent = 'Preparing older photos ' + (++n) + '/' + need.length;
    try {
      const bmp = await createImageBitmap(await (await fetch(B + '/img/' + f)).blob());
      if (nothumb.includes(f)) await saveThumb(f, bmp);
      if (unindexed.includes(f)) await saveFaces(f, bmp);
      bmp.close && bmp.close();
    } catch (e) { console.error(e); }
  }
  $('msg').textContent = ''; busy = false; shown = null; load();
}
$('login').onsubmit = async (e) => {
  e.preventDefault();
  const r = await fetch(B + '/api/login', {method:'POST', body: JSON.stringify({user: $('user').value, pass: $('pass').value})});
  $('lmsg').textContent = r.ok ? '' : 'Wrong user name or password';
  if (r.ok) load();
};
$('out').onclick = async () => { await fetch(B + '/api/logout', {method:'POST'}); load(); };

// big camera files are made smaller before upload (long side 3000 px): faster to send and to view
async function prep(f) {
  if (f.size < 4e6 || !/^image.(jpeg|png|webp)$/.test(f.type)) return f;
  try {
    const bmp = await createImageBitmap(f), c = canvasOf(bmp, 0, 0, bmp.width, bmp.height, 3000);
    bmp.close && bmp.close();
    const b = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.88));
    return b && b.size < f.size ? b : f;
  } catch (e) { return f; }
}
// one queue sends photos, a second one makes previews and reads faces, so that never holds up sending
let sendChain = Promise.resolve(), faceChain = Promise.resolve();
let tot = 0, up = 0, read = 0, bad = 0, nofaces = 0, liveName = '';
function show() {
  const idle = up === tot && read === tot;
  let t = idle ? '' : 'Uploaded ' + up + '/' + tot + ' | faces read ' + read + '/' + tot;
  if (idle && (bad || nofaces)) t = (bad ? bad + ' failed (images only, max 15 MB). ' : '') + (nofaces ? nofaces + ' uploaded but faces not read yet.' : '');
  if (liveName) t = 'LIVE from "' + liveName + '": ' + (up - bad) + ' sent. Keep this tab open and in front. ' + t;
  $('msg').textContent = t;
}
async function sendOne(f) {
  try {
    const body = await prep(f);
    const r = await fetch(B + '/api/photos', {method:'POST', headers:{'content-type': body.type || f.type}, body});
    up++;
    if (!r.ok) { bad++; read++; show(); return; }
    const file = (await r.json()).file;
    faceChain = faceChain.then(async () => {
      const bmp = await createImageBitmap(body);
      await saveThumb(file, bmp).catch((e) => console.error(e));
      await saveFaces(file, bmp);
      bmp.close && bmp.close();
    }).catch((err) => { console.error(err); nofaces++; }).then(() => { read++; show(); });
  } catch (e) { console.error(e); up++; bad++; read++; }
  show();
}
function addFiles(files) {
  if (!files.length) return;
  tot += files.length; busy = true; show();
  for (const f of files) sendChain = sendChain.then(() => sendOne(f));
  sendChain.then(() => faceChain).then(() => { if (up === tot && read === tot) { busy = false; load(); } });
}
$('file').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };

// ---- live: watch the folder the camera saves into, send every new photo by itself ----
const IMG = /[.](jpe?g|png|webp)$/i;
let liveDir = null, liveTimer = 0, wake = null, old = [];
const pending = new Map(), ignore = new Set();
const sent = new Set(JSON.parse(localStorage.getItem('ps_sent') || '[]'));
function remember(k) { sent.add(k); localStorage.setItem('ps_sent', JSON.stringify([...sent].slice(-5000))); }
async function walk(dir, path, out, depth) {
  for await (const [name, h] of dir.entries()) {
    if (h.kind === 'file' && IMG.test(name)) out.push([path + name, h]);
    else if (h.kind === 'directory' && depth < 3) await walk(h, path + name + '/', out, depth + 1);
  }
  return out;
}
async function poll(first) {
  const dir = liveDir;
  try {
    const ready = [];
    for (const [p, h] of await walk(dir, '', [], 0)) {
      const f = await h.getFile(), k = p + '|' + f.size + '|' + f.lastModified;
      if (!f.size || sent.has(k) || ignore.has(k)) continue;
      if (first === true) { old.push([k, f]); ignore.add(k); continue; }
      // wait until the camera has finished writing: same size on two looks in a row
      if (pending.get(p) !== k) { pending.set(p, k); continue; }
      pending.delete(p); remember(k); ready.push(f);
    }
    if (dir !== liveDir) return;
    addFiles(ready);
    if (first === true && old.length) { $('oldbtn').textContent = 'Also send the ' + old.length + ' photos already in the folder'; $('oldbtn').hidden = false; }
  } catch (e) {
    console.error(e);
    if (dir === liveDir) { stopLive(); $('msg').textContent = 'Lost access to the folder. Choose it again.'; }
    return;
  }
  show();
  liveTimer = setTimeout(poll, 3000);
}
function stopLive() {
  clearTimeout(liveTimer); liveDir = null; liveName = '';
  $('live').textContent = 'Live from camera folder'; $('oldbtn').hidden = true;
  if (wake) { wake.release().catch(() => {}); wake = null; }
  show();
}
$('live').onclick = async () => {
  if (liveDir) { stopLive(); return; }
  if (!window.showDirectoryPicker) { $('msg').textContent = 'Live folder needs Chrome or Edge on a laptop or PC.'; return; }
  let dir;
  try { dir = await showDirectoryPicker({mode: 'read'}); } catch (e) { return; }
  liveDir = dir; liveName = dir.name; $('live').textContent = 'Stop live';
  old = []; ignore.clear(); pending.clear();
  try { wake = await navigator.wakeLock.request('screen'); } catch (e) {}
  loadFace().catch(() => {});
  poll(true);
};
setInterval(() => { if (!busy && !$('app').hidden) load(); }, 10000);
$('oldbtn').onclick = () => {
  const o = old; old = []; $('oldbtn').hidden = true;
  for (const x of o) remember(x[0]);
  addFiles(o.map((x) => x[1]));
};
load();
</script>`;

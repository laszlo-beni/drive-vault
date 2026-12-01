/**
 * Drive Vault — browse shared Google Drive folders as a visual model library.
 *
 * Works with public "anyone with the link" shares using only an API key
 * (no OAuth). Crawls folder trees into SQLite, serves a gallery UI, and
 * hands the browser direct Google download URLs.
 */
const path = require("path");
const fs = require("fs");
const express = require("express");
const Database = require("better-sqlite3");
const pdfjs = require("pdfjs-dist/legacy/build/pdf.js");

/** Extract text AND clickable link annotations from a PDF buffer. */
async function extractPdfLinksAndText(buffer) {
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: true,
    isEvalSupported: false
  }).promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    out.push(tc.items.map((it) => it.str).join(" "));
    const anns = await page.getAnnotations();
    for (const a of anns) {
      if (a.url) out.push(a.url);                       // direct link annotations
      if (a.unsafeUrl) out.push(a.unsafeUrl);           // links pdf.js flags but still exposes
    }
  }
  await doc.destroy();
  return out.join("\n");
}

const PORT = parseInt(process.env.PORT || "8090", 10);
const DATA_DIR = process.env.DATA_DIR || "/data";
const API_KEY = process.env.GOOGLE_API_KEY || "";
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID || "";
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || "";
const OAUTH_REDIRECT = process.env.OAUTH_REDIRECT || `http://localhost:${PORT}/api/auth/callback`;
const { Readable } = require("stream");

fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new Database(path.join(DATA_DIR, "library.db"));
db.pragma("journal_mode = WAL");

db.exec(`
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL,
  folder_id TEXT NOT NULL UNIQUE,
  name TEXT,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | crawling | done | error
  error TEXT,
  file_count INTEGER DEFAULT 0,
  total_size INTEGER DEFAULT 0,
  crawled_at TEXT
);
CREATE TABLE IF NOT EXISTS items (
  id TEXT PRIMARY KEY,                 -- Drive file id
  source_id INTEGER NOT NULL,
  parent_id TEXT,                      -- Drive id of parent folder (NULL for source root)
  name TEXT NOT NULL,
  mime TEXT NOT NULL,
  size INTEGER DEFAULT 0,             -- own size for files, rolled-up size for folders
  file_count INTEGER DEFAULT 0,       -- rolled-up file count for folders
  is_folder INTEGER NOT NULL DEFAULT 0,
  preview_id TEXT,                     -- Drive id of representative image (folders)
  FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_items_parent ON items(parent_id);
CREATE INDEX IF NOT EXISTS idx_items_source ON items(source_id);
CREATE INDEX IF NOT EXISTS idx_items_name ON items(name);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
`);

// Migration: track which auth mode each source needs ('key' | 'oauth')
try { db.exec("ALTER TABLE sources ADD COLUMN auth TEXT DEFAULT 'key'"); } catch {}
// Migration: source type ('drive' | 'local') and on-disk path for local items
try { db.exec("ALTER TABLE sources ADD COLUMN type TEXT DEFAULT 'drive'"); } catch {}
try { db.exec("ALTER TABLE items ADD COLUMN local_path TEXT"); } catch {}

const getSetting = (k) => db.prepare("SELECT value FROM settings WHERE key=?").get(k)?.value;
const setSetting = (k, v) =>
  db.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(k, v);
const delSetting = (k) => db.prepare("DELETE FROM settings WHERE key=?").run(k);

/* ---------------------------------------------------------------- helpers */

const DRIVE = "https://www.googleapis.com/drive/v3";
const FOLDER_MIME = "application/vnd.google-apps.folder";
const SHORTCUT_MIME = "application/vnd.google-apps.shortcut";

/* ------------------------------------------------------------ local files */
const crypto = require("crypto");
// Optional resizer: if sharp is installed we make cached thumbnails,
// otherwise we serve originals. Wrapped so a missing/failed sharp never
// breaks the app (learned that lesson with native modules already).
let sharp = null;
try { sharp = require("sharp"); } catch { console.warn("sharp not available — local thumbnails will serve originals"); }

// Roots that local sources are allowed under, from LOCAL_ROOTS env
// (colon-separated). Defaults to /library. Guards against path traversal.
const LOCAL_ROOTS = (process.env.LOCAL_ROOTS || "/library")
  .split(":").map((s) => s.trim()).filter(Boolean).map((p) => path.resolve(p));

const IMAGE_EXT = new Set([".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp", ".tif", ".tiff", ".avif"]);
const MIME_BY_EXT = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
  ".tif": "image/tiff", ".tiff": "image/tiff", ".avif": "image/avif",
  ".stl": "model/stl", ".3mf": "model/3mf", ".obj": "model/obj",
  ".zip": "application/zip", ".rar": "application/vnd.rar", ".7z": "application/x-7z-compressed",
  ".pdf": "application/pdf", ".txt": "text/plain"
};
const localId = (absPath) => "loc_" + crypto.createHash("sha1").update(absPath).digest("hex").slice(0, 32);
const mimeForFile = (name) => MIME_BY_EXT[path.extname(name).toLowerCase()] || "application/octet-stream";
const isUnderLocalRoot = (p) => {
  const r = path.resolve(p);
  return LOCAL_ROOTS.some((root) => r === root || r.startsWith(root + path.sep));
};

function extractFolderId(url) {
  const patterns = [
    /\/folders\/([a-zA-Z0-9_-]{10,})/,   // .../drive/folders/<id>
    /\/file\/d\/([a-zA-Z0-9_-]{10,})/,   // .../file/d/<id>
    /[?&]id=([a-zA-Z0-9_-]{10,})/        // ...?id=<id>
  ];
  for (const p of patterns) {
    const m = url.match(p);
    if (m) return m[1];
  }
  // Bare id pasted directly
  if (/^[a-zA-Z0-9_-]{10,}$/.test(url.trim())) return url.trim();
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ oauth */

const OAUTH_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
let tokenCache = { token: null, expires: 0 };

const oauthConfigured = () => Boolean(CLIENT_ID && CLIENT_SECRET);
const oauthConnected = () => Boolean(getSetting("refresh_token"));

function consentUrl() {
  const p = new URLSearchParams({
    client_id: CLIENT_ID,
    redirect_uri: OAUTH_REDIRECT,
    response_type: "code",
    scope: OAUTH_SCOPE,
    access_type: "offline",
    prompt: "consent"
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${p}`;
}

async function exchangeCode(code) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      code: code.trim(),
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      redirect_uri: OAUTH_REDIRECT,
      grant_type: "authorization_code"
    })
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.error || "token exchange failed");
  if (!data.refresh_token) throw new Error("Google returned no refresh token — disconnect and reconnect");
  setSetting("refresh_token", data.refresh_token);
  tokenCache = { token: data.access_token, expires: Date.now() + (data.expires_in - 60) * 1000 };
  // Remember who we are, for the UI
  try {
    const about = await driveGet("/about?fields=user(emailAddress)", 0, "oauth");
    setSetting("account_email", about.user.emailAddress);
  } catch {}
}

async function getAccessToken() {
  if (tokenCache.token && Date.now() < tokenCache.expires) return tokenCache.token;
  const refresh = getSetting("refresh_token");
  if (!refresh) throw new Error("Google account not connected");
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      refresh_token: refresh,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      grant_type: "refresh_token"
    })
  });
  const data = await res.json();
  if (!res.ok) {
    if (data.error === "invalid_grant") { delSetting("refresh_token"); delSetting("account_email"); }
    throw new Error("Token refresh failed: " + (data.error_description || data.error));
  }
  tokenCache = { token: data.access_token, expires: Date.now() + (data.expires_in - 60) * 1000 };
  return tokenCache.token;
}

/* ------------------------------------------------------------ drive client */

/** mode: 'key' (public shares) or 'oauth' (shares to the connected account). */
async function driveGet(pathAndQuery, attempt = 0, mode = "key") {
  let url = `${DRIVE}${pathAndQuery}`;
  const opts = {};
  if (mode === "oauth") {
    opts.headers = { Authorization: `Bearer ${await getAccessToken()}` };
  } else {
    url += (pathAndQuery.includes("?") ? "&" : "?") + `key=${API_KEY}`;
  }
  const res = await fetch(url, opts);
  if (res.status === 429 || res.status === 403) {
    // Only retry genuine rate limits, not permission errors
    let body = null;
    try { body = await res.clone().json(); } catch {}
    const reason = body?.error?.errors?.[0]?.reason || body?.error?.status || "";
    const isRate = res.status === 429 || /rate|quota/i.test(reason + (body?.error?.message || ""));
    if (isRate && attempt < 5) {
      await sleep(1000 * Math.pow(2, attempt));
      return driveGet(pathAndQuery, attempt + 1, mode);
    }
  }
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message || ""; } catch {}
    const err = new Error(`Drive API ${res.status}: ${detail || res.statusText}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

async function listChildren(folderId, mode = "key") {
  const files = [];
  let pageToken;
  do {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed=false`);
    const fields = encodeURIComponent(
      "nextPageToken,files(id,name,mimeType,size,shortcutDetails)"
    );
    const page = await driveGet(
      `/files?q=${q}&fields=${fields}&pageSize=1000` +
      `&supportsAllDrives=true&includeItemsFromAllDrives=true` +
      (pageToken ? `&pageToken=${pageToken}` : ""),
      0, mode
    );
    files.push(...(page.files || []));
    pageToken = page.nextPageToken;
  } while (pageToken);
  return files;
}

/* ----------------------------------------------------------------- crawler */

let crawling = false;

async function crawlNext() {
  if (crawling) return;
  const src = db.prepare("SELECT * FROM sources WHERE status='pending' LIMIT 1").get();
  if (!src) return;
  crawling = true;
  db.prepare("UPDATE sources SET status='crawling', error=NULL WHERE id=?").run(src.id);

  if (src.type === "local") {
    try {
      crawlLocal(src);
    } catch (err) {
      db.prepare("UPDATE sources SET status='error', error=? WHERE id=?")
        .run(String(err.message || err), src.id);
    } finally {
      crawling = false;
      setImmediate(crawlNext);
    }
    return;
  }

  try {
    // Probe with the API key first; if the share isn't public, retry as
    // the connected Google account and remember which mode this source needs.
    let mode = "key";
    let meta;
    try {
      meta = await driveGet(
        `/files/${src.folder_id}?fields=id,name,mimeType&supportsAllDrives=true`, 0, "key"
      );
    } catch (err) {
      if ((err.status === 403 || err.status === 404) && oauthConnected()) {
        mode = "oauth";
        meta = await driveGet(
          `/files/${src.folder_id}?fields=id,name,mimeType&supportsAllDrives=true`, 0, "oauth"
        );
      } else {
        throw err;
      }
    }
    db.prepare("UPDATE sources SET auth=? WHERE id=?").run(mode, src.id);

    db.prepare("DELETE FROM items WHERE source_id=?").run(src.id);
    const insert = db.prepare(
      `INSERT OR REPLACE INTO items (id, source_id, parent_id, name, mime, size, is_folder)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run(meta.id, src.id, null, meta.name, meta.mimeType, 0, 1);

    // BFS through the tree
    const queue = [meta.id];
    const seen = new Set([meta.id]);
    while (queue.length) {
      const parent = queue.shift();
      const children = await listChildren(parent, mode);
      const tx = db.transaction((rows) => {
        for (const f of rows) {
          let { id, name, mimeType, size, shortcutDetails } = f;
          if (mimeType === SHORTCUT_MIME && shortcutDetails) {
            id = shortcutDetails.targetId;
            mimeType = shortcutDetails.targetMimeType || mimeType;
          }
          const isFolder = mimeType === FOLDER_MIME ? 1 : 0;
          insert.run(id, src.id, parent, name, mimeType, parseInt(size || "0", 10), isFolder);
          if (isFolder && !seen.has(id)) {
            seen.add(id);
            queue.push(id);
          }
        }
      });
      tx(children);
    }

    rollup(src.id);

    const root = db.prepare("SELECT * FROM items WHERE id=?").get(meta.id);
    db.prepare(
      `UPDATE sources SET status='done', name=?, file_count=?, total_size=?,
       crawled_at=datetime('now') WHERE id=?`
    ).run(meta.name, root.file_count, root.size, src.id);
  } catch (err) {
    db.prepare("UPDATE sources SET status='error', error=? WHERE id=?")
      .run(String(err.message || err), src.id);
  } finally {
    crawling = false;
    setImmediate(crawlNext); // pick up the next pending source
  }
}

/** Crawl a directory tree on disk into the items table (synchronous —
 *  local disk is fast, and it keeps the transaction simple). */
function crawlLocal(src) {
  const root = path.resolve(src.folder_id);
  if (!isUnderLocalRoot(root)) throw new Error("Path is outside the allowed local roots");
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory())
    throw new Error("Folder not found in the container: " + root + " (is it mounted?)");

  db.prepare("DELETE FROM items WHERE source_id=?").run(src.id);
  const insert = db.prepare(
    `INSERT OR REPLACE INTO items (id, source_id, parent_id, name, mime, size, is_folder, local_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );

  const rootId = localId(root);
  insert.run(rootId, src.id, null, path.basename(root) || root, FOLDER_MIME, 0, 1, root);

  const walk = db.transaction(function recurse(dir, parentId) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; } // unreadable dir — skip quietly
    for (const ent of entries) {
      if (ent.name.startsWith(".")) continue;            // skip dotfiles/junk
      const abs = path.join(dir, ent.name);
      const id = localId(abs);
      if (ent.isDirectory()) {
        insert.run(id, src.id, parentId, ent.name, FOLDER_MIME, 0, 1, abs);
        recurse(abs, id);
      } else if (ent.isFile()) {
        let size = 0;
        try { size = fs.statSync(abs).size; } catch {}
        insert.run(id, src.id, parentId, ent.name, mimeForFile(ent.name), size, 0, abs);
      }
    }
  });
  walk(root, rootId);

  rollup(src.id);
  const rootRow = db.prepare("SELECT * FROM items WHERE id=?").get(rootId);
  db.prepare(
    `UPDATE sources SET status='done', name=?, file_count=?, total_size=?,
     crawled_at=datetime('now') WHERE id=?`
  ).run(path.basename(root) || root, rootRow.file_count, rootRow.size, src.id);
}

/** Compute recursive size / file count / preview image for every folder. */
function rollup(sourceId) {
  const rows = db.prepare("SELECT * FROM items WHERE source_id=?").all(sourceId);
  const byParent = new Map();
  const byId = new Map();
  for (const r of rows) {
    byId.set(r.id, r);
    if (!byParent.has(r.parent_id)) byParent.set(r.parent_id, []);
    byParent.get(r.parent_id).push(r);
  }

  const isImage = (r) => r.mime.startsWith("image/");
  const previewScore = (name) => {
    const n = name.toLowerCase();
    if (/(preview|cover|main|render|hero)/.test(n)) return 0;
    return 1;
  };

  function visit(node) {
    if (!node.is_folder) return { size: node.size, count: 1, preview: isImage(node) ? node.id : null };
    const children = byParent.get(node.id) || [];
    let size = 0, count = 0, preview = null;

    // Prefer an image that is a direct child, best-named first
    const directImages = children.filter(isImage)
      .sort((a, b) => previewScore(a.name) - previewScore(b.name) || a.name.localeCompare(b.name));
    if (directImages.length) preview = directImages[0].id;

    for (const c of children.sort((a, b) => a.name.localeCompare(b.name))) {
      const res = visit(c);
      size += res.size;
      count += c.is_folder ? res.count : 1;
      if (!preview && res.preview) preview = res.preview; // fall back to descendants
    }
    node._roll = { size, count, preview };
    return { size, count, preview };
  }

  const roots = byParent.get(null) || [];
  for (const r of roots) visit(r);

  const upd = db.prepare("UPDATE items SET size=?, file_count=?, preview_id=? WHERE id=?");
  const tx = db.transaction(() => {
    for (const r of rows) {
      if (r.is_folder && r._roll) upd.run(r._roll.size, r._roll.count, r._roll.preview, r.id);
    }
  });
  tx();
}

/* --------------------------------------------------------------------- API */

const app = express();
app.use(express.json({ limit: "1mb" }));
app.use(express.static(path.join(__dirname, "public"), { etag: false, maxAge: 0 }));

app.get("/api/status", (_req, res) => {
  res.json({ hasApiKey: Boolean(API_KEY) });
});

app.get("/api/sources", (_req, res) => {
  res.json(db.prepare("SELECT * FROM sources ORDER BY id").all());
});

function addSourceUrls(urls) {
  const added = [], skipped = [];
  const ins = db.prepare(
    "INSERT OR IGNORE INTO sources (url, folder_id) VALUES (?, ?)"
  );
  for (const url of urls) {
    const id = extractFolderId(url);
    if (!id) { skipped.push(url); continue; }
    const info = ins.run(url, id);
    if (info.changes) added.push(id); else skipped.push(url);
  }
  crawlNext();
  return { added: added.length, skipped };
}

app.post("/api/sources", (req, res) => {
  if (!API_KEY) return res.status(400).json({ error: "GOOGLE_API_KEY is not set" });
  const urls = String(req.body.urls || "")
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  res.json(addSourceUrls(urls));
});

/** Add a folder on disk (mounted into the container) as a local source. */
app.post("/api/sources/local", (req, res) => {
  const raw = String(req.body.path || "").trim();
  if (!raw) return res.status(400).json({ error: "No path given" });
  const abs = path.resolve(raw);
  if (!isUnderLocalRoot(abs)) {
    return res.status(400).json({
      error: `Path must be inside an allowed root (${LOCAL_ROOTS.join(", ")}). ` +
             `Mount your files there and use the container path.`
    });
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
    return res.status(400).json({ error: "Folder not found in the container: " + abs });
  }
  const info = db.prepare(
    "INSERT OR IGNORE INTO sources (url, folder_id, type, name) VALUES (?, ?, 'local', ?)"
  ).run(abs, abs, path.basename(abs) || abs);
  if (!info.changes) return res.json({ added: 0, already: true });
  crawlNext();
  res.json({ added: 1 });
});

/** List immediate subdirectories of the allowed roots, to help the user pick. */
app.get("/api/sources/local/browse", (req, res) => {
  const base = req.query.path ? path.resolve(String(req.query.path)) : LOCAL_ROOTS[0];
  if (!isUnderLocalRoot(base) && !LOCAL_ROOTS.includes(base)) {
    return res.status(400).json({ error: "Outside allowed roots" });
  }
  try {
    const dirs = fs.readdirSync(base, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith("."))
      .map((e) => ({ name: e.name, path: path.join(base, e.name) }));
    res.json({ base, roots: LOCAL_ROOTS, dirs });
  } catch (err) {
    res.status(400).json({ error: err.message, roots: LOCAL_ROOTS });
  }
});

/** Upload a .txt or .pdf, harvest every Drive link inside, add as sources. */
const DRIVE_LINK_RE = /(?:https?:\/\/)?drive\.google\.com\/[^\s"'<>)\],]+/g;

app.post("/api/sources/upload",
  express.raw({ type: () => true, limit: "50mb" }),
  async (req, res) => {
    if (!API_KEY) return res.status(400).json({ error: "GOOGLE_API_KEY is not set" });
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      return res.status(400).json({ error: "Empty upload — file body did not arrive" });
    }
    try {
      const name = String(req.query.name || "file").toLowerCase();
      let text;
      if (name.endsWith(".pdf")) {
        text = await extractPdfLinksAndText(req.body);
      } else {
        text = req.body.toString("utf8");
      }
      const links = [...new Set(text.match(DRIVE_LINK_RE) || [])];
      if (!links.length) return res.json({ added: 0, skipped: [], found: 0 });
      const result = addSourceUrls(links);
      res.json({ ...result, found: links.length });
    } catch (err) {
      res.status(400).json({ error: "Could not read file: " + err.message });
    }
  });

app.post("/api/sources/:id/recrawl", (req, res) => {
  db.prepare("UPDATE sources SET status='pending' WHERE id=?").run(req.params.id);
  crawlNext();
  res.json({ ok: true });
});

app.delete("/api/sources/:id", (req, res) => {
  db.prepare("DELETE FROM items WHERE source_id=?").run(req.params.id);
  db.prepare("DELETE FROM sources WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

/** Children of a folder (or all source roots when no parent given). */
app.get("/api/browse", (req, res) => {
  const parent = req.query.parent;
  if (!parent) {
    const roots = db.prepare(
      `SELECT i.*, s.name AS source_name FROM items i
       JOIN sources s ON s.id = i.source_id
       WHERE i.parent_id IS NULL ORDER BY i.name COLLATE NOCASE`
    ).all();
    return res.json({ crumbs: [], items: roots });
  }
  const items = db.prepare(
    `SELECT * FROM items WHERE parent_id=?
     ORDER BY is_folder DESC, name COLLATE NOCASE`
  ).all(parent);

  // Breadcrumb trail
  const crumbs = [];
  let cur = db.prepare("SELECT id, name, parent_id FROM items WHERE id=?").get(parent);
  while (cur) {
    crumbs.unshift({ id: cur.id, name: cur.name });
    cur = cur.parent_id
      ? db.prepare("SELECT id, name, parent_id FROM items WHERE id=?").get(cur.parent_id)
      : null;
  }
  res.json({ crumbs, items });
});

app.get("/api/search", (req, res) => {
  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.json({ items: [] });
  const items = db.prepare(
    `SELECT i.*, s.name AS source_name FROM items i
     JOIN sources s ON s.id = i.source_id
     WHERE i.name LIKE ? ESCAPE '\\'
     ORDER BY i.is_folder DESC, i.name COLLATE NOCASE LIMIT 300`
  ).all("%" + q.replace(/[%_\\]/g, (c) => "\\" + c) + "%");
  res.json({ items });
});

/** Flat recursive file list of a folder — used by "download all". */
app.get("/api/folder/:id/files", (req, res) => {
  const files = [];
  const stack = [req.params.id];
  const kids = db.prepare("SELECT id, name, size, is_folder FROM items WHERE parent_id=?");
  while (stack.length) {
    for (const c of kids.all(stack.pop())) {
      if (c.is_folder) stack.push(c.id);
      else files.push({ id: c.id, name: c.name, size: c.size });
    }
  }
  res.json({ files });
});

/* ------------------------------------------------------------- auth routes */

app.get("/api/auth/status", (_req, res) => {
  res.json({
    configured: oauthConfigured(),
    connected: oauthConnected(),
    email: getSetting("account_email") || null,
    redirect: OAUTH_REDIRECT
  });
});

app.get("/api/auth/url", (_req, res) => {
  if (!oauthConfigured())
    return res.status(400).json({ error: "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET not set" });
  res.json({ url: consentUrl() });
});

// Landed on directly when OAUTH_REDIRECT points at this server
app.get("/api/auth/callback", async (req, res) => {
  try {
    await exchangeCode(String(req.query.code || ""));
    res.redirect("/");
  } catch (err) {
    res.status(400).send("OAuth failed: " + err.message);
  }
});

// Manual fallback: paste the ?code=... from the redirected URL into the UI
app.post("/api/auth/code", async (req, res) => {
  try {
    await exchangeCode(String(req.body.code || ""));
    res.json({ ok: true, email: getSetting("account_email") });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/auth/disconnect", (_req, res) => {
  delSetting("refresh_token");
  delSetting("account_email");
  tokenCache = { token: null, expires: 0 };
  res.json({ ok: true });
});

/** Which auth mode does this item's source use? */
function itemAuth(fileId) {
  const row = db.prepare(
    `SELECT s.auth FROM items i JOIN sources s ON s.id=i.source_id WHERE i.id=?`
  ).get(fileId);
  return row?.auth || "key";
}

/** Full item row incl. source type + on-disk path. */
function itemRow(fileId) {
  return db.prepare(
    `SELECT i.*, s.type AS source_type, s.auth AS source_auth
     FROM items i JOIN sources s ON s.id=i.source_id WHERE i.id=?`
  ).get(fileId);
}

/** Unified thumbnails: public files via Google's thumbnail CDN, private
 *  files via a short-lived signed thumbnailLink fetched with OAuth. */
const thumbLinkCache = new Map(); // fileId -> { url, expires }

app.get("/api/thumb/:id", async (req, res) => {
  const id = req.params.id;
  const w = Math.min(parseInt(req.query.w || "480", 10) || 480, 1600);

  // Local file → serve from disk (resized+cached if sharp is present)
  if (id.startsWith("loc_")) {
    const row = itemRow(id);
    if (!row || !row.local_path || !isUnderLocalRoot(row.local_path))
      return res.status(404).send("not found");
    if (!sharp) return res.sendFile(row.local_path);
    try {
      const cacheDir = path.join(DATA_DIR, "thumbs");
      fs.mkdirSync(cacheDir, { recursive: true });
      const cachePath = path.join(cacheDir, `${id}_${w}.webp`);
      if (!fs.existsSync(cachePath)) {
        await sharp(row.local_path, { failOn: "none" })
          .rotate()
          .resize({ width: w, withoutEnlargement: true })
          .webp({ quality: 80 })
          .toFile(cachePath);
      }
      res.setHeader("Cache-Control", "public, max-age=86400");
      return res.sendFile(cachePath);
    } catch {
      return res.sendFile(row.local_path); // unresizable (e.g. odd format) → original
    }
  }

  if (itemAuth(id) !== "oauth") {
    return res.redirect(`https://drive.google.com/thumbnail?id=${id}&sz=w${w}`);
  }
  try {
    const cached = thumbLinkCache.get(id);
    if (cached && Date.now() < cached.expires) return res.redirect(cached.url);
    const meta = await driveGet(
      `/files/${id}?fields=thumbnailLink&supportsAllDrives=true`, 0, "oauth"
    );
    if (!meta.thumbnailLink) return res.status(404).send("no thumbnail");
    const url = meta.thumbnailLink.replace(/=s\d+$/, `=s${w}`);
    thumbLinkCache.set(id, { url, expires: Date.now() + 30 * 60 * 1000 });
    res.redirect(url);
  } catch (err) {
    res.status(err.status || 500).send(err.message);
  }
});

/** Download: public files redirect straight to Google; private files
 *  stream through this server with the OAuth token (tokens can't go in
 *  a redirect URL the browser would expose). */
app.get("/api/download/:id", async (req, res) => {
  const id = req.params.id;

  // Local file → stream from disk
  if (id.startsWith("loc_")) {
    const row = itemRow(id);
    if (!row || !row.local_path || !isUnderLocalRoot(row.local_path))
      return res.status(404).send("not found");
    if (!fs.existsSync(row.local_path)) return res.status(404).send("file missing on disk");
    return res.download(row.local_path, row.name);
  }

  if (itemAuth(id) !== "oauth") {
    if (!API_KEY) return res.status(400).send("GOOGLE_API_KEY is not set");
    return res.redirect(
      `${DRIVE}/files/${id}?alt=media&key=${API_KEY}&supportsAllDrives=true`
    );
  }
  try {
    const token = await getAccessToken();
    const upstream = await fetch(
      `${DRIVE}/files/${id}?alt=media&supportsAllDrives=true`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!upstream.ok) return res.status(upstream.status).send(await upstream.text());
    const item = db.prepare("SELECT name FROM items WHERE id=?").get(id);
    const fname = item?.name || id;
    res.setHeader("Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(fname)}`);
    const len = upstream.headers.get("content-length");
    if (len) res.setHeader("Content-Length", len);
    res.setHeader("Content-Type",
      upstream.headers.get("content-type") || "application/octet-stream");
    Readable.fromWeb(upstream.body).pipe(res);
  } catch (err) {
    res.status(500).send(err.message);
  }
});

app.listen(PORT, () => {
  console.log(`Drive Vault listening on :${PORT}  (data dir: ${DATA_DIR})`);
  if (!API_KEY) console.warn("WARNING: GOOGLE_API_KEY is not set — set it to enable crawling/downloads.");
  crawlNext();
});

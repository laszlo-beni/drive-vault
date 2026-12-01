# Drive Vault

Browse huge shared Google Drive folders (the "anyone with the link" kind) as a visual library — preview images, folder sizes, search — and download only what you actually need. Built for 3D model collections too big to mirror locally.

No OAuth, no Google login. Public shares are readable with a plain (free) API key.

## 1. Get a Google API key (~2 minutes)

1. Go to https://console.cloud.google.com/ and create a project (any name).
2. **APIs & Services → Library** → search **Google Drive API** → **Enable**.
3. **APIs & Services → Credentials → Create credentials → API key.**
4. Recommended: click the key → **Restrict key** → under *API restrictions* select **Google Drive API** only. (The key ends up visible in download redirect URLs, so restricting it means it can't be abused for anything else. It still can't touch *your* Drive — it only reads public files.)

Free quota is generous (~12,000 requests/min); indexing even very large trees is fine.

## 2. Run it

```bash
# in this folder
echo "GOOGLE_API_KEY=AIza...your-key..." > .env
docker compose up -d --build
```

Open http://your-server:8090, hit **Sources**, paste your shared links (one per line), and let it index. Metadata only is stored — a 50 TB collection is a few MB of SQLite in `./data`.

In Portainer: deploy as a stack with the compose file, set `GOOGLE_API_KEY` as a stack environment variable.

## How it works

- **Indexing** — each share link's folder ID is extracted and the whole tree is crawled via the Drive API (`files.list`, 1000 items per request, with backoff on rate limits). Names, sizes, and mime types land in SQLite; sizes and file counts are rolled up per folder.
- **Previews** — every folder gets a representative image: the best-named image directly inside it (`preview`, `cover`, `render`… win), otherwise the first image found in its subfolders. Thumbnails are served straight from `drive.google.com/thumbnail` — nothing is stored locally.
- **Downloads** — the Download button 302-redirects your browser to `googleapis.com/.../files/<id>?alt=media`, so bytes flow directly from Google to you, never through the server. **Download all files here** fires the same thing for every file under the current folder (allow multiple downloads when the browser asks).
- **Re-index** — shares change; hit Re-index on a source any time to re-crawl it.

## Limits worth knowing

- Only works for **public** ("anyone with the link") shares. A share restricted to specific accounts returns a 404 through the API — that source will show an error status.
- `alt=media` downloads have a per-key daily bandwidth quota (undocumented, but real). Grabbing a few models a day is fine; mirroring terabytes in one go will eventually get 403s — just wait a day.
- Google-native files (Docs/Sheets) can't be downloaded via `alt=media`; irrelevant for model archives, but they'd show an error if clicked.

## Local files (download-only purchases)

Besides Drive links, you can index folders that live **on disk** — packs you've already downloaded — and browse them in the same gallery.

1. Mount your files into the container. In `docker-compose.yml`, edit the last volume:

   ```yaml
       - /srv/models:/library:ro      # left = where your files are on the Pi
   ```

   The `:ro` keeps it read-only, so the app can never change or delete your originals. To index several separate locations, mount each under `/library` (e.g. `/disk1:/library/disk1:ro`) or set `LOCAL_ROOTS=/library:/media/usb` and mount there.

2. Rebuild/restart, open **Sources** → the "Add a local folder" section lists the subfolders it found under `/library`. Click **+ add all**, or add one path at a time.

Local folders show a **LOCAL** badge. Thumbnails are generated on the Pi and cached in `/data/thumbs` (needs the `sharp` library, included; if it ever fails to install, the app falls back to serving full images as thumbnails). Downloads stream straight off disk. Everything else — search, lightbox, sort, download-all — works exactly as with Drive sources.



| Endpoint | Purpose |
|---|---|
| `POST /api/sources` | add share links `{urls: "…"}` |
| `POST /api/sources/:id/recrawl` | re-index a source |
| `DELETE /api/sources/:id` | remove a source |
| `GET /api/browse?parent=<id>` | folder contents + breadcrumbs |
| `GET /api/search?q=` | name search across everything |
| `GET /api/folder/:id/files` | recursive flat file list |
| `GET /api/download/:id` | redirect to direct Google download |

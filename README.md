# Srishti photo share

Cloudflare Worker + R2 photo gallery with face search.

- Public gallery: `/srishti/media` — one button scans your face and shows your photos.
- Admin: `/srishti/admin` — upload, delete, fog PC status.
- `src/index.js` — the whole Worker (server + pages).
- `fog/` — program for venue PCs: receives photos from the camera over FTP, reads faces, sends to the gallery. See `fog/README.txt`.

## Run / deploy
```
npm install
npx wrangler dev      # local; needs .dev.vars with ADMIN_USER, ADMIN_PASS, UPLOAD_KEY
npx wrangler deploy
```
Worker secrets (not in this repo): `ADMIN_USER`, `ADMIN_PASS`, `UPLOAD_KEY`.
Fog PCs: copy `fog/config.example.json` to `fog/config.json` and fill in the key.

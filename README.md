# Photo Book

A self-hosted photo gallery with support for 360° panoramic photos, GPS map, view counts and likes. It runs on the holtz.fr k3s cluster ([infra-26](https://github.com/jarod68/infra-26)): https://book.holtz.fr, with a QA instance at https://qa.book.holtz.fr.

---

## Introduction

Photo Book is a lightweight personal photo gallery designed to be run on a private server. Drop your photos into album folders and the app takes care of the rest: it reads EXIF metadata, generates low-resolution previews, detects 360° panoramas and displays them in an immersive viewer, and plots GPS-tagged photos on an interactive map.

Key features:

- **Album browser** — photos are organised into sub-directories; the app scans them automatically on startup
- **360° viewer** — equirectangular panoramas (detected via EXIF `ProjectionType` or a 2:1 aspect ratio) are rendered with Pannellum
- **Interactive map** — all GPS-tagged photos are plotted across albums; clicking a marker opens the photo
- **Articles** — stories written in the app, in an album beside its photos or in an album of articles only, with the album's photos (or any album's) inside; read like a travel blog (home page, the album's journal, the article page)
- **View counts & likes** — tracked per user session (anonymous UUID) and persisted in PostgreSQL
- **Reverse geocoding** — GPS coordinates are resolved to human-readable place names via Nominatim (OpenStreetMap), cached in the database
- **Preview generation** — sharp generates thumbnails and previews in the background and keeps them on disk; subsequent server restarts are near-instant
- **Internationalisation** — the interface is available in French, English and Spanish; the language is auto-detected from the browser and can be switched at any time via a dropdown in the header

Role-based access control — albums can be public or restricted to selected users. No cloud dependency, no tracking.

---

## Architecture

```
Browser
  │
  │  HTTPS (443)
  ▼
┌─────────────────────────────────────────────────┐
│  Traefik  (k3s ingress, TLS, infra-26)          │
│  • Let's Encrypt certificate                    │
│  • book.holtz.fr → photo-book:3000              │
│  • qa.book.holtz.fr → photo-book-qa:3000        │
└────────────────────┬────────────────────────────┘
                     │  HTTP (cluster network)
                     ▼
┌────────────────────────────────────────────────┐
│  photo-book  (Node.js / Express)               │
│                                                │
│  POST /api/auth/login      authenticate        │
│  POST /api/auth/logout     invalidate session  │
│  GET  /api/auth/me         current user        │
│  GET  /api/albums          album list          │
│  GET  /api/albums/:name    photos + metadata   │
│  GET  /api/map             all GPS photos      │
│  GET  /api/geocode         reverse geocoding   │
│  POST /api/view            record a view       │
│  POST /api/like            toggle a like       │
│  GET  /api/liked           liked filenames     │
│  DELETE /api/albums/:a/photos/:f  delete photo │
│  /api/admin/*              admin panel API     │
│                                                │
│  Static: public/  (HTML, CSS, JS)              │
│  Static: /photos  (original images)            │
│  Static: /previews (generated thumbnails)      │
└───────────┬──────────────────┬─────────────────┘
            │  SQL (pg)        │  filesystem
            ▼                  ▼
┌─────────────────┐   ┌──────────────────────────┐
│   PostgreSQL    │   │  Volumes                 │
│                 │   │  ./photos/               │
│  photo_views    │   │    └── Album Name/       │
│  photo_view_log │   │         └── img.jpg      │
│  photo_likes    │   │  ./public/previews/      │
│  users          │   │    └── Album Name/       │
│  user_sessions  │   │         └── img.jpg      │
│  album_settings │   └──────────────────────────┘
│  album_users    │
└─────────────────┘
```

### On the cluster

Everything runs in the `web` namespace of the k3s cluster; the manifests live in [infra-26](https://github.com/jarod68/infra-26), not in this repository.

| Deployment | Image | Role |
|---|---|---|
| `photo-book` | `jarod68/photo-book:latest` | production, 1 replica — https://book.holtz.fr |
| `photo-book-qa` | `jarod68/photo-book:qa` | QA — https://qa.book.holtz.fr (basic auth) |
| `postgres` | PostgreSQL | databases `photobook` (prod) and `photobook_qa` (QA) |

Persistent volumes: the photos (`/app/photos`, read-only for QA), and one pair of derivative volumes per instance (`/app/public/previews`, `/app/public/medium`). The pods run as uid 1000 (`runAsUser`, `fsGroup`). Keel rolls out new images (see *Release flow* below).

The database schema is managed by **versioned migrations** in `services/migrations.js`. At startup, every migration not yet recorded in `schema_migrations` runs in order, each in its own transaction, under a PostgreSQL advisory lock (two instances never migrate at once); a failing migration is rolled back and stops the startup sequence. Never edit a released migration — add a new one. Migration 1 is the schema as it stood before migrations existed (all `IF NOT EXISTS`), so existing databases record it without any change.

### Preview pipeline

For each photo, three derived JPEGs are made by sharp (EXIF orientation applied):

| Derivative | Path | Width | Used by |
|---|---|---|---|
| thumbnail | `public/previews/<album>/<file>.thumb.jpg` | 480 px | thumbnail strip, album cards, map / globe popups (lazy-loaded) |
| preview | `public/previews/<album>/<file>.jpg` | 1024 px (1536 px for 360°) | 360° viewer preview |
| medium | `public/medium/<album>/<file>.jpg` | 1280 px | shown while the full image loads |

- Named after the **full** source filename (`IMG_1.png` → `IMG_1.png.jpg`), so two photos that differ only by extension never share a derivative.
- Rebuilt whenever the source is newer than the derivative (a photo replaced under the same name). Written to a temporary file and renamed, so a reader never sees a half-written image.
- URLs carry the source's modification time (`?v=…`): derivatives are served as immutable for a year, and a replaced photo gets a new URL.
- At startup the server generates whatever is missing or stale, then removes orphans (deleted photos and albums, files from the old naming scheme).
- A slightly damaged file (truncated, odd JPEG markers) still gets derivatives from whatever decodes (sharp `failOn: 'none'`), as a browser would show it; only a file that does not decode at all is left without them (and never becomes an album cover).

Derivatives persist across restarts on their own volumes (`PREVIEWS_DIR`, `MEDIUM_DIR`; default `public/previews`, `public/medium`).

### 360° photos

A photo is shown as a 360° panorama when its XMP says so (`ProjectionType: equirectangular`, `UsePanoramaViewer`) or when it is 2:1 and at least 3000 px wide — its size read from the image header, since most JPEGs carry none in their EXIF. It opens with no jolt: the light 1536 px panorama (the preview) appears at once, already in 3D and at the photo's initial view (GPano `InitialViewHeadingDegrees` / `InitialViewPitchDegrees` / `InitialHorizontalFOVDegrees` when the camera recorded them); the sharp panorama downloads meanwhile and cross-fades in at the same view. Phones get a 4096 px panorama (`<file>.pano.jpg`, made for 360° photos only) instead of the often 8–12K original.

### Supported formats

| Kind | Extensions | How it is shown |
|---|---|---|
| Photo | jpg, jpeg, png, webp, avif | original, with the derivatives above |
| Photo (not shown natively by browsers) | heic, heif, tiff, tif | an extra display JPEG `public/medium/<album>/<file>.full.jpg` (up to 6000 px, quality 90) replaces the original in the viewer; download still returns the original |
| Video | mp4, m4v, mov, webm | played by the browser's `<video>` element (range requests supported); no server-side poster, so ffmpeg is not needed |

- HEIC/HEIF (iPhone) files are decoded with `heic-decode` (libheif compiled to WebAssembly, LGPL-3.0), because the prebuilt sharp has no HEVC decoder. At most two decodes run at once, and each file is decoded once for all its derivatives.
- Videos have no EXIF date or GPS: they appear in the album and the zip export, but not on the map.
- Original files are served with `?v=<mtime>` too, so a file replaced under the same name is reloaded.
- Uploads accept up to 200 MB per file.

### Read-only photo library

When the photo folder cannot be written to (a read-only mount), the app says so instead of failing: Admin → Albums shows a notice and disables creating, renaming and deleting albums and uploading photos; those routes answer `409 { code: "read_only" }`, and the viewer offers no delete. Titles, cover, description and album settings live in the database and stay editable. Checked at most once a minute.

### Adding photos

Photos can be added in three places, by **drag and drop** or by picking files:

- **on the home page**: drop photos on an album's card;
- **in an open album** (the viewer): drop them on the photo, or **⋯ → Add photos**;
- **in the admin**: drop them on an album's row, or its ⇪ button.

Who may: the admin, and a member authorized on a restricted album (the same right as deleting its photos) — the album API says so with `canUpload`; others see none of it. Dropped files upload at once in the upload window (progress, then a report of what was renamed, left out or refused); picked ones wait for **Upload**. The window is one component for all three (`public/components/uploader.js`); the admin and members' routes (`POST /api/admin/albums/:album/photos`, `POST /api/albums/:album/photos`) share the server side (`services/uploads.js`, `receive`). Files dropped anywhere else on those pages are ignored rather than opened by the browser.

### Admin: finding albums

Above the albums table, a toolbar **filters** (name or collection as you type, visibility, collection), **sorts** (most viewed, A–Z, most photos, most liked, most recent) and **groups** (by collection, visibility or year, under headings with a count) — all in the page, the choices remembered per browser; the count of albums shown is on the right.

### Uploads never overwrite

An uploaded file never replaces one already in the album. A name already taken — on disk, or earlier in the same batch — gets a suffix (`IMG_1.jpg` → `IMG_1 (2).jpg`); a file byte-for-byte identical to the one already there is dropped as a duplicate, so sending the same batch twice adds nothing. Files of unsupported types are refused. The upload answers `{ count, files, renamed, duplicates, skipped }` and the upload window lists anything renamed, dropped or refused. File names are read as UTF-8 (`défilé.jpg` keeps its accents).

### Titles, captions and places

A photo's title, caption and place come from its file (XMP / IPTC / EXIF; the title falls back to the file name). Admins can change them without touching the file: **Admin → Albums → photos button** lists every photo of the album with the file's values as placeholders. A saved value is stored in `photo_overrides` and shown everywhere (viewer, map popups); clearing a field reverts to the file's value. Overrides follow album renames and are deleted with their photo or album.

### 3D globe

`globe.html` (the **Globe 3D** card on the home page) shows every geotagged photo on the Earth, seen from space, then down to the street. It is free and keyless from end to end.

#### What you see and how to use it

- **The Earth from space**, as it is at this very moment: day on one side, city lights on the night side, the day/night line where the sun really is, the sun glinting on the oceans, a thin blue atmosphere, and behind it the real starry sky — the stars where they are, the Milky Way with its dust lanes, the Magellanic Clouds — turning with the hour. It turns slowly on its own and stops while you touch it (it starts again 6 s after).
- **The photos** are round thumbnails pinned to the globe. Thumbnails that would overlap on screen are grouped into one with a count; zooming in splits them.
- **Moving around**: drag to turn the globe, wheel or pinch to zoom, from about 32 000 km up down to 1 400 km, where the close-up map takes over. Country names appear in the page's language when you are close enough.
- **Going down**: zooming in below about 1 400 km — or clicking a photo or a group — flies there and cross-fades to the **close-up map**, which goes down to the street. A photo opens its card (title, album, date, place, *View in album*); a group frames its photos. **Satellite** / **Map** switch the background; zooming out — or the globe button — goes back to space at the same spot.
- **The sky of the moment** around the Earth: the **Sun**, the **Moon** with its real phase, and the seven **planets**, each in its real direction, named in the page's language (names hide when their body passes behind the Earth). Turn the globe to find them: like in the real sky, they are not always in view.
- **Travel in time**: the slider at the bottom moves the scene up to **72 hours back or ahead**, in 15-minute steps (keyboard arrows too): day and night, the Sun, the Moon (its phase) and the planets, and the time-zone colours and clocks follow; the bar shows the simulated date and time (in your own zone) and the offset, **Now** comes back. Simulated time keeps running from there; Back returns to the time you left.
- **Route** (button next to Time zones, on by default, remembered per browser): the route between the photos as on the map page, with the same rules (`public/utils/route.js`), on the close-up map — thin, and only from zoom 6 (a region) on, like on the map page: from further away it would only clutter the view.
- **Time zones** (clock button, remembered per browser): the real time zones colour the globe by their current offset from UTC; hover a zone (tap on a phone) to see its local time, the zone's reference city and its offset.
- **Back**: the ← at the top returns to the page you came from, and coming back to the globe finds the view you left (see *Back button*).

#### The two views

- **From space** — Three.js 0.168, `public/components/globe/space-view.js`. The Earth is one sphere with a custom shader: NASA *Blue Marble* (day) and *Black Marble* (night lights) blended across the terminator, which follows the sub-solar point (NOAA formulas, `subsolarPoint`, updated every minute); a sun glint limited to water by a Natural Earth ocean mask; a scattering rim and an atmosphere shell. The sky is NASA's *Deep Star Maps 2020* (1.7 billion stars of the Hipparcos-2, Tycho-2 and Gaia DR2 catalogues, with their real brightness and colour) on a sphere around the camera, drawn behind everything: a shader turns each view direction into right ascension and declination (longitude + Greenwich sidereal time, `gmst` in `globe-math.js`), so the sky turns with the time shown, the time slider included — the stars, the Sun, the Moon and the planets stay where they really are relative to each other. Photo thumbnails are sprites drawn on canvases, clustered in screen space (`clusterScreen`, 50 px); clicks are ray-cast.
- **Close up** — MapLibre GL 6 in globe projection, `public/components/globe/near-view.js`: **Satellite** is EOxCloudless 2024 (Sentinel-2, about 10 m per pixel) with borders, roads and place names from OpenFreeMap's vector tiles; **Map** is OpenFreeMap *Liberty* with names in the page's language. Photos are a clustered GeoJSON source drawn as round thumbnails (HTML markers).
- **The hand-over**: both views show the Earth at the same apparent size at the switch — the space camera's distance and MapLibre's zoom are converted into each other (`distanceToZoom` / `zoomToDistance` in `public/utils/globe-math.js`), so a 450 ms cross-fade hides it. MapLibre (1.5 MB) is downloaded in the background a few seconds after the globe appears, so the first switch is quick.

#### The sky

`public/utils/globe-math.js` computes, for the time shown: the **Moon** from the main terms of Meeus (*Astronomical Algorithms*, ch. 47) and the **planets** from JPL's approximate Keplerian elements (1800–2050, with precession to the date and a rough magnitude); a body of right ascension α and declination δ stands above the point where it is at the zenith (latitude δ, longitude α − sidereal time), since the scene turns with the Earth. Checked against astronomy-engine over 2000–2049: within 0.1° for the Moon, 0.2° for the planets (reference values in the unit tests).

- The **Moon** is a sphere with NASA's LRO colour map (SVS CGI Moon Kit, `moon-1024.webp`, 63 KB), lit by the Sun — hence its real phase —, turning the same face to the Earth, at its real distance but drawn five times its size (true to scale it would be a 10-pixel dot).
- The **Sun** is a glow, hidden by the Earth when behind it; the **planets** are points sized by their brightness and tinted by their colour (Venus brightest, Uranus and Neptune faint).

#### Time zones

The real IANA zones — from timezone-boundary-builder (OpenStreetMap data, ODbL) — tint the globe by their current UTC offset: six hues in turn so that neighbouring hours differ, half-hour zones in gold, summer time included. The hovered zone stands out; a card gives its local time, reference city (Paris for *Europe/Paris*) and offset, also over the close-up map. Borders are sharp vector lines (about 110 m precision), drawn only where the hour changes — between two land zones or two ocean zones, not along every coast's territorial waters — and redrawn when summer time moves them; the tint blends the four nearest index texels, so its edges are smooth too. The data, built by `scripts/timezone-textures.js` into `public/textures/earth/tz-*`: an equirectangular index image (each pixel: a zone number), the zone names, and the borders in a compact binary file (300 KB). Offsets and times come from `Intl`, so they stay right without new data until the zones themselves change.

#### Performance

The globe appears with 2K textures, then swaps in 8K ones on a large screen whose GPU allows it, 4K on phones and tablets (mobile Safari keeps textures in memory). The sky is 4K, then 8K on the same large screens (no mipmaps: about one texel per pixel, and no seam where right ascension wraps). The time-zone index is 4K, 2K on touch screens. Rendering stops while the close-up map is shown. Textures are WebP, served by the app with a day of cache.

#### Data and licences

| What | Source | Licence |
|---|---|---|
| Day, night, ocean mask | NASA Blue Marble NG, Black Marble 2016, Natural Earth 1:50m (`scripts/earth-textures.js`) | public domain |
| Moon | NASA SVS CGI Moon Kit (LRO LROC) | public domain |
| Stars, Milky Way | NASA SVS *Deep Star Maps 2020* (Ernie Wright; Hipparcos-2, Tycho-2, Gaia DR2), `scripts/sky-textures.js` | public domain |
| Time zones | timezone-boundary-builder 2026e | ODbL |
| Satellite close up | EOxCloudless 2024 (EOX, Copernicus Sentinel-2) | CC BY-NC-SA 4.0 — non-commercial, credited on the map |
| Map close up, names, borders | OpenFreeMap (OpenStreetMap data) | ODbL, no key, no limit |

The NASA textures are served by the app (`public/textures/earth/`, `public/textures/sky/`); the two tile hosts are the only third-party origins in the Content-Security-Policy.

#### For developers

- **URL**: `?still` stops the rotation, `&at=2026-06-21T12:00:00Z` fixes the sun, the sky and the clocks, `&tz` turns the time zones on — for reproducible screenshots. The time slider adds its offset to that time (or to the clock): `SpaceView.setTimeOffset(ms)` / `time()`, and `simNow()` in `pages/globe.js` for the time zones.
- **Files**: `public/globe.html` (import map for Three.js and MapLibre), `public/pages/globe.js` (the page: hand-over, time-zone card, back button), `public/components/globe/space-view.js`, `public/components/globe/near-view.js`, `public/utils/globe-math.js` (geometry, sun, Moon, planets, zoom ↔ distance), `public/utils/timezones.js`, `public/css/globe.css`.
- **Tests**: `tests/unit_tests/client/globe-math.test.js` (coordinates, sun, Moon and planets against reference values, zoom ↔ distance, clustering), `tests/unit_tests/client/timezones.test.js`, `tests/visual_tests/globe.spec.js` (the Earth from space with a fixed sun; a group down to the map and back up; the time-zone overlay with its card) and `tests/integration_tests/suites/ui_globe.robot` (the time slider: range, offset shown, keyboard, Now, the sun moved, Back).

### Articles

Stories written in the app, kept in an album: beside its photos, or alone in an album holding only articles (a travel diary, a blog) — such an album is just an album with no photo of its own.

- **Reading.** The home page shows the **latest articles** (by their date, newest first) above *Explore*. An album with articles opens on its **journal** (`album.html`): its cover and description, its articles as a timeline in the order of the trip (by the story's day, then writing order), then a glimpse of its photos and *See the N photos* (the viewer). The viewer has an **Articles** button on such albums. An **article** (`article.html`) opens on its picture across the top with the title over it, the day, the place and the reading time, then the lead and the text in a narrow column, its photos wider than the text — one alone as a figure, several in a row as a gallery; a click opens the photo in the viewer. Previous / next articles of the album at the bottom.
- **Writing (admin).** *New article* on the journal, *Edit* on an article, or the articles icon of an album in Admin → Albums open the editor (`write.html`): title, lead, day, place, cover; the text on the left, the article as readers will see it on the right (tabs on a phone). A new article starts on the day of the album's first photo (capture date). The viewer's ⋯ menu has *New article* too, beside *Add photos*. Ctrl/Cmd+S saves; *Published* off = a draft, seen by the admin only. The address (`?a=slug`, from the title) never changes, so links keep working after a title change.
- **Text.** A small, safe Markdown (`public/utils/article-render.js`): `## heading`, `### sub-heading`, `**bold**`, `*italic*`, `> quote`, `- list`, `1. list`, `[link](https://…)`, `---`. No HTML passes through (everything is escaped); links only to web pages, mail addresses or this site.
- **Photos.** The **Photo** button opens a picker over any album (click the photos in order; several make a gallery), which can also upload photos to an album. They are written `![caption](<Album/file.jpg>)` — just `<file.jpg>` for the article's own album — so an article shows photos without copying them, and an album of articles only borrows those of the others. The cover is such a reference too (none: the first photo of the text). Renaming an album rewrites these references; a deleted photo just disappears from the article.
- **Cards and likes.** An article's card is made like an album's: its picture across the card and, over it, *Article* (and its album), the title, the day, the place and its likes. Readers like an article as they like a photo — one like per visitor (their browser's anonymous token), the ♥ in the article's top bar; a second click takes it back (`POST /api/articles/:album/:slug/like`, table `article_likes`, migration 12, gone with the article).
- **Rights.** An album's rights are its articles' rights: public, members only (`401` otherwise), share link. A photo of another album is shown only to readers allowed to see that album. The card of an album of articles only takes the picture of its latest article.
- **Data.** Table `articles` (migration 9), deleted and renamed with its album (`services/cleanup.js`). Server: `services/articles.js`, `routes/articles.js` (reading), `routes/admin/articles.js` (writing).

### About

`about.html` (*About* in the home page's header and footer): what the site is, what you will find there, how it is made, privacy, thanks — the text in the page's language (`public/utils/about-content.js`, written by hand in French, English and Spanish) — and live figures (albums, photos and videos, stories, photos on the map).

### Trips in figures, following, memories

- **Figures**: an album's journal shows its trip's length (when under four months), its countries (from the photos' places) and its kilometres — along the route of the map and the globe, the same segments and stops (`public/utils/travel-stats.js`). A profile shows its owner's albums, photos, countries, kilometres and stories.
- **Follow**: the journal's **Follow** button subscribes the browser to the album's push notifications (the viewer's bell, the same subscription): new photos as before, and now each article published — at its creation, or when a draft is published (`notify.articlePublished`); a click opens it.
- **On this day**: the home page shows, a card a year, the photos taken within three days of today in earlier years, in the albums the visitor may see (`GET /api/memories?date=`, `services/memories.js`; capture dates compared as the camera's own).

### Trip replay

**Replay the trip** on an album's journal (with two geotagged places at least) opens `replay.html?album=…`: the satellite globe (the globe's close-up style, MapLibre), then the camera comes down to the first stop and flies from stop to stop along the route — the same segments, stops and curves as the map and the globe (`public/utils/replay-math.js`) — rising with the length of each leg, the line drawn behind it; between two trips of the album (a long gap), it jumps. At each stop its first photos appear, with the day of the trip, the date and the place; at the end, the whole trip from above with its figures. Play/pause, speed ×0.5–×4.

**Record the video** plays it again into a file (`MediaRecorder`: MP4 where the browser can, else WebM): each frame composes the map's canvas (`preserveDrawingBuffer`) and the captions' canvas — captions, photos and the imagery credits are drawn on a canvas, not in HTML, so the video has them. The replay's clock (and the recording) waits while the map loads the tiles of a stop. Nothing is uploaded: the file is made in the browser and downloaded from there.

### Chronological order

- **Home**: albums can be sorted A–Z, most recent first (by the last capture date) or oldest first (by the first capture date); albums without dates come last.
- **Viewer**: the calendar button switches the photos between name order (natural: `IMG_9` before `IMG_10`) and capture-date order. In date order, the first thumbnail of each day shows the day (`14 Jun`); undated photos and videos come last.

Both choices are remembered in the browser (`localStorage`). Capture dates are the camera's local time, so days are counted as the camera saw them.

### Install as an app

Photo Book is an installable web app (`public/manifest.webmanifest`): *Add to Home Screen* on iPhone / iPad, *Install* in Chrome, Edge or Android open it full screen, with its own icon (`public/icons/`, built from `icon.svg` by `scripts/icons.js`: favicon, 192 / 512 px, a maskable one for Android's shapes, the iOS touch icon) and shortcuts to the search, the globe and the map. On iOS, **web push notifications only work for an installed app** — install it first, then subscribe from an album. In the app there is no browser bar: the ← buttons at the top go back (see *Back button*).

### New-photo notifications

Visitors can subscribe to an album (bell button in the viewer). When photos are added — uploaded from the admin **or** copied into the album folder by any other means — the subscribers get **one** push notification per album, "Porto — 12 nouvelles photos", once no new photo has arrived for 10 minutes (`NOTIFY_QUIET_MS`), and at the latest one hour after the first one during a long import (`NOTIFY_MAX_WAIT_MS`). A photo deleted in the meantime is not counted, a newer notification replaces the album's previous one on the device, and tapping it opens the first new photo. The switch *Notify subscribers automatically* in the album's settings turns it off (`album_settings.notify_new`, migration 5); the manual *Send* button stays. Pending notifications are kept in memory: a restart during the quiet period drops them.

### Duplicates

**Admin → Duplicates → Find duplicates** lists, across the whole library (`services/duplicates.js`, `GET /api/admin/duplicates`):

- **identical files** — the same bytes in two places (an album copied into another, a photo uploaded twice): files are grouped by size first (no read), and only those sharing a size are hashed (SHA-1, kept in memory per path, size and modification time, so looking again reads nothing new);
- **probable copies** of the same shot — different files with the same capture time to the second, the same camera and the same proportions (a resized or re-exported copy, a HEIC and its JPEG). A burst can share a second: look before deleting.

Each group shows its photos side by side — thumbnail, album and file, size, dimensions, date — with a link to the viewer and a delete button (not on a read-only library).

### Admin System tab

**Admin → System** shows what is running and how it is doing, from `GET /api/admin/system` (admin only, never cached):

- **build**: the commit (`version.json`), the environment (`APP_ENV`), Node, uptime, memory;
- **disk**: photos and videos (count, size), thumbnails/previews size, used / total space of the photo and preview volumes (the card turns yellow under 10 % free; sizes are recomputed every 5 minutes at most);
- **database**: PostgreSQL version, size, schema version, connections in use; the list of applied migrations;
- **usage**: users, active sessions, active share links, push subscriptions, edited photos;
- **caches and maintenance**: photo-index entries, geocoded places, activity-log rows, last maintenance run;
- **recent errors**: the last 50 `console.error` messages since startup (kept in memory only).

It replaced the former Docker container list, which needed the host's Docker socket mounted in the container (equivalent to root on the host, and absent under Kubernetes). A request with an album path leaving the photo folder now gets a `400`, no longer a logged `500`.

### Search

The **Search** page (button on the home page, `search.html`) finds photos across every album the visitor may see, with filters on capture dates (inclusive), camera and album, kept in the URL so a search can be bookmarked. The free text (`services/search.js`) works like a small search engine:

- **What is searched**, each field with a weight: the title, album and place count most; then the caption, the album's description, the place's wider address and names in other languages (district, city, county, state or region, kept by the reverse geocoding: a photo placed in "Manhattan" answers *new york*, one in "Le Cap" *cape town* or *kapstadt*), its **country in any language** with code, nicknames and **continent** (`services/geo-names.js`: *usa*, *estados unidos*, *uk*, *hollande*, *europe*, *amérique du nord*…), its **date in words** — day, month and season in French, English and Spanish (the season flipped south of the equator), year —, its kind (*vidéo*, *360*, *panorama*); then the file name and camera. A photo with no place takes the countries of its album's other photos, so *usa* brings the whole album "New York".
- **How words match**: without accents, case, ligatures (œ, æ, ß) or punctuation; a whole word, the start of one (*pari* → Paris), a light plural (*plages* → plage), or inside a word for 4+ letters and numbers — so *art* does not find "Martin". Small words (*de*, *la*, *the*, *photos*…) are left out: *photos de la plage en bretagne* works.
- **Ranking**: every word must match; the best matches come first (field weight × whole word > start > inside), then the most recent.
- **When nothing matches every word**: a typo per word is tolerated (one from 4 letters, two from 8; Damerau–Levenshtein — *islnde* finds Iceland), and failing that, for queries of three words or more, the photos matching most of them (with two words one alone is too loose: *san francisco* would bring every "San José"); the page then says the results are approximate.
- **Privacy**: an album whose GPS positions are hidden (F10) gives no place away through search either.

Results come by pages of 120 — **Show more** loads the next ones; back from a photo, the page reloads as many as were shown and puts the scroll back. `GET /api/search?q=&from=YYYY-MM-DD&to=YYYY-MM-DD&camera=&album=&offset=&limit=` (limit 500 at most) returns `{ total, approximate, offset, results, facets }` and reads no file: it works on the cached photo index.

Place names come from IPTC, from the admin edits, or from **reverse geocoding** of the GPS position (Nominatim, OpenStreetMap). Lookups follow Nominatim's usage policy — one request per second at most, an identifying User-Agent, results cached — and are stored in `place_cache` (migration 4, one row per ~100 m cell), so each place is fetched once. Each row also keeps, for search only, the place's wider address and its names in other languages (`terms`, migration 7; Nominatim's `namedetails`); places cached before that are fetched again in the background, at the same pace. After startup, and after new photos are detected, the server resolves in the background every GPS photo that has no place yet; set `PLACES_BACKGROUND=off` to disable that (the viewer still looks places up on demand). A failed lookup is retried after a day.

### Back button

The **←** at the top of every page (viewer, search, map, globe, admin, login) goes back to where the visitor came from, like the browser's Back button — the search results with their query and scroll, the map or globe where it was, the album and photo — and to the home page only when the page was opened from outside (a shared link, a bookmark, a new tab). Each page keeps what it needs in its history entry (`public/utils/back.js`), so it comes back the way it was even when the browser did not keep it in memory: the viewer's address follows the photo shown (without new history entries, so Back still leaves the viewer, and a reload or a copied link reopens the same photo), the map keeps its centre and zoom, the globe its view, the home and search pages their scroll. After signing in, the visitor returns to the page they came from (the admin page included).

Back never goes *down*: pages have a depth (home 0; journal, map, globe, search, about, admin 1; photo, article 2; editor 3 — `levelOf`). When the previous page is deeper — a journal opened by an article's *All the articles* link, or by the viewer's *Articles* button — ← follows its own link (the parent page) instead of going back there, whose ← would come back here: repeated ← always ends at the home page.

### Slideshow and fullscreen

The viewer's top bar has a **slideshow** button (or `Space`): a new photo every 5 s, looping through the album, with the interface hidden (a tap shows it again). A playing video is watched to the end before moving on, the next photo is preloaded, choosing a photo by hand restarts the 5 s, and the show pauses while the tab is hidden. `Esc` or `Space` stops it. The **fullscreen** button (or `F`) uses the Fullscreen API; it is hidden where the API is missing (iPhone Safari).

### GPS position privacy

Each album has a **GPS position** setting (Admin → Albums → ⚙, `album_settings.gps_privacy`, migration 6), for visitors and members — admins always see the exact position and get the original files:

| Setting | Album / map / globe APIs | Original image files (`/photos/…`, zip export) |
|---|---|---|
| **Exact** (default) | exact coordinates | the original, with its EXIF |
| **Approximate** | rounded to 2 decimals (≈ 1 km), `gpsApprox: true` | a full-size JPEG copy **without metadata** |
| **Hidden** | no coordinates: the photos are not on the maps | a full-size JPEG copy **without metadata** |

The copy is the `display` derivative (`public/medium/<album>/<file>.full.jpg`, quality 90, up to 6000 px), made on first request and deleted with the photo; in a zip export, a non-JPEG keeps its name plus `.jpg`. Responses for these albums are `Cache-Control: private, no-cache`, since the same URL serves the original to admins. The place name (IPTC, admin edit or city-level geocoding) stays visible. **Videos are served as they are**: removing their metadata would need ffmpeg in the image. The settings are re-read at most once a minute (at once after a change in the admin); without the database, the last known settings apply.

The face-blurring scripts in `scripts/` (`blur-faces.js`, `detect_faces.py`) are not wired in: they rewrite the original files in place and need Python with OpenCV.

### Album cover, description and dates

The same editor sets the album's **description** and its **cover** (☆ button on a photo). Both are stored in `album_settings` (migration 3). Without a chosen cover — or when the chosen photo was deleted — the cover is the first photo whose thumbnail could be made, so a video or a corrupt file never becomes the cover. The album card shows the description and the capture-date range (first to last `DateTimeOriginal`), computed from the cached photo index; the index is filled once at startup, after the derivatives are generated.

Tables keyed by album / photo are listed in one place, `services/cleanup.js`, which removes their rows with a deleted photo or album and moves them on an album rename; a test fails if a migration adds such a table without listing it.

---

## Authentication & access control


**Collections and grouping.** In the photo editor an album can be given a **collection** — a free name such as *Voyages* or *Famille* (the names already used are offered; `album_settings.collection`, migration 8). On the home page, next to the sort, **Group** shows the albums as they are, **by year** (of their last photo, newest first, undated last) or **by collection** (A–Z, albums in none last), under headings; the choice is remembered per browser. `PUT /api/admin/albums/:album/details` changes only the fields it is sent (cover, description, collection).
### How sessions work

Authentication is cookie-based. On a successful `POST /api/auth/login`, the server generates a 64-character hex token (`crypto.randomBytes(32).toString('hex')`), stores it in the `user_sessions` table with a 30-day expiry, and sets an `HttpOnly`, `SameSite=Strict` cookie named `pb_session`.

Every protected request reads that cookie and verifies the token against the database. There are no JWTs, no refresh tokens — just a server-side session that can be invalidated instantly via logout or by deleting the row.

```
POST /api/auth/login  { username, password }
  │
  ├─ bcrypt.compare(password, stored_hash)
  │
  └─ INSERT INTO user_sessions (token, user_id, expires_at)
     SET-COOKIE pb_session=<64-hex>; HttpOnly; SameSite=Strict
```

**Sign-in security** (migration 13):
- **Lockout per account**: five wrong passwords in a row lock the account for 15 minutes, whatever the address they come from (on top of the per-address limit of 10 attempts in 15 minutes); meanwhile even the right password gets the same answer. The admin sees *locked* in Admin → Users and can unlock it.
- **Two-factor sign-in** (an authenticator app: TOTP, RFC 6238 — Google Authenticator, Authy, 1Password…; `services/mfa.js`, no external service): set up on My account (a QR code, a first code, then 10 backup codes shown once). Signing in then takes two steps: the password gives a ticket (5 minutes, 5 tries), the code (or a backup code, used up) gives the session (`POST /api/auth/login`, `POST /api/auth/login/code`). A code is never accepted twice. **Required for the admin** in production: until it is set up, the admin routes answer `403 { code: "mfa_setup" }` and the admin page sends to My account. The admin can reset a user's two-factor sign-in (a lost phone).
- **Sign in with Google** (OpenID Connect, code + PKCE, state and nonce; `services/google-sso.js`): off until `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` are set (infra-26: `make google-sso`). No sign-up: a Google account opens the account whose e-mail the admin set (Admin → Users, verified by Google) and stays linked to it; an account with two-factor sign-in still asks for its code.

The `admin` account is created automatically on first startup with a randomly generated password (`word-word##` format). The password is printed once to the container logs and can be changed via the admin panel.

---

### Roles & permissions

There are three access levels. A user has exactly one role stored in the `users` table.

#### Anonymous — no session

Visits the site without logging in. Can browse and interact with all **public** content.

- View the album grid and open any public album
- Browse the global GPS map (public albums only)
- Record views and toggle likes (tracked by an anonymous UUID stored in `localStorage`)
- Restricted and private albums are invisible — they do not appear in lists and return `401` if accessed directly

#### Basic — authenticated, `role = 'basic'`

A named user, made by the admin (no sign-up). Usernames ignore case: `Ana` signs in as `ana`, and no second account may differ only by it (migration 11: a unique index on `lower(username)`). They have **their own albums** and a **profile**.

- Everything an anonymous visitor can do
- Sees restricted albums they have been explicitly authorized for (via `album_users`), and can add and delete photos there (`canDelete = true`)
- **Owns the albums they create** (`album_settings.owner_id`): on them, everything the admin can do — rename, delete, upload and delete photos, titles, cover, description, collection, visibility and members, share links, push notifications, articles (`canManage = true`). They manage them on **My albums** (`/admin.html`, which shows them their albums only: `GET /api/admin/stats` lists only theirs, every route of an album (`/api/admin/albums/:album/*`) answers `403` on another's — `requireAlbumManager` in `services/access.js`)
- **Profile** (`account.html`): the name shown, a few lines, a picture (uploaded, or one of their photos; 256 px WebP kept in the database), their password (the current one first; their other sessions are then closed). Their **public page** `profile.html?u=<username>` shows them with their albums and stories as the visitor may see them, and their albums' cards say *by &lt;name&gt;*
- No other `/api/admin/*` route (users, logs, system, duplicates, top photos)

**Visibility of an album**: `public` (everybody), `restricted` (its members — and its owner, and the admin; a share link) or `private` (its owner and the admin only; a share link they make). Albums made before owners existed belong to the admin (`owner_id` NULL); the admin can give an album to a user, or take it back, in its settings.

#### Admin — authenticated, `role = 'admin'`

Full control over the application.

- Everything a basic user can do, across **all** albums regardless of visibility
- Access to the admin panel (`/admin.html`)
- Create, rename, and delete albums
- Upload and delete photos
- Manage users (create, change role, change password, delete) — except the built-in `admin` account cannot be deleted or have its role changed
- Configure per-album visibility (`public` / `restricted` / `private`), the list of authorized users and the album's owner
- Sees the owner of each album in the admin panel (`@username`), and can act on every album, whoever owns it

---

### RBAC route matrix

`✓` = access granted · `401` = not authenticated · `403` = authenticated but insufficient role

#### Public routes — no authentication required

| Route | Anonymous | Basic | Admin | Notes |
|---|---|---|---|---|
| `POST /api/auth/login` | ✓ | ✓ | ✓ | |
| `POST /api/auth/logout` | ✓ | ✓ | ✓ | no-op if no session |
| `POST /api/auth/login/code` | ✓ | ✓ | ✓ | the second step (ticket + code) |
| `GET /api/auth/providers`, `GET /api/auth/google[/callback]` | ✓ | ✓ | ✓ | Google sign-in (404 when not configured) |
| `GET /api/auth/me` | ✓ `null` | ✓ user | ✓ user | returns `{ user: null }` when not logged in |
| `POST /api/view` | ✓ | ✓ | ✓ | deduplicated by anonymous token |
| `POST /api/like` | ✓ | ✓ | ✓ | toggle, deduplicated by anonymous token |
| `GET /api/liked` | ✓ | ✓ | ✓ | |
| `GET /api/geocode` | ✓ | ✓ | ✓ | |

#### Visibility-filtered routes

Content varies depending on the authenticated user. Anonymous visitors and basic users without authorization only see public albums.

| Route | Anonymous | Basic | Admin |
|---|---|---|---|
| `GET /photos/*` (public album) | ✓ | ✓ | ✓ |
| `GET /photos/*` (restricted album) | `401` | ✓ if authorized | ✓ |
| `GET /previews/*`, `GET /medium/*` | same as `/photos/*` | same | ✓ |
| `GET /api/albums` | public only | public + authorized restricted | all |
| `GET /api/albums/:album` (public) | ✓ | ✓ | ✓ |
| `GET /api/albums/:album` (restricted) | `401` | ✓ if authorized | ✓ |
| `GET /api/map` | public albums | + authorized restricted | all |
| `GET /api/search` | public albums | + authorized restricted | all |
| `GET /api/articles` | latest of public albums | + authorized restricted | all (published) |
| `GET /api/articles/:album[/:slug]` | public album: ✓ (published) · restricted: `401` | ✓ if authorized (published); + drafts on their albums | ✓ + drafts |
| `GET /api/users/:username`, `…/avatar` | ✓ | ✓ | ✓ |
| `POST /api/articles/:album/:slug/like` | as the article | as the article | ✓ (drafts too) |
| `GET /api/memories` | public albums | + authorized, their own | all |

`canDelete` (returned by `/api/albums` and `/api/albums/:album`) is `true` for admins and for basic users authorized on that album. It controls whether the delete button appears in the viewer.

#### User route — requires authentication

| Route | Anonymous | Basic | Admin | Notes |
|---|---|---|---|---|
| `DELETE /api/albums/:album/photos/:filename` | `401` | ✓ if `canDelete` | ✓ | `403` if `canDelete = false` |
| `GET /api/users` | `401` | ✓ | ✓ | the directory, to choose an album's members |
| `GET/PUT /api/me`, `PUT/DELETE /api/me/avatar`, `PUT /api/me/password` | `401` | ✓ | ✓ | one's own profile and password |
| `GET /api/me/security`, `POST /api/me/2fa/{setup,enable,disable,backup-codes}`, `DELETE /api/me/google` | `401` | ✓ | ✓ | two-factor sign-in, Google link (an admin who must have it cannot turn it off) |
| `GET /api/admin/stats` | `401` | ✓ their albums | ✓ all | |
| `POST /api/admin/albums` | `401` | ✓ (they own it) | ✓ | |
| `/api/admin/albums/:album/*` | `401` | ✓ on their albums, else `403` | ✓ | rename, delete, photos, settings, share, subscribers, notify |
| `POST /api/admin/articles`, `PUT/DELETE /api/admin/articles/:id` | `401` | ✓ in their albums, else `403` | ✓ | |

#### Admin routes — requires `role = 'admin'`

All `/api/admin/*` routes first pass through `requireAuth` (→ `401` if no session), then `requireAdmin` (→ `403` if `role ≠ 'admin'`) — except those a user may use on their own albums, listed above.

| Route | Anonymous | Basic | Admin |
|---|---|---|---|
| `GET /api/admin/system` | `401` | `403` | ✓ |
| `GET /api/admin/top-photos` | `401` | ✓ ⚠️ | ✓ |
| `GET /api/admin/users` | `401` | `403` | ✓ |
| `POST /api/admin/users` | `401` | `403` | ✓ |
| `PATCH /api/admin/users/:id` | `401` | `403` | ✓ † |
| `DELETE /api/admin/users/:id` | `401` | `403` | ✓ † |

> ⚠️ `GET /api/admin/top-photos` only carries `requireAuth`, not `requireAdmin` — an authenticated basic user can access it.
>
> † The built-in `admin` account is protected: its role cannot be changed and it cannot be deleted (`403`).

---

## Implementation

### Content-Security-Policy and self-hosted libraries

The browser libraries — Pannellum 2.5.7, Three.js 0.168.0 and MapLibre GL 6.14.0, and the Fraunces typeface of the titles (@fontsource-variable/fraunces 5.3.0, SIL Open Font License) — are `devDependencies` with exact versions, copied by `npm run build` to `dist/public/vendor/` and served by the app under `/vendor/` (the list is in `services/vendor.js`; running from the repository, the server maps the same paths to `node_modules`). Nothing is loaded from a CDN at run time, so a compromised CDN cannot inject code, and `npm audit` covers these libraries too.

Responses are **compressed** (gzip or brotli, the `compression` middleware): HTML, CSS, JavaScript, JSON, SVG and the globe's binary time-zone borders — `/api/map`, `style.css` and the scripts shrink four to six times; images, videos and zips go as they are. The album **ZIP export** streams the files stored, not deflated (they are compressed already), with `yazl` (one small dependency; `archiver` pulled a vulnerable `minimatch` through a folder-walking module it does not need here).

Every response carries a strict `Content-Security-Policy` (`services/csp.js`): scripts, styles, fonts, data and workers from the site only; images also from `data:` and `blob:`; images and requests from the two map tile hosts (OpenFreeMap for every map, EOX for the globe's satellite imagery); no plugins, no framing (`frame-ancestors 'none'`). The only inline script, the globe's import map, is allowed by its SHA-256 hash, computed at startup from the served HTML. Inline styles stay allowed (style attributes, and MapLibre / Pannellum set styles too). Browsers report violations to `POST /api/csp-report`; each distinct one is logged once and appears in **Admin → System → Recent errors**.

### Backend

| Technology | Version | Role |
|---|---|---|
| Node.js | 26 (Alpine) | Runtime |
| Express | 5.x | HTTP server and routing |
| sharp | 0.35 | Image resizing and JPEG encoding |
| ExifReader | 4.x | EXIF/XMP/IPTC/GPS metadata extraction (`services/exif.js`) |
| heic-decode | 2.x | HEIC/HEIF decoding (libheif in WebAssembly) |
| pg | 8.x | PostgreSQL client |

The backend is written in CommonJS (`require`/`module.exports`) and runs as a single process. On startup it:

1. Connects to PostgreSQL with a retry loop and applies pending migrations
2. Syncs the filesystem to the database (inserts any new photo rows)
3. Pre-generates missing derivatives in the background, then fills the photo index

Requests never touch the disk synchronously: albums and photos are read through `services/library.js` (`fs.promises`), so listing a large album does not block other requests. Only the folder watcher, which runs outside requests, uses synchronous calls.

### Frontend

The frontend is vanilla JavaScript with ES modules — no bundler, no framework.

**Styles.** One sheet per area in `public/css/` — `base` (reset, tokens, fonts, language switcher, build stamp), `home`, `maps` (map page and the viewer's maps), `globe`, `viewer`, `login`, `admin`, `search`, and `type` (the titles' typeface, last) — imported in that order by `public/style.css`; `npm run build` bundles them back into one minified sheet (esbuild). In each, the base rules come first and the screen-size / touch-screen adjustments last, so they really override. The split was checked by comparing the computed style of every element of every page, desktop and phone, before and after.

**Look.** Dark throughout, with one warm accent — coral `#ff8a5b` (`--accent` in `style.css`; `--accent-ink` for text on it, `--accent-soft` for accent text on dark) — and Fraunces for titles over the system sans-serif. Secondary text is 62 % white, enough contrast for WCAG AA. The home page opens on the latest album (its cover full width, title, "open" button), then the **latest articles**, **Explore** (map, globe) and the **Albums** grid; the login page sits on a blurred album cover. **Maps.** Every map — the map page, the viewer's mini-map and album maps, the globe's close-up view — is MapLibre GL with OpenFreeMap's keyless vector tiles (OpenStreetMap data): the 2D maps in its *dark* style with place names in the page's language (`utils/base-map.js`; MapLibre is loaded only when a map is first shown), numbered coral pins (white for the current photo), clusters with a count, the route between the photos (map page, globe close up) as a thin dashed line with arrows, from zoom 6 on (`utils/route.js`). On phones the admin tables become cards.

```
public/
├── index.html          home page (album grid)
├── viewer.html         photo viewer + 360° (Pannellum)
├── map.html            global GPS map (MapLibre)
├── login.html          login form
├── admin.html          admin panel (albums, users, system, top photos)
├── api/
│   └── client.js       fetch wrappers for all API endpoints
├── locales/
│   ├── fr.js           French translations
│   ├── en.js           English translations
│   └── es.js           Spanish translations
├── utils/
│   ├── auth-check.js   redirect to /login.html if not authenticated
│   ├── format.js       date/number formatting helpers
│   ├── i18n.js         internationalisation (t, getLang, setLang, applyTranslations)
│   ├── map-math.js     GPS clustering and route segmentation
│   └── user-token.js   anonymous UUID session management
├── pages/
│   ├── home.js         album listing page logic + auth controls
│   ├── viewer.js       photo viewer page logic
│   ├── map.js          map page logic
│   ├── login.js        login form submit + redirect
│   └── admin.js        admin panel: albums, users, system stats, upload
└── components/
    ├── album-card.js   album grid card
    ├── album-map.js    album map overlay
    ├── album-tabs.js   tab navigation
    ├── map-marker.js   map pins and cluster badges (HTML elements for MapLibre)
    ├── pins-map.js     an album's photos as pins (viewer maps)
    ├── photo-map.js    viewer mini-map + expanded map
    ├── photo-viewer.js photo display + controls
    └── thumbnail-strip.js  horizontal thumbnail strip
```

External libraries (self-hosted under `/vendor/`): **Pannellum** (360° viewer), **MapLibre GL** (maps), **Three.js** (globe).

### Internationalisation (i18n)

All UI strings are managed through a lightweight translation system in `public/utils/i18n.js`. There is no runtime dependency — locale files are plain ES modules that export flat key/value objects.

**Language detection order:**

1. `localStorage.getItem('lang')` — previously selected language
2. `navigator.language` — browser preference (first two characters)
3. Fallback to `'en'`

**Adding a translation key:**

1. Add the key to all three locale files (`fr.js`, `en.js`, `es.js`)
2. Use `t('my.key')` in JS, or `data-i18n="my.key"` on a static HTML element

```js
// JS usage
import { t } from '../utils/i18n.js';
el.textContent = t('album.photos', { n: 42, s: 's' });

// HTML usage (translated by applyTranslations() on page load)
<h2 data-i18n="admin.albums">Albums</h2>
<input data-i18n-placeholder="admin.albumName" placeholder="Album name">
<button data-i18n-aria="viewer.close">✕</button>
```

**Adding a new language:**

1. Create `public/locales/xx.js` mirroring the structure of `en.js`
2. Add `'xx'` to `SUPPORTED` and an entry to `LABELS` in `i18n.js`
3. Import the new locale file at the top of `i18n.js`

The language switcher dropdown is rendered automatically by `initLangSwitcher('lang-switcher')` — no HTML changes needed in the page templates.

### Database schema

```sql
-- View counting (deduplicated by user token)
CREATE TABLE photo_view_log (
  album       VARCHAR(255),
  filename    VARCHAR(255),
  user_token  UUID,
  PRIMARY KEY (album, filename, user_token)
);

CREATE TABLE photo_views (
  id        SERIAL PRIMARY KEY,
  album     VARCHAR(255) NOT NULL,
  filename  VARCHAR(255) NOT NULL,
  views     BIGINT NOT NULL DEFAULT 0,
  UNIQUE (album, filename)
);

-- Likes (toggleable, deduplicated by user token)
CREATE TABLE photo_likes (
  album       VARCHAR(255),
  filename    VARCHAR(255),
  user_token  UUID,
  PRIMARY KEY (album, filename, user_token)
);

-- Authentication
CREATE TABLE users (
  id            SERIAL PRIMARY KEY,
  username      VARCHAR(255) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role          VARCHAR(50)  NOT NULL DEFAULT 'basic'
);

CREATE TABLE user_sessions (
  token      CHAR(64)    PRIMARY KEY,
  user_id    INTEGER     NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

-- Per-album access control
CREATE TABLE album_settings (
  album       VARCHAR(255) PRIMARY KEY,
  visibility  VARCHAR(50)  NOT NULL DEFAULT 'public',
  cover       VARCHAR(255),          -- migration 3; NULL = first readable photo
  description TEXT,                  -- migration 3
  notify_new  BOOLEAN NOT NULL DEFAULT true,                -- migration 5
  gps_privacy VARCHAR(16) NOT NULL DEFAULT 'exact'          -- migration 6: exact | approx | hidden
);

-- migration 10: album_settings.owner_id INTEGER REFERENCES users(id) ON DELETE SET NULL
--   (NULL: the admin's), visibility 'private'; users.display_name, bio, avatar (BYTEA,
--   256 px WebP), avatar_updated_at

CREATE TABLE album_users (
  album   VARCHAR(255) NOT NULL,
  user_id INTEGER      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (album, user_id)
);

-- Title / caption / place edited in the admin (migration 2); NULL = use the file's value
-- Articles (migration 9): Markdown body, photos referenced as ![caption](<Album/file>)
CREATE TABLE articles (
  id          SERIAL PRIMARY KEY,
  album       VARCHAR(255) NOT NULL,
  slug        VARCHAR(120) NOT NULL,          -- address in the album, from the title, kept
  title       TEXT NOT NULL,
  summary     TEXT,                           -- the lead
  body        TEXT NOT NULL DEFAULT '',
  cover       TEXT,                           -- "Album/file" or "file"; NULL = first photo
  place       TEXT,
  story_date  DATE,                           -- the day the story tells
  published   BOOLEAN NOT NULL DEFAULT false, -- false: a draft (admin only)
  author_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (album, slug)
);

CREATE TABLE photo_overrides (
  album       VARCHAR(255) NOT NULL,
  filename    VARCHAR(255) NOT NULL,
  title       TEXT,
  description TEXT,
  location    TEXT,
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT now(),
  PRIMARY KEY (album, filename)
);
```

Views are deduplicated: a user token can only increment the counter once per photo. Likes are toggleable. The schema is managed by the versioned migrations in `services/migrations.js`.

#### Diagramme Merise (MCD)

```mermaid
erDiagram
    users {
        int     id PK
        varchar username
        varchar password_hash
        varchar role
        timestamp created_at
        timestamp last_login_at
    }

    user_sessions {
        char    token PK
        int     user_id FK
        timestamp created_at
        timestamp expires_at
    }

    album_settings {
        varchar album PK
        varchar visibility
    }

    album_users {
        varchar album FK
        int     user_id FK
    }

    photo_views {
        int     id PK
        varchar album
        varchar filename
        bigint  views
    }

    photo_view_log {
        varchar album
        varchar filename
        varchar user_token
        timestamp viewed_at
    }

    photo_likes {
        varchar album
        varchar filename
        varchar user_token
        timestamp created_at
    }

    activity_log {
        int     id PK
        varchar action
        varchar username
        varchar ip
        jsonb   details
        timestamp created_at
    }

    users ||--o{ user_sessions  : "possède"
    users ||--o{ album_users    : "accède à"
    album_settings ||--o{ album_users : "autorise"
```

---

## Tests in CI

Every push, on any branch, runs the test layers in GitHub Actions (`.github/workflows/ci.yml`); the image is built and pushed only from `main`, and only when all of them pass:

| Job | What | Against |
|---|---|---|
| `test` | **ESLint** (`npm run lint`, `eslint.config.mjs`: the recommended rules — a name declared twice, an undefined or unused variable…), **type checks** (`npm run typecheck`, TypeScript on the JavaScript: every file starting with `// @ts-check` is checked against its JSDoc and inferred types — about forty modules so far, add the line to a file when it passes), then Vitest unit + route tests, with **coverage thresholds** (statements 89 %, branches 82 %, functions 84 %, lines 91 % over `server.js`, `routes/`, `services/`, `public/api/`, `public/utils/`) | mocks |
| `robot` | Robot Framework suites (`tests/integration_tests`), report kept as an artifact | the built app + PostgreSQL 17 |
| `visual` | Playwright screenshots compared with the **Linux** baselines in `tests/visual_tests/snapshots`, in Playwright's image `mcr.microsoft.com/playwright:v1.64.1-noble`; diffs kept as an artifact on failure | the built app + PostgreSQL 17 |
| `load` | **Load test** (`scripts/test-load.sh`, k6 2.3): 3 albums of 30 real-sized photos and 6 articles (`tests/load/seed.js`), then visitors browsing like the pages do — home, an album (a dozen thumbnails, photos, views, likes), an article, the map or a search — ramping up to **50 at once** for a minute (`tests/load/browse.js`). Fails above the budgets (95th percentile: pages 150 ms, API 400 ms — 1 s at the 99th —, images 300 ms, views 400 ms), at 1 % errors, or when the server's memory peaks above **768 MB** (prod's pod: 1 GiB). The results table goes to the run's summary page | the built app + PostgreSQL 17 (rate limits off in test mode: the app's capacity) |

`npm run test:load` runs the load test locally (k6 on the PATH; `-e LOAD_VUS=150` to push harder). It found the search rebuilding its index with two database reads per photo whose place was never looked up: 9.5 s per search at 150 visitors, 0.5 s since such misses are remembered for 5 minutes (`services/places.js`).

`scripts/e2e-server.sh start` prepares the app for the browser suites, with no Docker: it builds, starts `dist/server.js` against the given PostgreSQL (`POSTGRES_*` variables) with an empty photo library, sets the admin password (`Admin@test1`) and creates the `robot-basic` user. Locally:

```bash
POSTGRES_HOST=localhost POSTGRES_DB=pb_e2e POSTGRES_USER=… POSTGRES_PASSWORD=… scripts/e2e-server.sh start
robot --variable ADMIN_PASS:Admin@test1 tests/integration_tests/suites/
ADMIN_PASS=Admin@test1 npx playwright test        # only comparable inside the Playwright image (fonts)
scripts/e2e-server.sh stop
```

`npm run test:robot` and `npm run test:visual` do the same in one command (start, run, stop).

The visual suite covers the home page, login, viewer, map, sharing, admin, the 3D globe (`globe.spec.js`: space view with a fixed sun, then down to the map and back — the map tiles come from the network), and the screens added in October 2026 (`features.spec.js`: album card, sort menu, photo editor, upload report, search, chronological strip, edited photo info, slideshow) on an album prepared by `global.setup.js`.

**Visual baselines** are made in the same image as CI, never on a laptop (macOS renders fonts differently). After an intended UI change, run **Actions → Update visual baselines** on the branch — or put `[update-baselines]` in a commit message there — and review the images it commits; the next push checks against them.

## Tests unitaires

The test suite uses **Vitest 5** with V8 coverage (two projects: `server` in Node, `client` in happy-dom).

```
tests/
├── client/
│   ├── api-client.test.js    API client fetch wrappers
│   ├── format.test.js        date/number formatters
│   ├── map-math.test.js      GPS clustering, route segmentation
│   └── user-token.test.js    UUID session persistence
├── server/
│   ├── routes.test.js        Express routes (supertest) — auth bypassed
│   ├── admin.test.js         Admin API routes (supertest) — auth bypassed
│   └── rbac.test.js          RBAC enforcement — real auth gates, DB-mocked sessions
└── services/
    ├── database.test.js      connectDb, syncPhotosToDb
    ├── image.test.js         isImage, isAlbumDir, EXIF extension handling
    ├── image-meta.test.js    photoMeta metadata mapping
    └── derivatives.test.js   derived images on real files (naming, rebuild, cleanup)
```

### Design patterns

**Dependency injection** — service functions accept an optional `_deps` argument, allowing tests to inject mock implementations of `fs`, `sharp` and `exifr` without touching the module cache:

```js
await ensurePreview('Paris', 'photo.jpg', '/src/photo.jpg', false, {
  fs: mockFs,
  sharp: mockSharp,
});
```

**CJS/ESM interop** — tests are ESM (`import`); the backend is CJS (`require`). `createRequire(import.meta.url)` is used in `routes.test.js` to access the same Node.js module cache instance as `server.js`, ensuring that state injected via `database._setState(...)` is visible to the running Express app.

**No real I/O** — no test writes to disk, opens a real database connection, or spawns a child process. Database tests inject a `{ query: mockFn }` pool directly into `connectDb(pool)`.

### Running tests

```bash
# Run all tests once
npm test

# Watch mode
npm run test:watch

# With coverage report (HTML output in coverage/)
npm run test:coverage
```

Coverage targets: `server.js`, `routes/**`, `services/**`, `public/api/**`, `public/utils/**`; the thresholds in `vitest.config.mjs` fail the run below them.

---

## Tests d'intégration (Robot Framework)

Integration tests use **Robot Framework** with the **Browser library** (Playwright) to validate the full application stack — HTTP API, browser rendering, and multi-user flows — against a real running instance.

Unlike unit tests (which mock I/O and isolate modules), integration tests:

- Spin up a real Chromium browser (headless)
- Execute API calls via `fetch()` from within the browser context, so cookies are included automatically
- Navigate real HTML pages and assert on DOM state
- Cover multi-user flows using separate browser contexts per identity

### Prerequisites

```bash
# Python ≥ 3.10 required
pip install -r requirements-robot.txt

# Download Playwright + Chromium (~150 MB, cached after first run)
rfbrowser init chromium
```

### Running tests

```bash
# Full run: builds and starts a throw-away instance (scripts/e2e-server.sh) against
# the empty database given by the POSTGRES_* variables, runs every suite, stops it
npm run test:robot
npm run test:robot -- tests/integration_tests/suites/auth.robot   # one suite

# Run a single suite manually against an already-running instance
robot \
  --outputdir tests/integration_tests/results \
  --variable ADMIN_PASS:YourPass \
  --variable BASIC_USER:robot-basic \
  --variable BASIC_PASS:Robot@basic1 \
  tests/integration_tests/suites/auth.robot
```

Results (HTML report + execution log) are written to `tests/integration_tests/results/`. Open `log.html` for step-by-step detail including screenshots on failure.

To see verbose output in the terminal during a run:

```bash
robot --console verbose --loglevel TRACE tests/integration_tests/suites/
```

### Test suites

| Suite | Endpoints / features covered |
|---|---|
| `auth.robot` | `POST /api/auth/login`, `POST /api/auth/logout`, `GET /api/auth/me`, session validation, rate limiting |
| `security.robot` | Security headers (CSP, HSTS, X-Frame-Options), injection protection, path traversal, unauthenticated access |
| `home.robot` | Home page structure, album grid, Map/Globe cards, anonymous auth state, `GET /api/albums` |
| `home_auth.robot` | Authenticated home: username display, admin link, logout, album card navigation |
| `viewer.robot` | Thumbnail strip, keyboard navigation (←→), view counter, download button for authenticated users |
| `viewer_edge_cases.robot` | Empty album (no thumbnails), anonymous viewer (no download), non-existent album (404) |
| `interactions.robot` | `POST /api/view` (deduplication), `POST /api/like` (toggle), `GET /api/liked` |
| `album_access.robot` | Restricted album visibility, per-user authorization via `PUT /api/admin/albums/:album/settings` |
| `album_api.robot` | `GET /api/albums/:album/cover`, `DELETE /api/albums/:album/photos/:filename` (anonymous 401, admin 200) |
| `admin_albums.robot` | Admin album CRUD (create, rename, delete), photo upload via UI |
| `admin_users.robot` | User management API: create, PATCH role/password, password policy, duplicate detection |
| `admin_logs.robot` | Activity log: filtering by action, pagination, `DELETE /api/admin/logs` |
| `admin_stats.robot` | `GET /api/admin/stats`, `GET /api/admin/system`, `GET /api/admin/top-photos` with limit enforcement |
| `map.robot` | Map page structure, `GET /api/map` response shape |
| `map_route.robot` | Route segmentation with GPS EXIF fixtures: two temporal groups form two independent polylines |
| `geocode.robot` | `GET /api/geocode` input validation (400 on bad coords), response shape, cache consistency |
| `audit_features.robot` | Photo edits, album cover / description, search API and page, uploads that never overwrite, System tab, notification switch, CSP and `/vendor/` libraries |
| `ui_admin_albums.robot` | **Through the interface** (22): the albums toolbar — filter by text / collection / visibility, sort, group, choices kept after a reload —, the album line, rename and cancel, the settings window (restricted and back, GPS privacy kept), the photo editor (title shown in the viewer, cover, collection), the upload window (remove a file, duplicate report), photos dropped on a row, duplicates found and deleted |
| `ui_admin_users.robot` | **Through the interface** (13): new user form, each password rule refused before sending, **Generate** fills a strong password and creates the user, reveal, duplicate name, role select, the change-password window with **Generate** — then a real sign-in with the new password —, weak password refused, Escape, the protected admin account, delete and cancelled delete |
| `ui_viewer.robot` | **Through the interface** (19): the address follows the photo and opens it, like, info panel, photo order, slideshow (space stops it), album tabs, keyboard, the ⋯ menu (add photos, delete, share), photos dropped on the viewer, a share link opening the restricted album for a visitor, ← back to the search results or home, what a visitor does not get, the language menu above the photo |
| `ui_home_search.robot` | **Through the interface** (18): album sort (kept) and grouping, hero, Explore cards, photos dropped on a card (not for visitors), language switch kept across pages, search query and album filter in the address, small words, typos flagged, no result, Clear, result → photo → back |
| `ui_access.robot` | **Rights as each person sees them** (12): a member authorized on a restricted album sees it, adds (menu, drop on the photo, drop on its card) and deletes there; sees no other restricted album and no admin link; reads a public album without changing it; the server refuses his uploads elsewhere (403) and a visitor's (401); the admin page sends to sign in and back |

The `ui_*` suites test what a click does, not only what the API answers: the **Generate password** buttons once called a route that had moved and did nothing for weeks while the API tests stayed green — `ui_admin_users.robot` fails on that bug (checked by putting it back). Their helpers (`resources/ui.resource`) prepare data through the API from the page, draw real PNG photos in the page (a canvas) and drop files on an element the way a browser does (a `DataTransfer` with drag events).

### Suite architecture

Each suite is self-contained:

- **Setup** — creates the album(s), user(s), or fixtures it needs via API or UI
- **Tests** — assert API responses and/or DOM state
- **Teardown** — deletes created resources via API, closes the browser

Resources are namespaced with `robot-` prefixes (`robot-viewer`, `robot-gps-route`, …) so they can be identified and cleaned up without affecting real data.

### Multi-user tests

Suites that test access control (`album_access.robot`, `viewer_edge_cases.robot`, `home_auth.robot`) use multiple browser contexts within the same browser process:

```
New Browser
  ├─ Context A  (admin session)   → stores ${ADMIN_CTX}
  └─ Context B  (basic / anon)    → created per test or per suite
```

`Switch Context ${ADMIN_CTX}` restores the admin context after a basic-user test. Each context has its own cookie jar, so the two identities never interfere.

### How API assertions work

All API assertions use the Browser library's `Evaluate JavaScript` keyword to call `fetch()` from within the page. Cookies are included automatically; the result is converted to a Python value:

```robot
${data}=    Evaluate JavaScript    ${NONE}
...    async () => {
...    const all = await fetch('/api/admin/logs?limit=1&page=2').then(r => r.json());
...    return all.logs[0].id;
...    }
Should Not Be Empty    ${data}
```

The arrow-function syntax (`() =>` or `async () => { }`) is required by the Browser library's JavaScript injection mechanism.

### GPS route fixtures

`map_route.robot` uses five TIFF files generated by `tests/integration_tests/fixtures/generate_gps.py` (pure Python, no external dependencies). Each file is a 1×1 grayscale TIFF with GPS IFD and `DateTimeOriginal` EXIF:

| File | Coordinates | Date | Group |
|---|---|---|---|
| `gps-a.tiff` | 45.5017 N, 73.5673 W | 2026-05-25 | Recent |
| `gps-b.tiff` | 45.5107 N (1 km N) | 2026-05-24 | Recent |
| `gps-c.tiff` | 45.5917 N (10 km N) | 2026-05-25 | Recent |
| `gps-d.tiff` | 45.5737 N (8 km N) | 2024-05-25 | Old |
| `gps-e.tiff` | 45.5800 N (8.6 km N) | 2024-05-24 | Old |

The `buildSegments` algorithm (`public/utils/map-math.js`) connects photos within `MAX_DAYS = 21` days and `MAX_KM = 400` km. The ~730-day gap between the two groups exceeds `MAX_DAYS`, producing two independent route segments. The suite replicate the algorithm inline in JavaScript to validate the segmentation end-to-end.

---

## Release flow on holtz.fr (CI → QA → prod)

On the holtz.fr k3s cluster ([infra-26](https://github.com/jarod68/infra-26)), photo-book follows the same flow as mine-sim:

```
push main ─► CI: tests + coverage ─► Grype gate (High/Critical with a fix = blocked) ─► jarod68/photo-book:sha-<commit> + :qa
                                                        │ Keel (polls every 2 min)
                                                        ▼
                                     QA   https://qa.book.holtz.fr   (deploy/photo-book-qa)
"Promote to prod" (Actions, manual approval) ─► :latest = :sha-<commit> (or :v1.5.0, a named release)
                                                        │ Keel
                                                        ▼
                                     prod https://book.holtz.fr      (deploy/photo-book, 1 replica)
```

- The CI never pushes `:latest`. Check the commit shown in the bottom-left corner of QA (`v1.4.0+3 · build abc1234`), then run **Actions → Promote to prod** with that commit as `ref` (empty = whatever `:qa` serves now) and approve it: the image tested on QA becomes `:latest`, no rebuild.
- **Releases**: give `version` (semver, `v1.5.0`) to name the release. The commit gets the git tag `v1.5.0`, the image the Docker tag `:v1.5.0` (the tested image plus `public/release.json`, one file in its own layer), and the site shows `v1.5.0 · build abc1234`. Later QA builds show `v1.5.0+N`, N commits after it (`git describe`, in the CI).
- **Promoting a tag**: `ref` = `v1.4.0` puts that release's own image back on `:latest` — the rollback path. An older commit works too.
- **QA data**: its own PostgreSQL database and role (`photobook_qa`, selected with `POSTGRES_DB` / `POSTGRES_USER`) in the same PostgreSQL server; the **production photos mounted read-only** (QA can't upload, delete or modify them); its own preview / medium caches; no production Web Push keys (QA generates its own and only ever notifies its own subscribers). Its admin password is printed in the QA pod's log on first start.

## Running locally

```bash
npm ci
# an empty PostgreSQL database; POSTGRES_HOST defaults to "postgres"
export POSTGRES_HOST=localhost POSTGRES_DB=photobook POSTGRES_USER=photobook POSTGRES_PASSWORD=…
PHOTOS_DIR=./photos npm run dev          # http://localhost:3000, from the sources (nodemon)
# or, as in production:
npm run build && (cd dist && node server.js)
```

The admin password is printed in the log on the first start. Each sub-folder of `PHOTOS_DIR` is an album. `scripts/e2e-server.sh` starts a throw-away instance for the end-to-end tests (see *Tests in CI*).

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `POSTGRES_HOST` / `POSTGRES_PORT` / `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | `postgres` / `5432` / `photobook` / `photobook` / — | database |
| `PHOTOS_DIR`, `PREVIEWS_DIR`, `MEDIUM_DIR` | `photos`, `public/previews`, `public/medium` | photo library and derivative caches |
| `APP_ENV` | `production` | `qa` shows the QA banner |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` / `VAPID_SUBJECT` | generated and stored in the database | Web Push keys |
| `NOTIFY_QUIET_MS` / `NOTIFY_MAX_WAIT_MS` | 10 min / 1 h | new-photo notification delays |
| `PLACES_BACKGROUND` | on | `off` stops the background reverse geocoding |

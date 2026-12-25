<img src="assets/icon.svg" width="64" height="64" alt="">

# Placard

**One shared QR code. Point your camera at any physical work. Open its story instantly.**

Placard is an open source companion for art booths, galleries, pop ups and
exhibitions. Place one QR code at the entrance or table. Visitors scan it,
point their phone at any piece, confirm the match, and read the story
behind that work. No app download. No QR sticker on every item.

[![Placard 30-second demo](docs/images/placard-demo-poster.jpg)](docs/images/placard-demo.mp4)

**[▶ Watch the 30-second demo (MP4, with audio)](docs/images/placard-demo.mp4)** · <sub>Music: Sascha Ende, ende.app (CC BY 4.0) · SFX: Kenney.nl (CC0)</sub>

## Why not a QR code on every piece?

Stickers clutter the work, fall off, and need reprinting every time a
catalogue changes. Placard matches the piece itself by sight, so the
physical display stays clean and one sign serves the whole venue.

```text
Visitor scans one QR sign
        |
        v
Phone camera opens in the browser, no install
        |
        v
Visitor points at a piece, Placard shows the top matches
        |
        v
Visitor confirms, story and links open instantly
```

When the top matches are close, Placard asks the visitor to pick instead
of pretending certainty. Knowing when not to match is a feature.

## What you get

- **Visitor flow.** Live camera viewfinder with framing guide, top 3
  match confirmation, story pages with external links, gallery browsing,
  and a file picker fallback when the camera is unavailable.
- **Admin dashboard.** Password protected catalogue management, multiple
  reference images per piece, bulk ZIP or CSV import, and one click
  re-indexing.
- **Make it yours without code.** A Customize tab sets your name,
  exhibition title, logo, theme, wording and features, with a live
  phone preview, plus a printable QR sign generator. See
  [Customising your site](#customising-your-site).
- **Analytics.** Scans, confirmations, corrections, story views and
  link clicks, with time ranges, funnels and top pieces. Privacy light
  by design, see below.
- **Pluggable matching.** Run fully local with no API keys, or use a
  cloud embedding provider with ranked fallbacks, circuit breakers and
  an optional vision model tie breaker for close calls.
- **Boring state.** One SQLite database and an uploads folder. Back up
  `data/` and you have backed up the venue.

Placard was built for a real two day art booth with 31 artworks and ran
live for visitors throughout.

## Customising your site

Placard ships with sensible defaults, then becomes your booth from the
admin **Customize** tab. No code, no redeploy. Changes preview live at
phone width and apply to the public site when you save.

![Customize tab with live phone preview, sample data](docs/images/customize-tab.png)

- **Identity.** Display name, exhibition title, tagline, logo upload,
  artist bio, how-to-use text and links. The name and title also drive
  the browser tab title, social preview metadata and install manifest.
- **Theme.** Three presets (Paper, Gallery, Darkroom) or your own
  background, surface, ink and accent colours, font pairing and corner
  radius. Contrast warnings flag combinations that are hard to read.
- **Labels.** Rename the things your visitors see: artwork, print,
  poster, exhibit. Home intro, scan and browse calls to action, gallery
  title and story chapter labels are all editable.
- **Features.** Turn the gallery, About page, share button and the
  small "Powered by Placard" credit on or off. Disabled pages are
  removed from navigation and routing, not just hidden.
- **QR sign.** Generate the table sign or poster visitors scan first:
  A5 or A4, using your saved identity and theme, as a 300dpi PNG or
  direct print.

![Darkroom preset on the visitor home page, sample data](docs/images/darkroom-home.png)

The full walkthrough, including defaults, resets and current limits,
is in [`docs/customisation.md`](docs/customisation.md).

## Quickstart

Requires Node.js 22+.

```bash
git clone https://github.com/rayjosong/placard.git
cd placard
cp .env.example .env
cp providers.config.example.yaml providers.config.yaml
# Edit .env: set a strong ADMIN_PASSWORD and SESSION_SECRET.
# The server refuses to start in production with the default values.
npm install
npm run build
npm start
```

Open `http://127.0.0.1:3000` for the visitor view and
`http://127.0.0.1:3000/admin` for the dashboard. Data persists in
`./data/`. For development with hot reload, run `npm run dev`.

### Try it with sample data, no API keys

The default `dev-local` provider needs no credentials, so you can verify
the whole stack before choosing a real matching provider.

```bash
npm run sample-bundle   # generates 12 synthetic artworks plus test photos
npm start
```

Then open `/admin`, log in, and upload `sample-bundle.zip` under
**Bulk Import**. Run `npm run benchmark` to score matching against the
simulated booth photos.

## Choosing a matching provider

Set `embedding.provider` in `providers.config.yaml`. No code changes.

| Provider | Cost | Notes |
| --- | --- | --- |
| `dev-local` | Free | Deterministic placeholder for evaluation and tests. Not for real venues. |
| `local-dinov2` | Free | Neural vision model on your own CPU. No keys, no per scan cost, slower under load. |
| `openrouter` | Per scan | Cloud embeddings with ranked fallbacks. The production setup used at the booth. |
| `qwen3-vl` | Per scan | Alibaba DashScope vision embeddings. |
| `jina-clip-v2` | Per scan | Jina AI multimodal embeddings. |
| `doubao-vision` | Per scan | ByteDance Volcengine vision embeddings. |

Cost notes for cloud providers:

- You pay per scan image embedded, plus per catalogue image when you
  import or re-index. A booth catalogue is small, so import cost is
  negligible next to visitor scans.
- Embeddings are cached by image hash, so repeat scans of the same
  photo do not pay twice.
- The optional vision tie breaker only runs on close calls, not every
  scan, and has a short timeout with graceful fallback.
- Scan rate limits in `providers.config.yaml` cap runaway spend.
  Keep them generous: every visitor phone at a venue may share one
  public IP.
- Check your provider's current pricing before an event. Placard does
  not mark up provider costs, you bring your own key.

After changing provider or model, restart and click **Re-index All** in
`/admin`. Reference images are re-embedded from storage, no re-upload
needed. Then re-run `npm run benchmark` to tune
`matching.minConfidence` and `matching.marginThreshold`.

## Deploying for a real venue

Mobile browsers require HTTPS for camera access.

Quick test tunnel:

```bash
cloudflared tunnel --url http://127.0.0.1:3000
```

For a stable URL you can print on the QR sign, create a named
Cloudflare tunnel pointing at the server, or deploy with Docker:

```bash
cp .env.example .env
mkdir -p ./data
cp providers.config.example.yaml ./data/providers.config.yaml
# Edit .env secrets and ./data/providers.config.yaml provider keys.
docker compose up -d --build
```

An example Fly.io configuration is in
[`fly.example.toml`](fly.example.toml). Whatever you choose:

- Set strong `ADMIN_PASSWORD` and `SESSION_SECRET`. Production startup
  refuses the published defaults.
- Keep provider keys in environment variables or the gitignored
  `providers.config.yaml`, never in committed files.
- Set `ANALYTICS_UTC_OFFSET_MINUTES` to your venue timezone so day
  buckets align to local midnight. 480 is Singapore, 0 is UTC.
- Set `TRUST_PROXY=true` when running behind Cloudflare Tunnel, Fly.io,
  or another reverse proxy so client IPs and rate limits apply per
  visitor rather than per proxy.
- Back up `data/` before the event.

## Importing your catalogue

Bulk import takes a ZIP with a `manifest.csv` or `manifest.json` at the
root and an `images/` folder:

```csv
slug,title,story,images,external_url
drifting-above,"Drifting Above","Painted after a quiet Sunday...",images/drifting-above.png,
midnight-sun,"Midnight Sun","This piece explores...",images/midnight-sun.png;images/midnight-sun-card.png,https://example.com/shop/midnight-sun
```

- `title` is required. `slug` is optional and auto-generated.
- `images` takes one or more paths separated by `;`. Extra reference
  images, such as a card crop or a photo of the framed piece in situ,
  improve matching.
- Re-importing an existing `slug` updates it instead of duplicating.

## Privacy

Placard is built to learn which pieces attract attention, not who the
visitors are.

- Sessions are a random per tab id in `sessionStorage`.
- No IP addresses stored, no fingerprinting, no scan images kept, no
  free text collected. Event properties are allowlisted server side.
- Admin activity is excluded from analytics.
- Scan photos are sent to your configured embedding provider for
  matching. With `local-dinov2` they never leave your server.
- Analytics writes never block or fail the visitor flow.

## Architecture

Single server TypeScript app: Hono API and SQLite on the server, Vite
and React mobile web client for visitors and admins. Matching is cosine
similarity over an in memory vector index with per artwork max pooling
and isolated namespaces per embedding model. Details in
[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Hosted setup and support

Placard is open source and free to self host. If you would rather not
run servers before an event, a small number of hosted pilot slots
open in January 2027 for booths, galleries and exhibitions. A pilot includes hosted setup,
catalogue import, QR signage, analytics and support during the run of
your event, and it starts with a short conversation about your venue
and catalogue before anything is agreed or charged.

To start, open a
[hosted pilot issue](https://github.com/rayjosong/placard/issues/new?template=pilot.md)
with your event dates and catalogue size. The maintainer replies there
to arrange the conversation.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through
[SECURITY.md](SECURITY.md), not public issues.

## Support

If Placard helped your booth, you can support its development:
https://buymeacoffee.com/crimpkey

## Licence

Placard is licensed under the GNU Affero General Public License v3.0
only (AGPL-3.0-only). See [LICENSE](LICENSE). If AGPL terms do not work
for your organisation, a commercial licence is available from the
maintainer.

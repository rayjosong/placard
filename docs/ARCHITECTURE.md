# Placard architecture

Placard is a single server TypeScript app: a Hono API and SQLite database
on the server, a Vite and React mobile web client for visitors and admins.

```text
Visitor phone
  scan booth QR, load web client over HTTPS
  live camera, crop to guide box, resize to a small JPEG
        |
        v
Placard server (Node 22, Hono)
  embedding pipeline: ranked providers, concurrency pools,
  circuit breakers, cache, optional vision tie breaker
  vector index: in memory cosine similarity, per artwork max pooling,
  isolated namespaces per embedding model
  SQLite: artworks, series, reference images, events, scan logs
  uploads on local disk under DATA_DIR
```

Design choices that matter:

- One shared QR code per venue. Matching is visual, so individual pieces
  need no stickers, labels or app downloads.
- Low confidence is a first class outcome. When the top matches are close,
  visitors pick from candidates instead of the system pretending certainty.
- Providers are pluggable. `dev-local` needs no keys for evaluation,
  `local-dinov2` runs on CPU, and cloud providers can be ranked with
  fallbacks. Switching provider means reindexing, not rewriting.
- Analytics are privacy light: random per tab session ids, allowlisted
  event properties, no IP addresses, no stored scan images.
- State is deliberately boring: one SQLite file plus an uploads folder.
  Back up `data/` and you have backed up the venue.

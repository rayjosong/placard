# Customising your Placard site

Everything a visitor sees that is about *you* rather than the catalogue
is set in the admin **Customize** tab. You do not need to edit code or
redeploy. Draft changes show in the live phone preview first; the
public site changes only when you press **Save changes**.

![Customize tab with live phone preview, sample data](images/customize-tab.png)

## Identity

- **Display name and exhibition title** appear on the home page and
  About page, and also drive the browser tab title, social preview
  (Open Graph) metadata and the install manifest, so shared links and
  home-screen installs carry your name, not Placard's.
- **Tagline** is the short line under your name on the home page and
  About page, and is used as the meta and social preview (Open Graph)
  description (falling back to the artist bio when empty).
- **Logo** (PNG, JPG or WebP, up to 2 MB) shows on the About page, the
  QR sign and as the site favicon. Logo changes apply immediately;
  everything else waits for Save.
- **Artist bio, how-to-use text and links** fill the About page and the
  how-to-use slide in the story deck. Links must be `http://` or
  `https://` URLs.

## Theme

Start from a preset, then adjust:

- **Paper** — warm paper ground, vermilion accent. The default.
- **Gallery** — white walls, black ink.
- **Darkroom** — dark ground, ochre accent, for evening or
  photography-led shows.

![Darkroom preset on the visitor home page, sample data](images/darkroom-home.png)

You can override the background, surface, ink (text) and accent
colours, pick a font pairing, and set corner radius. Editing a colour
away from a preset switches the theme to Custom; picking a preset
again refills its colours. If a combination is hard to read, Placard
shows a contrast warning before you save. Warnings do not block saving,
but visitors in bright venue light will thank you for heeding them.

The theme applies from the first paint: the server renders your
colours and fonts into the page, so there is no flash of the default
look, and the manifest and browser chrome colour follow your theme.

## Labels

Rename the vocabulary to match your venue. Item name singular and
plural (artwork/artworks, print/prints, poster/posters, exhibit/
exhibits), home header note and intro, scan and browse calls to
action, gallery title, and the story and series chapter labels are all
editable. Until you rename the item, the gallery count keeps the
original "piece/pieces" wording.

## Features

- **Gallery** — the browse-all page and buttons linking to it.
- **About page** — the public About page and links to it.
- **Share button** — the share control on story pages.
- **Placard credit** — the small "Powered by Placard" line. On by
  default; turn it off if your venue needs a clean page.

Turning a feature off removes its controls and disables its route.
Visitors following an old link get the not-found page, not a hidden
page that still works.

## QR sign

The Customize tab ends with the sign generator: the one printed QR
code your visitors scan to start.

![QR sign generator, sample data](images/qr-sign.png)

- Set the public URL visitors should land on (your stable venue URL,
  not a temporary tunnel).
- Choose **A5 table sign** or **A4 poster**. The sign uses your saved
  identity, labels and theme, so save customisation changes first.
- Download a 300dpi PNG for a print shop, or print directly from the
  browser.
- Print one and test-scan it at arm's length under venue lighting
  before printing the run.

## Defaults and resets

A fresh install reproduces the original Placard look and wording
exactly, apart from the tab title following your identity once set and
the credit line described above. Each Customize section has **Reset to
defaults**; resetting Identity keeps your uploaded logo. Existing
About settings from older versions are migrated automatically and keep
working.

## Current limits

Honest edges of the current release:

- One exhibition per install, one admin password. Running two booths
  means two installs.
- Each item has one story text, one external link and optional
  timelapse/reference media. Richer content blocks are planned, not
  shipped.
- No custom CSS or plugins. If the presets and colour fields cannot
  express your look, open an issue describing the venue.
- Site config export/import exists (Customize tab, JSON; logo must be
  re-uploaded after import). Catalogue and full-site export do not
  yet. Back up the `data/` folder to move or restore a venue.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FONT_PAIRS, type SiteConfig } from "../../siteConfig";
import "./qrSign.css";

/**
 * QR Sign section (Placard P0, issue 5). Standalone: the coordinator mounts
 * it in the Customize tab with the saved config.
 *
 * Copy decision: labels.scanCta is the headline instruction under the QR
 * (it is the action, readable at distance); labels.homeIntro is the smaller
 * supporting line beneath it. The URL itself is printed in mono below that
 * for anyone who would rather type it.
 *
 * Print approach: on beforeprint (Print button or Ctrl/Cmd+P) the sign sheet
 * is cloned into a `.qr-sign-print-root` appended to <body>. Print CSS hides
 * every other body child and sizes the clone to the exact sheet in mm with a
 * named @page per layout, so the result is one clean page with no admin
 * chrome regardless of where the section is mounted. The clone is removed
 * on afterprint.
 *
 * The qrcode library is loaded with a dynamic import so it only enters the
 * admin bundle when this section is actually used.
 */

type Layout = "a5" | "a4";

const LAYOUTS: Record<
  Layout,
  { label: string; detail: string; widthMm: number; heightMm: number; pxW: number; pxH: number }
> = {
  // 300 dpi: mm / 25.4 * 300, rounded.
  a5: { label: "Table sign", detail: "A5 · 148 × 210 mm", widthMm: 148, heightMm: 210, pxW: 1748, pxH: 2480 },
  a4: { label: "Poster", detail: "A4 · 210 × 297 mm", widthMm: 210, heightMm: 297, pxW: 2480, pxH: 3508 },
};

const QR_DARK = "#1c1917";
const QR_LIGHT = "#ffffff";

type QrCodeModule = {
  toDataURL: (
    text: string,
    options: Record<string, unknown>
  ) => Promise<string>;
  create: (
    text: string,
    options: Record<string, unknown>
  ) => { modules: { size: number; data: ArrayLike<number> } };
};

async function loadQrCode(): Promise<QrCodeModule> {
  const mod = (await import("qrcode")) as unknown as {
    default?: QrCodeModule;
  } & QrCodeModule;
  return mod.default ?? mod;
}

function validateUrl(raw: string): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, message: "Enter the public URL visitors should land on." };
  if (trimmed.length > 2048) {
    return { ok: false, message: "That URL is too long for a printed sign. Use the short public address instead." };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: "That is not a valid URL. Include https://, for example https://your-site.example." };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "The URL must start with http:// or https://." };
  }
  if (!parsed.hostname) {
    return { ok: false, message: "The URL needs a host name, for example https://your-site.example." };
  }
  if (parsed.username || parsed.password) {
    // The printed fallback hides userinfo (host only), so a
    // credentialed URL would leak the password to every scanner
    // while looking clean on the sign.
    return { ok: false, message: "Remove the username and password from the URL. Anyone who scans the sign could read them." };
  }
  return { ok: true, url: parsed.toString() };
}

function displayUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    // Include query/fragment so the typed fallback lands where the
    // QR code does.
    return `${parsed.host}${path}${parsed.search}${parsed.hash}`;
  } catch {
    return url;
  }
}

export default function QrSign({ config }: { config: SiteConfig }) {
  const [urlInput, setUrlInput] = useState(() =>
    typeof window !== "undefined" ? window.location.origin : ""
  );
  const [layout, setLayout] = useState<Layout>("a5");
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [qrError, setQrError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const sheetRef = useRef<HTMLDivElement>(null);

  const validation = useMemo(() => validateUrl(urlInput), [urlInput]);
  const validUrl = validation.ok ? validation.url : null;

  // Generate the preview QR (debounced) whenever the URL becomes valid.
  useEffect(() => {
    if (!validUrl) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      loadQrCode()
        .then((QRCode) =>
          QRCode.toDataURL(validUrl, {
            errorCorrectionLevel: "Q",
            margin: 2,
            width: 1024,
            color: { dark: QR_DARK, light: QR_LIGHT },
          })
        )
        .then((dataUrl) => {
          if (!cancelled) {
            setQrDataUrl(dataUrl);
            setQrError(null);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setQrDataUrl(null);
            setQrError("Could not generate a QR code for that URL. It may be too long.");
          }
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [validUrl]);

  // Print clone: created on beforeprint so both the Print button and the
  // browser's own print command produce the clean sheet.
  useEffect(() => {
    const prepare = () => {
      document.querySelector(".qr-sign-print-root")?.remove();
      const sheet = sheetRef.current;
      if (!sheet) return;
      const root = document.createElement("div");
      root.className = `qr-sign-print-root qr-sign-print-root--${layout}`;
      root.appendChild(sheet.cloneNode(true));
      document.body.appendChild(root);
    };
    const cleanup = () => {
      document.querySelector(".qr-sign-print-root")?.remove();
    };
    window.addEventListener("beforeprint", prepare);
    window.addEventListener("afterprint", cleanup);
    return () => {
      window.removeEventListener("beforeprint", prepare);
      window.removeEventListener("afterprint", cleanup);
      cleanup();
    };
  }, [layout]);

  const handlePrint = useCallback(() => {
    if (!validUrl) return;
    window.print();
  }, [validUrl]);

  const handleDownload = useCallback(async () => {
    if (!validUrl || downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      const blob = await renderSignPng(config, layout, validUrl);
      const objectUrl = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = objectUrl;
      anchor.download = `placard-sign-${layout}.png`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
    } catch {
      setDownloadError("The PNG could not be created in this browser. Try Print, then Save as PDF instead.");
    } finally {
      setDownloading(false);
    }
  }, [config, layout, validUrl, downloading]);

  const { identity, labels, features, theme } = config;
  const fonts = FONT_PAIRS[theme.fontPair];
  const sheetStyle = {
    "--qr-sign-bg": theme.colors.background,
    "--qr-sign-surface": theme.colors.surface,
    "--qr-sign-ink": theme.colors.ink,
    "--qr-sign-accent": theme.colors.accent,
    "--qr-sign-font-sans": fonts.sans,
    "--qr-sign-font-serif": fonts.serif,
    "--qr-sign-font-mono": fonts.mono,
  } as React.CSSProperties;

  const actionsDisabled = !validUrl || Boolean(qrError);

  return (
    <section className="qr-sign" aria-labelledby="qr-sign-heading">
      <header className="qr-sign-header">
        <h3 id="qr-sign-heading">QR sign</h3>
        <p>
          One printed sign for the table or wall. Visitors scan it and land on
          your site. It uses your saved name, labels and theme colours.
        </p>
      </header>

      <div className="qr-sign-controls">
        <div className="qr-sign-field">
          <label htmlFor="qr-sign-url">Public URL</label>
          <input
            id="qr-sign-url"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            value={urlInput}
            onChange={(event) => setUrlInput(event.target.value)}
            aria-invalid={!validation.ok}
            aria-describedby={!validation.ok ? "qr-sign-url-error" : "qr-sign-url-hint"}
            placeholder="https://your-site.example"
          />
          {!validation.ok ? (
            <p id="qr-sign-url-error" className="qr-sign-error" role="alert">
              {validation.message}
            </p>
          ) : (
            <p id="qr-sign-url-hint" className="qr-sign-hint">
              Prefilled with this site's address. Change it if visitors reach
              you through a custom domain.
            </p>
          )}
        </div>

        <div className="qr-sign-field">
          <span className="qr-sign-field-label" id="qr-sign-layout-label">
            Layout
          </span>
          <div className="qr-sign-layouts" role="radiogroup" aria-labelledby="qr-sign-layout-label">
            {(Object.keys(LAYOUTS) as Layout[]).map((key) => (
              <button
                key={key}
                type="button"
                role="radio"
                aria-checked={layout === key}
                className={`qr-sign-layout${layout === key ? " is-selected" : ""}`}
                onClick={() => setLayout(key)}
              >
                <span className="qr-sign-layout-name">{LAYOUTS[key].label}</span>
                <span className="qr-sign-layout-detail">{LAYOUTS[key].detail}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="qr-sign-actions">
          <button
            type="button"
            className="qr-sign-btn qr-sign-btn-primary"
            onClick={handleDownload}
            disabled={actionsDisabled || downloading}
          >
            {downloading ? "Preparing PNG…" : `Download PNG (${layout.toUpperCase()}, 300 dpi)`}
          </button>
          <button
            type="button"
            className="qr-sign-btn"
            onClick={handlePrint}
            disabled={actionsDisabled}
          >
            Print
          </button>
        </div>
        {qrError ? (
          <p className="qr-sign-error" role="alert">
            {qrError}
          </p>
        ) : null}
        {downloadError ? (
          <p className="qr-sign-error" role="alert">
            {downloadError}
          </p>
        ) : null}
      </div>

      <div className={`qr-sign-preview qr-sign-preview--${layout}`}>
        <div
          ref={sheetRef}
          className="qr-sign-sheet qr-sign-print-area"
          style={sheetStyle}
          data-layout={layout}
          aria-label={`${LAYOUTS[layout].label} preview, ${LAYOUTS[layout].detail}`}
        >
          <div className="qr-sign-sheet-top">
            <span className="qr-sign-sheet-rule" aria-hidden="true" />
            {identity.logoUrl ? (
              <img className="qr-sign-sheet-logo" src={identity.logoUrl} alt={identity.displayName} />
            ) : (
              <p className="qr-sign-sheet-name">{identity.displayName}</p>
            )}
            {identity.exhibitionTitle ? (
              <p className="qr-sign-sheet-title">{identity.exhibitionTitle}</p>
            ) : null}
          </div>

          <div className="qr-sign-sheet-qr">
            {qrDataUrl ? (
              <img src={qrDataUrl} alt={`QR code linking to ${validUrl ?? urlInput}`} />
            ) : (
              <p className="qr-sign-sheet-qr-empty">
                {validUrl ? "Generating QR code…" : "Enter a valid URL to generate the QR code."}
              </p>
            )}
          </div>

          <div className="qr-sign-sheet-bottom">
            <p className="qr-sign-sheet-cta">{labels.scanCta}</p>
            {labels.homeIntro ? <p className="qr-sign-sheet-intro">{labels.homeIntro}</p> : null}
            {validUrl ? <p className="qr-sign-sheet-url">{displayUrl(validUrl)}</p> : null}
          </div>

          {features.placardCredit ? (
            <p className="qr-sign-sheet-credit">Powered by Placard</p>
          ) : null}
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* PNG rendering at 300 dpi                                            */
/*                                                                     */
/* The design is laid out in a 148 × 210 unit space (A5 millimetres);  */
/* A4 is the same proportions scaled up, so one layout serves both.    */
/* QR modules are drawn as rects from the library's module matrix, so  */
/* they stay perfectly crisp at print resolution.                      */
/* ------------------------------------------------------------------ */

function loadLogo(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

function wrapLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number,
  maxLines: number
): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const candidate = line ? `${line} ${word}` : word;
    if (ctx.measureText(candidate).width <= maxWidth || !line) {
      line = candidate;
    } else {
      lines.push(line);
      line = word;
      if (lines.length === maxLines) break;
    }
  }
  if (line && lines.length < maxLines) lines.push(line);
  if (lines.length === maxLines && words.join(" ") !== lines.join(" ")) {
    lines[maxLines - 1] = `${lines[maxLines - 1].replace(/…?$/, "")}…`;
  }
  return lines;
}

function fitFontSize(
  ctx: CanvasRenderingContext2D,
  text: string,
  weight: string,
  family: string,
  startSize: number,
  maxWidth: number,
  minSize: number
): number {
  let size = startSize;
  while (size > minSize) {
    ctx.font = `${weight} ${size}px ${family}`;
    if (ctx.measureText(text).width <= maxWidth) break;
    size -= 2;
  }
  return size;
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

async function renderSignPng(
  config: SiteConfig,
  layout: Layout,
  url: string
): Promise<Blob> {
  const spec = LAYOUTS[layout];
  const canvas = document.createElement("canvas");
  canvas.width = spec.pxW;
  canvas.height = spec.pxH;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas is not available");

  const { identity, labels, features, theme } = config;
  const fonts = FONT_PAIRS[theme.fontPair];
  // Design units: 148 wide × 210 tall for both layouts.
  const u = spec.pxW / 148;
  const cx = spec.pxW / 2;
  const margin = 14 * u;
  const contentW = spec.pxW - margin * 2;

  ctx.fillStyle = theme.colors.background;
  ctx.fillRect(0, 0, spec.pxW, spec.pxH);
  ctx.textAlign = "center";
  ctx.textBaseline = "top";

  let y = 15 * u;

  // Accent rule.
  ctx.fillStyle = theme.colors.accent;
  ctx.fillRect(cx - 9 * u, y, 18 * u, 1.1 * u);
  y += 6 * u;

  // Logo, or display name in serif. A logo that fails to load (offline,
  // cross-origin without CORS) falls back to the name so the sign is
  // never blank at the top.
  const logo = identity.logoUrl ? await loadLogo(identity.logoUrl) : null;
  if (logo && logo.naturalWidth > 0) {
    const maxW = 72 * u;
    const maxH = 24 * u;
    const scale = Math.min(maxW / logo.naturalWidth, maxH / logo.naturalHeight);
    const w = logo.naturalWidth * scale;
    const h = logo.naturalHeight * scale;
    ctx.drawImage(logo, cx - w / 2, y, w, h);
    y += h + 4 * u;
  } else {
    const size = fitFontSize(ctx, identity.displayName, "500", fonts.serif, 11 * u, contentW, 6 * u);
    ctx.font = `500 ${size}px ${fonts.serif}`;
    ctx.fillStyle = theme.colors.ink;
    ctx.fillText(identity.displayName, cx, y);
    y += size * 1.25 + 2.5 * u;
  }

  // Exhibition title, quiet small caps.
  if (identity.exhibitionTitle) {
    const title = identity.exhibitionTitle.toUpperCase();
    const size = fitFontSize(ctx, title, "600", fonts.sans, 4.4 * u, contentW, 3 * u);
    ctx.font = `600 ${size}px ${fonts.sans}`;
    ctx.fillStyle = theme.colors.accent;
    try {
      (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${0.55 * u}px`;
    } catch {
      /* letterSpacing is a progressive enhancement */
    }
    ctx.fillText(title, cx, y);
    try {
      (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = "0px";
    } catch {
      /* ignore */
    }
    y += size * 1.5 + 5 * u;
  } else {
    y += 5 * u;
  }

  // QR card: white regardless of theme, near-black modules, quiet zone of
  // 4 modules inside the card plus card padding.
  const QRCode = await loadQrCode();
  const qr = QRCode.create(url, { errorCorrectionLevel: "Q" });
  const moduleCount = qr.modules.size;
  const quiet = 4;
  const cardSize = 100 * u;
  const cardX = cx - cardSize / 2;
  const cardY = y;
  ctx.fillStyle = QR_LIGHT;
  roundedRectPath(ctx, cardX, cardY, cardSize, cardSize, 2.5 * u);
  ctx.fill();
  ctx.strokeStyle = theme.colors.ink;
  ctx.globalAlpha = 0.16;
  ctx.lineWidth = Math.max(1, 0.25 * u);
  ctx.stroke();
  ctx.globalAlpha = 1;

  const qrArea = cardSize - 8 * u;
  const cell = qrArea / (moduleCount + quiet * 2);
  const qrOriginX = cx - qrArea / 2 + quiet * cell;
  const qrOriginY = cardY + 4 * u + quiet * cell;
  ctx.fillStyle = QR_DARK;
  for (let row = 0; row < moduleCount; row += 1) {
    for (let col = 0; col < moduleCount; col += 1) {
      if (qr.modules.data[row * moduleCount + col]) {
        // Slight overdraw avoids hairline seams between modules in print.
        ctx.fillRect(qrOriginX + col * cell, qrOriginY + row * cell, cell + 0.5, cell + 0.5);
      }
    }
  }
  y = cardY + cardSize + 8 * u;

  // Scan instruction headline.
  ctx.fillStyle = theme.colors.ink;
  let ctaSize = 8.6 * u;
  ctx.font = `700 ${ctaSize}px ${fonts.sans}`;
  let ctaLines = wrapLines(ctx, labels.scanCta, contentW, 2);
  while (ctaLines.length > 1 && ctaSize > 6 * u && ctx.measureText(labels.scanCta).width > contentW * 1.15) {
    ctaSize -= 0.4 * u;
    ctx.font = `700 ${ctaSize}px ${fonts.sans}`;
    ctaLines = wrapLines(ctx, labels.scanCta, contentW, 2);
  }
  for (const line of ctaLines) {
    ctx.fillText(line, cx, y);
    y += ctaSize * 1.18;
  }
  y += 2.5 * u;

  // Supporting intro.
  if (labels.homeIntro) {
    const size = 4.7 * u;
    ctx.font = `400 ${size}px ${fonts.sans}`;
    ctx.fillStyle = theme.colors.ink;
    ctx.globalAlpha = 0.78;
    for (const line of wrapLines(ctx, labels.homeIntro, contentW - 8 * u, 3)) {
      ctx.fillText(line, cx, y);
      y += size * 1.4;
    }
    ctx.globalAlpha = 1;
    y += 2 * u;
  }

  // Typed fallback URL.
  const urlSize = fitFontSize(ctx, displayUrl(url), "500", fonts.mono, 4 * u, contentW, 2.8 * u);
  ctx.font = `500 ${urlSize}px ${fonts.mono}`;
  ctx.fillStyle = theme.colors.accent;
  ctx.fillText(displayUrl(url), cx, y);

  // Credit pinned to the foot of the sheet.
  if (features.placardCredit) {
    const size = 3.3 * u;
    ctx.font = `500 ${size}px ${fonts.sans}`;
    ctx.fillStyle = theme.colors.ink;
    ctx.globalAlpha = 0.6;
    try {
      (ctx as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${0.4 * u}px`;
    } catch {
      /* ignore */
    }
    ctx.fillText("POWERED BY PLACARD", cx, spec.pxH - 12 * u);
    ctx.globalAlpha = 1;
  }

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("PNG encoding failed"));
    }, "image/png");
  });
}

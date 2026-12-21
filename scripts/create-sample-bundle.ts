import fs from "node:fs/promises";
import path from "node:path";
import AdmZip from "adm-zip";
import sharp from "sharp";

interface CliOptions {
  outZip: string;
  outQueries: string;
  variants: number;
  help: boolean;
}

interface ArtworkSpec {
  slug: string;
  title: string;
  story: string;
  externalUrl?: string;
  hasCardPair: boolean;
  renderSvg: (width: number, height: number, isCard: boolean) => string;
}

interface QueryVariant {
  label: string;
  angleDeg: number;
  brightness: number;
  saturation: number;
  cropFraction: number;
  cropOffsetX: number;
  cropOffsetY: number;
  glareOpacity: number;
  glareAngle: number;
  tableBg: string;
  jpegQuality: number;
}

const QUERY_VARIANTS: QueryVariant[] = [
  {
    label: "straight-glare",
    angleDeg: -1.8,
    brightness: 1.06,
    saturation: 0.96,
    cropFraction: 0.95,
    cropOffsetX: 0.01,
    cropOffsetY: -0.01,
    glareOpacity: 0.22,
    glareAngle: 28,
    tableBg: "#d9d4cb",
    jpegQuality: 82,
  },
  {
    label: "tilted-warm",
    angleDeg: 3.6,
    brightness: 0.94,
    saturation: 1.05,
    cropFraction: 0.92,
    cropOffsetX: -0.015,
    cropOffsetY: 0.015,
    glareOpacity: 0.14,
    glareAngle: -35,
    tableBg: "#2b2826",
    jpegQuality: 78,
  },
  {
    label: "sleeve-angle",
    angleDeg: -4.2,
    brightness: 1.1,
    saturation: 0.92,
    cropFraction: 0.96,
    cropOffsetX: 0.0,
    cropOffsetY: 0.01,
    glareOpacity: 0.3,
    glareAngle: 42,
    tableBg: "#e6e2da",
    jpegQuality: 80,
  },
];

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    outZip: path.resolve("sample-bundle.zip"),
    outQueries: path.resolve("bench-queries"),
    variants: 3,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--out-zip" && argv[i + 1]) {
      opts.outZip = path.resolve(argv[++i]);
    } else if (arg.startsWith("--out-zip=")) {
      opts.outZip = path.resolve(arg.slice("--out-zip=".length));
    } else if (arg === "--out-queries" && argv[i + 1]) {
      opts.outQueries = path.resolve(argv[++i]);
    } else if (arg.startsWith("--out-queries=")) {
      opts.outQueries = path.resolve(arg.slice("--out-queries=".length));
    } else if (arg === "--variants" && argv[i + 1]) {
      const parsed = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > QUERY_VARIANTS.length) {
        throw new Error(`--variants must be between 1 and ${QUERY_VARIANTS.length}`);
      }
      opts.variants = parsed;
    } else if (arg.startsWith("--variants=")) {
      const parsed = Number.parseInt(arg.slice("--variants=".length), 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > QUERY_VARIANTS.length) {
        throw new Error(`--variants must be between 1 and ${QUERY_VARIANTS.length}`);
      }
      opts.variants = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return opts;
}

function printHelp(): void {
  console.log(`Usage: npm run sample-bundle -- [options]

Generates a synthetic 12-artwork test bundle (including visually similar
blue-sky/cloud pieces, dark glowing geometric/sunburst works, and square +
60x96 vertical card pairs) plus simulated phone camera query photos.

Options:
  --out-zip <path>       Output ZIP path (default: ./sample-bundle.zip)
  --out-queries <dir>    Output query photos dir (default: ./bench-queries)
  --variants <1..3>      Query shots per artwork (default: 3)
  -h, --help             Show this help message
`);
}

function csvEscape(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

function wrapCardFrame(width: number, height: number, isCard: boolean, inner: string, borderColor = "#f7f3eb"): string {
  const frame = isCard
    ? `<rect x="14" y="14" width="${width - 28}" height="${height - 28}" rx="18" fill="none" stroke="${borderColor}" stroke-opacity="0.72" stroke-width="6"/>`
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
${inner}
${frame}
</svg>`;
}

/**
 * Shared blue-sky + cloud backdrop so the 4 sky pieces intentionally share
 * palette and cloud textures as a hard-negative matching benchmark.
 */
function skyBackdrop(w: number, h: number, idPrefix: string): string {
  const cx = w / 2;
  const cy = h / 2;
  return `
  <defs>
    <linearGradient id="${idPrefix}-sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#3c91d8"/>
      <stop offset="55%" stop-color="#7ec4f2"/>
      <stop offset="100%" stop-color="#d6effd"/>
    </linearGradient>
    <linearGradient id="${idPrefix}-cloud" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.96"/>
      <stop offset="100%" stop-color="#dceefa" stop-opacity="0.9"/>
    </linearGradient>
  </defs>
  <rect width="${w}" height="${h}" fill="url(#${idPrefix}-sky)"/>
  <g fill="url(#${idPrefix}-cloud)">
    <ellipse cx="${cx * 0.36}" cy="${h * 0.78}" rx="${w * 0.28}" ry="${h * 0.08}"/>
    <circle cx="${cx * 0.24}" cy="${h * 0.74}" r="${w * 0.11}"/>
    <circle cx="${cx * 0.42}" cy="${h * 0.71}" r="${w * 0.13}"/>
    <ellipse cx="${w * 0.76}" cy="${h * 0.83}" rx="${w * 0.3}" ry="${h * 0.09}"/>
    <circle cx="${w * 0.66}" cy="${h * 0.78}" r="${w * 0.12}"/>
    <circle cx="${w * 0.84}" cy="${h * 0.79}" r="${w * 0.1}"/>
    <ellipse cx="${w * 0.22}" cy="${h * 0.22}" rx="${w * 0.17}" ry="${h * 0.045}" opacity="0.72"/>
    <circle cx="${w * 0.18}" cy="${h * 0.2}" r="${w * 0.065}" opacity="0.72"/>
    <ellipse cx="${w * 0.8}" cy="${h * 0.28}" rx="${w * 0.16}" ry="${h * 0.04}" opacity="0.68"/>
  </g>`;
}

const ARTWORKS: ArtworkSpec[] = [
  // --- 4 Visually Similar Blue-Sky / Cloud Pieces ---
  {
    slug: "drifting-above",
    title: "Drifting Above",
    story:
      "Painted after a quiet Sunday train ride when a single striped balloon drifted over the river.\n\nI wanted the sky to feel huge and unhurried, with warm red-gold panels anchoring all that pale morning air.",
    externalUrl: "https://example.com/art/drifting-above",
    hasCardPair: true,
    renderSvg: (w, h, isCard) => {
      const cx = w * 0.52;
      const cy = h * 0.42;
      const r = Math.min(w, h) * 0.2;
      return wrapCardFrame(
        w,
        h,
        isCard,
        `${skyBackdrop(w, h, "balloon")}
        <g transform="translate(${cx}, ${cy})">
          <ellipse cx="0" cy="0" rx="${r}" ry="${r * 1.18}" fill="#e24a3b"/>
          <path d="M 0 ${-r * 1.18} C ${r * 0.55} ${-r * 0.9}, ${r * 0.55} ${r * 0.8}, 0 ${r * 1.18} C ${-r * 0.55} ${r * 0.8}, ${-r * 0.55} ${-r * 0.9}, 0 ${-r * 1.18} Z" fill="#f7b733"/>
          <path d="M 0 ${-r * 1.18} C ${r * 0.22} ${-r * 0.85}, ${r * 0.22} ${r * 0.82}, 0 ${r * 1.18} C ${-r * 0.22} ${r * 0.82}, ${-r * 0.22} ${-r * 0.85}, 0 ${-r * 1.18} Z" fill="#fff3d1"/>
          <line x1="${-r * 0.24}" y1="${r * 1.12}" x2="${-r * 0.14}" y2="${r * 1.48}" stroke="#5b3a29" stroke-width="4"/>
          <line x1="${r * 0.24}" y1="${r * 1.12}" x2="${r * 0.14}" y2="${r * 1.48}" stroke="#5b3a29" stroke-width="4"/>
          <rect x="${-r * 0.22}" y="${r * 1.46}" width="${r * 0.44}" height="${r * 0.3}" rx="6" fill="#7d4e2d"/>
        </g>`,
      );
    },
  },
  {
    slug: "paper-wings",
    title: "Paper Wings",
    story:
      "A nod to every notebook margin doodle from school days.\n\nFolded out of crisp sketchpad paper and launched straight into an afternoon cumulus front.",
    hasCardPair: true,
    renderSvg: (w, h, isCard) => {
      const cx = w * 0.54;
      const cy = h * 0.43;
      const s = Math.min(w, h) * 0.25;
      return wrapCardFrame(
        w,
        h,
        isCard,
        `${skyBackdrop(w, h, "plane")}
        <path d="M ${w * 0.12} ${h * 0.64} Q ${w * 0.28} ${h * 0.58}, ${cx - s * 0.7} ${cy + s * 0.2}" fill="none" stroke="#ffffff" stroke-width="5" stroke-dasharray="14 12" stroke-linecap="round" opacity="0.85"/>
        <g transform="translate(${cx}, ${cy}) rotate(-18)">
          <polygon points="${s},0 ${-s},${-s * 0.55} ${-s * 0.45},0" fill="#ffffff"/>
          <polygon points="${s},0 ${-s * 0.45},0 ${-s * 0.7},${s * 0.5}" fill="#d0e5f5"/>
          <polygon points="${-s * 0.45},0 ${-s * 0.7},${s * 0.5} ${-s * 0.18},${s * 0.18}" fill="#9abed9"/>
          <line x1="${s}" y1="0" x2="${-s * 0.45}" y2="0" stroke="#7aa6c7" stroke-width="3"/>
        </g>`,
      );
    },
  },
  {
    slug: "daydream-crescent",
    title: "Daydream Crescent",
    story:
      "Sometimes the moon stays visible well past noon, faint as chalk on blue wash.\n\nI drew this piece to capture that half-awake moment between afternoon and dusk.",
    hasCardPair: false,
    renderSvg: (w, h, isCard) => {
      const cx = w * 0.5;
      const cy = h * 0.41;
      const r = Math.min(w, h) * 0.21;
      return wrapCardFrame(
        w,
        h,
        isCard,
        `${skyBackdrop(w, h, "moon")}
        <defs>
          <mask id="moon-cut">
            <rect width="${w}" height="${h}" fill="white"/>
            <circle cx="${cx + r * 0.42}" cy="${cy - r * 0.18}" r="${r * 0.88}" fill="black"/>
          </mask>
        </defs>
        <circle cx="${cx}" cy="${cy}" r="${r}" fill="#fff7d6" mask="url(#moon-cut)"/>
        <g fill="#fff9e6" opacity="0.92">
          <polygon points="${cx + r * 0.85},${cy - r * 0.65} ${cx + r * 0.92},${cy - r * 0.45} ${cx + r * 1.12},${cy - r * 0.38} ${cx + r * 0.92},${cy - r * 0.31} ${cx + r * 0.85},${cy - r * 0.11} ${cx + r * 0.78},${cy - r * 0.31} ${cx + r * 0.58},${cy - r * 0.38} ${cx + r * 0.78},${cy - r * 0.45}"/>
          <circle cx="${cx - r * 1.15}" cy="${cy - r * 0.5}" r="7"/>
          <circle cx="${cx + r * 0.35}" cy="${cy + r * 0.95}" r="5"/>
        </g>`,
      );
    },
  },
  {
    slug: "flock-north",
    title: "Flock North",
    story:
      "Drawn from memory after watching migrating swifts cut across high coastal clouds.\n\nFive silhouettes are enough to give the whole sky a sense of direction.",
    hasCardPair: false,
    renderSvg: (w, h, isCard) => {
      const cx = w * 0.5;
      const cy = h * 0.42;
      const u = Math.min(w, h) * 0.09;
      const bird = (bx: number, by: number, scale: number) =>
        `<path d="M ${bx - u * scale} ${by + u * 0.35 * scale} Q ${bx - u * 0.45 * scale} ${by - u * 0.45 * scale}, ${bx} ${by} Q ${bx + u * 0.45 * scale} ${by - u * 0.45 * scale}, ${bx + u * scale} ${by + u * 0.35 * scale}" fill="none" stroke="#1c3554" stroke-width="${Math.max(4, 7 * scale)}" stroke-linecap="round"/>`;
      return wrapCardFrame(
        w,
        h,
        isCard,
        `${skyBackdrop(w, h, "birds")}
        ${bird(cx, cy - u * 0.8, 1.35)}
        ${bird(cx - u * 1.65, cy + u * 0.1, 1.1)}
        ${bird(cx + u * 1.55, cy + u * 0.25, 1.05)}
        ${bird(cx - u * 2.9, cy + u * 1.05, 0.85)}
        ${bird(cx + u * 2.75, cy + u * 1.15, 0.8)}`,
      );
    },
  },

  // --- 3 Dark Glowing Geometric / Sunburst Pieces ---
  {
    slug: "midnight-sun",
    title: "Midnight Sun",
    story:
      "This piece explores quiet warmth inside the darkest hour of the night.\n\nBuilt in Procreate using layered additive glow brushes and compass-locked radial rays.",
    externalUrl: "https://example.com/art/midnight-sun",
    hasCardPair: true,
    renderSvg: (w, h, isCard) => {
      const cx = w / 2;
      const cy = h / 2;
      const r = Math.min(w, h) * 0.32;
      const rays = Array.from({ length: 16 }, (_, idx) => {
        const angle = (idx * 360) / 16;
        const len = idx % 2 === 0 ? r * 1.25 : r * 0.9;
        return `<line x1="${cx}" y1="${cy}" x2="${cx}" y2="${cy - len}" stroke="#ffcf5c" stroke-width="${idx % 2 === 0 ? 7 : 3}" stroke-linecap="round" opacity="0.85" transform="rotate(${angle} ${cx} ${cy})"/>`;
      }).join("\n");
      return wrapCardFrame(
        w,
        h,
        isCard,
        `<defs>
          <radialGradient id="ms-bg" cx="50%" cy="50%" r="70%">
            <stop offset="0%" stop-color="#3a2346"/>
            <stop offset="55%" stop-color="#141126"/>
            <stop offset="100%" stop-color="#070811"/>
          </radialGradient>
          <radialGradient id="ms-core" cx="50%" cy="50%" r="50%">
            <stop offset="0%" stop-color="#fff8d6"/>
            <stop offset="55%" stop-color="#ffae33"/>
            <stop offset="100%" stop-color="#ff6b2b" stop-opacity="0"/>
          </radialGradient>
        </defs>
        <rect width="${w}" height="${h}" fill="url(#ms-bg)"/>
        <circle cx="${cx}" cy="${cy}" r="${r * 1.15}" fill="url(#ms-core)" opacity="0.55"/>
        ${rays}
        <circle cx="${cx}" cy="${cy}" r="${r * 0.56}" fill="none" stroke="#ffd875" stroke-width="4" opacity="0.7"/>
        <circle cx="${cx}" cy="${cy}" r="${r * 0.36}" fill="#ffd260"/>
        <circle cx="${cx}" cy="${cy}" r="${r * 0.22}" fill="#fff7db"/>`,
        "#d8a84e",
      );
    },
  },
  {
    slug: "astral-prism",
    title: "Astral Prism",
    story:
      "Inspired by refracted stage lights bouncing off crystal facets after midnight.\n\nEvery edge was sketched freehand first, then snapped into clean geometry.",
    hasCardPair: true,
    renderSvg: (w, h, isCard) => {
      const cx = w / 2;
      const cy = h / 2;
      const r = Math.min(w, h) * 0.34;
      return wrapCardFrame(
        w,
        h,
        isCard,
        `<defs>
          <linearGradient id="ap-bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#070b1a"/>
            <stop offset="100%" stop-color="#1a1238"/>
          </linearGradient>
          <linearGradient id="ap-glow" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#4ef2ff"/>
            <stop offset="100%" stop-color="#b86bff"/>
          </linearGradient>
        </defs>
        <rect width="${w}" height="${h}" fill="url(#ap-bg)"/>
        <circle cx="${cx}" cy="${cy}" r="${r * 1.05}" fill="#5336a8" opacity="0.22"/>
        <polygon points="${cx},${cy - r} ${cx + r * 0.72},${cy} ${cx},${cy + r} ${cx - r * 0.72},${cy}" fill="none" stroke="url(#ap-glow)" stroke-width="8"/>
        <polygon points="${cx},${cy - r * 0.65} ${cx + r * 0.45},${cy} ${cx},${cy + r * 0.65} ${cx - r * 0.45},${cy}" fill="#35d6ff" fill-opacity="0.18" stroke="#9cf5ff" stroke-width="4"/>
        <line x1="${cx}" y1="${cy - r}" x2="${cx}" y2="${cy + r}" stroke="#e2c6ff" stroke-width="3" opacity="0.8"/>
        <line x1="${cx - r * 0.72}" y1="${cy}" x2="${cx + r * 0.72}" y2="${cy}" stroke="#7ef6ff" stroke-width="3" opacity="0.8"/>
        <circle cx="${cx}" cy="${cy}" r="${r * 0.14}" fill="#ffffff"/>`,
        "#68d8ff",
      );
    },
  },
  {
    slug: "ember-mandala",
    title: "Ember Mandala",
    story:
      "Drawn while listening to ambient synth loops late on a winter evening.\n\nEight glowing petals rotate around a steady ember core.",
    hasCardPair: false,
    renderSvg: (w, h, isCard) => {
      const cx = w / 2;
      const cy = h / 2;
      const r = Math.min(w, h) * 0.3;
      const petals = Array.from({ length: 8 }, (_, idx) => {
        const angle = idx * 45;
        return `<ellipse cx="${cx}" cy="${cy - r * 0.56}" rx="${r * 0.22}" ry="${r * 0.52}" fill="#ff6a4d" fill-opacity="0.26" stroke="#ff9c66" stroke-width="4" transform="rotate(${angle} ${cx} ${cy})"/>`;
      }).join("\n");
      return wrapCardFrame(
        w,
        h,
        isCard,
        `<rect width="${w}" height="${h}" fill="#120c14"/>
        <circle cx="${cx}" cy="${cy}" r="${r * 1.12}" fill="none" stroke="#ff7a59" stroke-width="3" stroke-dasharray="10 10" opacity="0.65"/>
        ${petals}
        <circle cx="${cx}" cy="${cy}" r="${r * 0.28}" fill="#ff9457"/>
        <circle cx="${cx}" cy="${cy}" r="${r * 0.14}" fill="#ffe9c7"/>`,
        "#e07b55",
      );
    },
  },

  // --- 5 Diverse Illustrated Pieces ---
  {
    slug: "crimson-torii",
    title: "Crimson Torii",
    story:
      "Sketched from a rainy hillside shrine path where cherry petals drifted across stone steps.\n\nPrinted on both square art paper and 60x96mm mini-cards.",
    externalUrl: "https://example.com/art/crimson-torii",
    hasCardPair: true,
    renderSvg: (w, h, isCard) => {
      const cx = w / 2;
      const base = h * 0.82;
      const span = w * 0.46;
      return wrapCardFrame(
        w,
        h,
        isCard,
        `<defs>
          <linearGradient id="ct-bg" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#ffdce8"/>
            <stop offset="60%" stop-color="#f7eef2"/>
            <stop offset="100%" stop-color="#d4dce3"/>
          </linearGradient>
        </defs>
        <rect width="${w}" height="${h}" fill="url(#ct-bg)"/>
        <path d="M 0 ${h * 0.72} Q ${w * 0.28} ${h * 0.54}, ${w * 0.62} ${h * 0.68} T ${w} ${h * 0.64} L ${w} ${h} L 0 ${h} Z" fill="#9eb1bf" opacity="0.55"/>
        <rect x="${cx - span * 0.44}" y="${h * 0.34}" width="${w * 0.045}" height="${base - h * 0.34}" fill="#c9312b"/>
        <rect x="${cx + span * 0.44 - w * 0.045}" y="${h * 0.34}" width="${w * 0.045}" height="${base - h * 0.34}" fill="#c9312b"/>
        <path d="M ${cx - span * 0.72} ${h * 0.3} Q ${cx} ${h * 0.36}, ${cx + span * 0.72} ${h * 0.3} L ${cx + span * 0.66} ${h * 0.35} Q ${cx} ${h * 0.39}, ${cx - span * 0.66} ${h * 0.35} Z" fill="#231f20"/>
        <rect x="${cx - span * 0.56}" y="${h * 0.35}" width="${span * 1.12}" height="${h * 0.036}" rx="4" fill="#d9382e"/>
        <rect x="${cx - span * 0.48}" y="${h * 0.46}" width="${span * 0.96}" height="${h * 0.028}" fill="#d9382e"/>
        <g fill="#f58fb2">
          <ellipse cx="${w * 0.2}" cy="${h * 0.22}" rx="12" ry="7" transform="rotate(-25 ${w * 0.2} ${h * 0.22})"/>
          <ellipse cx="${w * 0.76}" cy="${h * 0.25}" rx="11" ry="6" transform="rotate(30 ${w * 0.76} ${h * 0.25})"/>
          <ellipse cx="${w * 0.34}" cy="${h * 0.6}" rx="10" ry="6" transform="rotate(15 ${w * 0.34} ${h * 0.6})"/>
          <ellipse cx="${w * 0.7}" cy="${h * 0.55}" rx="12" ry="7" transform="rotate(-35 ${w * 0.7} ${h * 0.55})"/>
        </g>`,
      );
    },
  },
  {
    slug: "harbor-beacon",
    title: "Harbor Beacon",
    story:
      "A stout red-and-cream lighthouse sweeping a golden arc across choppy emerald swells.\n\nOne of the very first illustrations I painted for this booth series.",
    hasCardPair: false,
    renderSvg: (w, h, isCard) => {
      const cx = w * 0.36;
      const topY = h * 0.26;
      const botY = h * 0.74;
      return wrapCardFrame(
        w,
        h,
        isCard,
        `<rect width="${w}" height="${h}" fill="#143a4d"/>
        <polygon points="${cx},${topY + 24} ${w},${h * 0.12} ${w},${h * 0.44}" fill="#ffe680" opacity="0.34"/>
        <polygon points="${cx - w * 0.05},${botY} ${cx - w * 0.03},${topY + 42} ${cx + w * 0.03},${topY + 42} ${cx + w * 0.05},${botY}" fill="#f7f2e7"/>
        <polygon points="${cx - w * 0.043},${h * 0.56} ${cx - w * 0.038},${h * 0.44} ${cx + w * 0.038},${h * 0.44} ${cx + w * 0.043},${h * 0.56}" fill="#d84339"/>
        <rect x="${cx - w * 0.036}" y="${topY}" width="${w * 0.072}" height="44" fill="#ffe680"/>
        <polygon points="${cx - w * 0.048},${topY} ${cx},${topY - 34} ${cx + w * 0.048},${topY}" fill="#1f2933"/>
        <path d="M 0 ${h * 0.74} Q ${w * 0.25} ${h * 0.68}, ${w * 0.5} ${h * 0.74} T ${w} ${h * 0.74} L ${w} ${h} L 0 ${h} Z" fill="#1e6b7b"/>
        <path d="M 0 ${h * 0.84} Q ${w * 0.25} ${h * 0.79}, ${w * 0.5} ${h * 0.84} T ${w} ${h * 0.84} L ${w} ${h} L 0 ${h} Z" fill="#114d5c"/>`,
      );
    },
  },
  {
    slug: "fern-conservatory",
    title: "Fern Conservatory",
    story:
      "Botanical glasshouse study with arched iron mullions and warm morning sun filtering onto broad leaves.",
    hasCardPair: false,
    renderSvg: (w, h, isCard) => {
      const cx = w / 2;
      return wrapCardFrame(
        w,
        h,
        isCard,
        `<defs>
          <linearGradient id="fc-bg" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stop-color="#f3f0c9"/>
            <stop offset="100%" stop-color="#cde2c4"/>
          </linearGradient>
        </defs>
        <rect width="${w}" height="${h}" fill="url(#fc-bg)"/>
        <path d="M ${w * 0.16} ${h} L ${w * 0.16} ${h * 0.42} A ${w * 0.34} ${w * 0.34} 0 0 1 ${w * 0.84} ${h * 0.42} L ${w * 0.84} ${h}" fill="none" stroke="#2f4f3e" stroke-width="10"/>
        <line x1="${cx}" y1="${h * 0.15}" x2="${cx}" y2="${h}" stroke="#2f4f3e" stroke-width="6"/>
        <ellipse cx="${w * 0.36}" cy="${h * 0.65}" rx="${w * 0.18}" ry="${h * 0.1}" fill="#2e7d4f" transform="rotate(-32 ${w * 0.36} ${h * 0.65})"/>
        <ellipse cx="${w * 0.64}" cy="${h * 0.58}" rx="${w * 0.2}" ry="${h * 0.11}" fill="#3b945e" transform="rotate(28 ${w * 0.64} ${h * 0.58})"/>
        <ellipse cx="${w * 0.48}" cy="${h * 0.46}" rx="${w * 0.11}" ry="${h * 0.19}" fill="#53ad6f"/>
        <ellipse cx="${w * 0.3}" cy="${h * 0.82}" rx="${w * 0.19}" ry="${h * 0.09}" fill="#1f5c3a" transform="rotate(-14 ${w * 0.3} ${h * 0.82})"/>
        <ellipse cx="${w * 0.72}" cy="${h * 0.82}" rx="${w * 0.19}" ry="${h * 0.09}" fill="#236942" transform="rotate(18 ${w * 0.72} ${h * 0.82})"/>`,
      );
    },
  },
  {
    slug: "desert-twilight",
    title: "Desert Twilight",
    story:
      "Painted after driving past red sandstone mesas just as a giant peach sun dropped behind the ridge.",
    externalUrl: "https://example.com/art/desert-twilight",
    hasCardPair: true,
    renderSvg: (w, h, isCard) => {
      return wrapCardFrame(
        w,
        h,
        isCard,
        `<defs>
          <linearGradient id="dt-sky" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#4e3869"/>
            <stop offset="52%" stop-color="#d86b67"/>
            <stop offset="100%" stop-color="#f7b277"/>
          </linearGradient>
        </defs>
        <rect width="${w}" height="${h}" fill="url(#dt-sky)"/>
        <circle cx="${w * 0.58}" cy="${h * 0.48}" r="${Math.min(w, h) * 0.2}" fill="#ffe1a8"/>
        <polygon points="0,${h * 0.72} ${w * 0.18},${h * 0.56} ${w * 0.38},${h * 0.56} ${w * 0.48},${h * 0.72} ${w},${h * 0.72} ${w},${h} 0,${h}" fill="#8c3b36"/>
        <polygon points="0,${h * 0.8} ${w * 0.52},${h * 0.74} ${w * 0.68},${h * 0.62} ${w * 0.88},${h * 0.62} ${w},${h * 0.78} ${w},${h} 0,${h}" fill="#3d1e26"/>
        <g fill="#26131a">
          <rect x="${w * 0.22}" y="${h * 0.58}" width="${w * 0.036}" height="${h * 0.26}" rx="12"/>
          <path d="M ${w * 0.22} ${h * 0.69} H ${w * 0.16} V ${h * 0.63}" fill="none" stroke="#26131a" stroke-width="${w * 0.025}" stroke-linecap="round" stroke-linejoin="round"/>
          <path d="M ${w * 0.256} ${h * 0.67} H ${w * 0.31} V ${h * 0.61}" fill="none" stroke="#26131a" stroke-width="${w * 0.025}" stroke-linecap="round" stroke-linejoin="round"/>
        </g>`,
      );
    },
  },
  {
    slug: "rainy-cafe-window",
    title: "Rainy Cafe Window",
    story:
      "A rainy Tuesday corner table: warm amber pendant lamps indoors, cool cobalt raindrops tracing the glass.",
    hasCardPair: false,
    renderSvg: (w, h, isCard) => {
      return wrapCardFrame(
        w,
        h,
        isCard,
        `<rect width="${w}" height="${h}" fill="#1b263b"/>
        <rect x="${w * 0.14}" y="${h * 0.14}" width="${w * 0.72}" height="${h * 0.72}" rx="12" fill="#f5b864"/>
        <rect x="${w * 0.14}" y="${h * 0.14}" width="${w * 0.72}" height="${h * 0.72}" rx="12" fill="none" stroke="#0d1522" stroke-width="14"/>
        <line x1="${w * 0.5}" y1="${h * 0.14}" x2="${w * 0.5}" y2="${h * 0.86}" stroke="#0d1522" stroke-width="10"/>
        <line x1="${w * 0.14}" y1="${h * 0.54}" x2="${w * 0.86}" y2="${h * 0.54}" stroke="#0d1522" stroke-width="10"/>
        <circle cx="${w * 0.32}" cy="${h * 0.33}" r="${w * 0.075}" fill="#fff1c2"/>
        <circle cx="${w * 0.68}" cy="${h * 0.33}" r="${w * 0.075}" fill="#fff1c2"/>
        <rect x="${w * 0.26}" y="${h * 0.67}" width="${w * 0.12}" height="${h * 0.1}" rx="6" fill="#5e3722"/>
        <path d="M ${w * 0.38} ${h * 0.69} A 18 18 0 0 1 ${w * 0.38} ${h * 0.75}" fill="none" stroke="#5e3722" stroke-width="6"/>
        <g stroke="#89b0e0" stroke-width="3" stroke-linecap="round" opacity="0.6">
          <line x1="${w * 0.22}" y1="${h * 0.2}" x2="${w * 0.2}" y2="${h * 0.28}"/>
          <line x1="${w * 0.76}" y1="${h * 0.44}" x2="${w * 0.74}" y2="${h * 0.52}"/>
          <line x1="${w * 0.6}" y1="${h * 0.62}" x2="${w * 0.58}" y2="${h * 0.7}"/>
          <line x1="${w * 0.42}" y1="${h * 0.24}" x2="${w * 0.4}" y2="${h * 0.32}"/>
        </g>`,
      );
    },
  },
];

async function renderSvgToPng(svg: string): Promise<Buffer> {
  return sharp(Buffer.from(svg, "utf8")).png({ compressionLevel: 9 }).toBuffer();
}

async function createPhoneQueryShot(sourcePng: Buffer, variant: QueryVariant): Promise<Buffer> {
  const meta = await sharp(sourcePng).metadata();
  const srcW = meta.width ?? 800;
  const srcH = meta.height ?? 800;

  const cropW = Math.max(64, Math.round(srcW * variant.cropFraction));
  const cropH = Math.max(64, Math.round(srcH * variant.cropFraction));
  const maxLeft = Math.max(0, srcW - cropW);
  const maxTop = Math.max(0, srcH - cropH);
  const left = Math.min(maxLeft, Math.max(0, Math.round(maxLeft / 2 + srcW * variant.cropOffsetX)));
  const top = Math.min(maxTop, Math.max(0, Math.round(maxTop / 2 + srcH * variant.cropOffsetY)));

  const glareSvg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">
      <defs>
        <linearGradient id="glare" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stop-color="#ffffff" stop-opacity="0"/>
          <stop offset="44%" stop-color="#ffffff" stop-opacity="0"/>
          <stop offset="50%" stop-color="#ffffff" stop-opacity="${variant.glareOpacity}"/>
          <stop offset="56%" stop-color="#ffffff" stop-opacity="0"/>
          <stop offset="100%" stop-color="#ffffff" stop-opacity="0"/>
        </linearGradient>
      </defs>
      <rect width="512" height="512" fill="url(#glare)" transform="rotate(${variant.glareAngle} 256 256)"/>
    </svg>`,
    "utf8",
  );

  // First extract, rotate, modulate, resize to <= 512px longest edge.
  const basePipeline = sharp(sourcePng)
    .extract({ left, top, width: cropW, height: cropH })
    .rotate(variant.angleDeg, { background: variant.tableBg })
    .modulate({ brightness: variant.brightness, saturation: variant.saturation })
    .resize(512, 512, { fit: "inside" });

  const resizedBuf = await basePipeline.png().toBuffer();
  const resizedMeta = await sharp(resizedBuf).metadata();
  const rw = resizedMeta.width ?? 512;
  const rh = resizedMeta.height ?? 512;

  const glareCropped = await sharp(glareSvg)
    .resize(rw, rh, { fit: "fill" })
    .png()
    .toBuffer();

  return sharp(resizedBuf)
    .composite([{ input: glareCropped, blend: "over" }])
    .jpeg({ quality: variant.jpegQuality, mozjpeg: true })
    .toBuffer();
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const zip = new AdmZip();
  const csvRows: string[] = ["slug,title,story,images,external_url"];

  await fs.rm(opts.outQueries, { recursive: true, force: true });
  await fs.mkdir(opts.outQueries, { recursive: true });
  await fs.mkdir(path.dirname(opts.outZip), { recursive: true });

  let totalRefImages = 0;
  let totalQueryShots = 0;

  for (const art of ARTWORKS) {
    const sqPng = await renderSvgToPng(art.renderSvg(800, 800, false));
    const sqZipPath = `images/${art.slug}_sq.png`;
    zip.addFile(sqZipPath, sqPng);
    totalRefImages++;

    const refPaths = [sqZipPath];
    const querySources: Array<{ name: string; buf: Buffer }> = [{ name: "sq", buf: sqPng }];

    if (art.hasCardPair) {
      const cardPng = await renderSvgToPng(art.renderSvg(600, 960, true));
      const cardZipPath = `images/${art.slug}_card60x96.png`;
      zip.addFile(cardZipPath, cardPng);
      totalRefImages++;
      refPaths.push(cardZipPath);
      querySources.push({ name: "card", buf: cardPng });
    }

    csvRows.push(
      [
        csvEscape(art.slug),
        csvEscape(art.title),
        csvEscape(art.story),
        csvEscape(refPaths.join(";")),
        csvEscape(art.externalUrl ?? ""),
      ].join(","),
    );

    const artQueryDir = path.join(opts.outQueries, art.slug);
    await fs.mkdir(artQueryDir, { recursive: true });

    for (let v = 0; v < opts.variants; v++) {
      const variant = QUERY_VARIANTS[v];
      // Alternate between square and 60x96 card source when a card pair exists.
      const src = querySources[v % querySources.length];
      const jpgBuf = await createPhoneQueryShot(src.buf, variant);
      const outPath = path.join(artQueryDir, `${src.name}_${variant.label}.jpg`);
      await fs.writeFile(outPath, jpgBuf);
      totalQueryShots++;
    }
  }

  zip.addFile("manifest.csv", Buffer.from(csvRows.join("\n") + "\n", "utf8"));
  zip.writeZip(opts.outZip);

  const relZip = path.relative(process.cwd(), opts.outZip) || opts.outZip;
  const relQueries = path.relative(process.cwd(), opts.outQueries) || opts.outQueries;
  console.log(`Generated sample bundle:`);
  console.log(`  Artworks:      ${ARTWORKS.length} (4 blue-sky/cloud, 3 dark glowing geometric/sunburst, 5 varied)`);
  console.log(`  Ref images:    ${totalRefImages} (includes 60x96 vertical card pairs)`);
  console.log(`  ZIP archive:   ${relZip}`);
  console.log(`  Query photos:  ${totalQueryShots} in ${relQueries}/`);
}

main().catch((err) => {
  console.error("Failed to create sample bundle:", err instanceof Error ? err.message : err);
  process.exit(1);
});

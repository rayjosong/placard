import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

export function makeTempDir(prefix = "art-booth-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function createSyntheticArtwork(
  variant: "sunset" | "ocean" | "forest" | "stripes" | "night-sky-a" | "night-sky-b",
  width = 256,
  height = 256
): Promise<Buffer> {
  const channels = 3;
  const raw = Buffer.alloc(width * height * channels);

  for (let y = 0; y < height; y += 1) {
    const ny = y / height;
    for (let x = 0; x < width; x += 1) {
      const nx = x / width;
      const idx = (y * width + x) * channels;
      let r = 0;
      let g = 0;
      let b = 0;

      if (variant === "sunset") {
        // Warm orange/red sky on top, dark purple mountain on bottom
        const hill = 0.65 + 0.1 * Math.sin(nx * Math.PI * 2);
        if (ny > hill) {
          r = 45;
          g = 20;
          b = 55;
        } else {
          const sunDist = Math.hypot(nx - 0.5, ny - 0.4);
          if (sunDist < 0.16) {
            r = 255;
            g = 235;
            b = 90;
          } else {
            r = Math.round(230 - ny * 80);
            g = Math.round(70 + ny * 90);
            b = Math.round(40 + ny * 40);
          }
        }
      } else if (variant === "ocean") {
        // Light cyan sky top, deep blue waves bottom
        if (ny < 0.45) {
          r = 160;
          g = 220;
          b = 250;
        } else {
          const wave = Math.sin(nx * 18 + ny * 12) * 20;
          r = Math.max(0, Math.min(255, Math.round(20 + wave)));
          g = Math.max(0, Math.min(255, Math.round(90 + wave)));
          b = Math.max(0, Math.min(255, Math.round(200 + wave)));
        }
      } else if (variant === "forest") {
        // Bright emerald canopy, brown tree trunks
        const inTrunk =
          (nx > 0.2 && nx < 0.28 && ny > 0.35) ||
          (nx > 0.7 && nx < 0.78 && ny > 0.3);
        if (inTrunk) {
          r = 95;
          g = 55;
          b = 25;
        } else {
          r = Math.round(25 + nx * 35);
          g = Math.round(145 + ny * 60);
          b = Math.round(45 + nx * 20);
        }
      } else if (variant === "stripes") {
        // High-contrast diagonal geometric black & white stripes with red corner
        if (nx < 0.35 && ny < 0.35) {
          r = 220;
          g = 30;
          b = 45;
        } else {
          const band = Math.floor((nx + ny) * 8) % 2;
          const v = band === 0 ? 245 : 20;
          r = v;
          g = v;
          b = v;
        }
      } else if (variant === "night-sky-a") {
        // Dark indigo night sky with bright crescent on left
        const moonDist = Math.hypot(nx - 0.25, ny - 0.25);
        if (moonDist < 0.14) {
          r = 250;
          g = 245;
          b = 180;
        } else {
          r = 18;
          g = 26;
          b = 85;
        }
      } else if (variant === "night-sky-b") {
        // Dark indigo night sky with bright crescent on bottom right
        const moonDist = Math.hypot(nx - 0.75, ny - 0.75);
        if (moonDist < 0.14) {
          r = 250;
          g = 245;
          b = 180;
        } else {
          r = 18;
          g = 26;
          b = 85;
        }
      }

      raw[idx] = r;
      raw[idx + 1] = g;
      raw[idx + 2] = b;
    }
  }

  return sharp(raw, { raw: { width, height, channels } })
    .png()
    .toBuffer();
}

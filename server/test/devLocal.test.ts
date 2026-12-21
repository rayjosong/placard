import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { DevLocalEmbeddingProvider } from "../src/providers/devLocal.js";
import { dotProduct, VectorIndex } from "../src/vectorIndex.js";
import { createSyntheticArtwork } from "./helpers.js";

describe("DevLocalEmbeddingProvider", () => {
  const provider = new DevLocalEmbeddingProvider();

  it("distinguishes distinct artworks cleanly", async () => {
    const [sunset, ocean, forest, stripes] = await Promise.all([
      createSyntheticArtwork("sunset"),
      createSyntheticArtwork("ocean"),
      createSyntheticArtwork("forest"),
      createSyntheticArtwork("stripes"),
    ]);

    const idx = new VectorIndex();
    const entries = [
      { id: "sunset", buf: sunset },
      { id: "ocean", buf: ocean },
      { id: "forest", buf: forest },
      { id: "stripes", buf: stripes },
    ];

    for (const item of entries) {
      const res = await provider.embedImage(item.buf, "image/png");
      expect(res.vector.length).toBe(provider.dimensions);
      expect(res.dimensions).toBe(provider.dimensions);
      expect(res.provider).toBe("dev-local");
      expect(dotProduct(res.vector, res.vector)).toBeCloseTo(1, 4);
      idx.upsertVector({
        referenceImageId: item.id,
        artworkId: item.id,
        vector: res.vector,
      });
    }

    for (const item of entries) {
      const q = await provider.embedImage(item.buf, "image/png");
      const hits = idx.search(q.vector, 3);
      expect(hits[0].artworkId).toBe(item.id);
      expect(hits[0].score).toBeGreaterThan(0.99);
      expect(hits[0].score - hits[1].score).toBeGreaterThan(0.2);
    }
  });

  it("matches cropped, lightly rotated, and brightness-shifted copies", async () => {
    const [sunset, ocean, forest, stripes, nightA, nightB] = await Promise.all([
      createSyntheticArtwork("sunset"),
      createSyntheticArtwork("ocean"),
      createSyntheticArtwork("forest"),
      createSyntheticArtwork("stripes"),
      createSyntheticArtwork("night-sky-a"),
      createSyntheticArtwork("night-sky-b"),
    ]);

    const idx = new VectorIndex();
    for (const [id, buf] of [
      ["sunset", sunset],
      ["ocean", ocean],
      ["forest", forest],
      ["stripes", stripes],
      ["night-sky-a", nightA],
      ["night-sky-b", nightB],
    ] as const) {
      const res = await provider.embedImage(buf, "image/png");
      idx.upsertVector({ referenceImageId: id, artworkId: id, vector: res.vector });
    }

    // 12% margin crop on sunset
    const croppedSunset = await sharp(sunset)
      .extract({ left: 16, top: 16, width: 224, height: 224 })
      .jpeg({ quality: 82 })
      .toBuffer();
    const croppedRes = await provider.embedImage(croppedSunset, "image/jpeg");
    expect(idx.search(croppedRes.vector, 3)[0].artworkId).toBe("sunset");

    // 5-degree rotation on forest
    const rotatedForest = await sharp(forest)
      .rotate(5, { background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 82 })
      .toBuffer();
    const rotatedRes = await provider.embedImage(rotatedForest, "image/jpeg");
    expect(idx.search(rotatedRes.vector, 3)[0].artworkId).toBe("forest");

    // Brightness shift on ocean
    const brighterOcean = await sharp(ocean)
      .modulate({ brightness: 1.25 })
      .jpeg({ quality: 82 })
      .toBuffer();
    const brighterRes = await provider.embedImage(brighterOcean, "image/jpeg");
    expect(idx.search(brighterRes.vector, 3)[0].artworkId).toBe("ocean");

    // Spatial differentiation between night-sky-a and night-sky-b
    const nightARes = await provider.embedImage(nightA, "image/png");
    const nightHits = idx.search(nightARes.vector, 3);
    expect(nightHits[0].artworkId).toBe("night-sky-a");
    expect(nightHits[0].score).toBeGreaterThan(nightHits[1].score);
  });
});

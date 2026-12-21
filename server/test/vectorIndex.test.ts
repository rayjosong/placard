import { describe, expect, it } from "vitest";
import { addReferenceImage, createArtwork, openDatabase } from "../src/db.js";
import { l2Normalize, VectorIndex } from "../src/vectorIndex.js";

describe("VectorIndex", () => {
  it("returns empty array when index is empty or query is zero", () => {
    const idx = new VectorIndex();
    expect(idx.search(new Float32Array([1, 0, 0]), 3)).toEqual([]);

    idx.upsertVector({
      referenceImageId: "img1",
      artworkId: "art1",
      vector: new Float32Array([1, 0, 0]),
    });
    expect(idx.search(new Float32Array([0, 0, 0]), 3)).toEqual([]);
  });

  it("performs per-artwork max-pooling across multiple reference images", () => {
    const idx = new VectorIndex();
    idx.upsertVector({
      referenceImageId: "art1-img1",
      artworkId: "art1",
      vector: new Float32Array([0.2, 0.98, 0]),
    });
    idx.upsertVector({
      referenceImageId: "art1-img2",
      artworkId: "art1",
      vector: new Float32Array([0.99, 0.1, 0]),
    });
    idx.upsertVector({
      referenceImageId: "art2-img1",
      artworkId: "art2",
      vector: new Float32Array([0.8, 0.6, 0]),
    });
    idx.upsertVector({
      referenceImageId: "art3-img1",
      artworkId: "art3",
      vector: new Float32Array([0, 0, 1]),
    });

    const hits = idx.search(new Float32Array([1, 0, 0]), 3);
    expect(hits).toHaveLength(3);
    expect(hits[0].artworkId).toBe("art1");
    expect(hits[0].bestReferenceImageId).toBe("art1-img2");
    expect(hits[0].score).toBeGreaterThan(0.99);
    expect(hits[1].artworkId).toBe("art2");
    expect(hits[2].artworkId).toBe("art3");
  });

  it("ignores vectors with mismatched dimensions cleanly", () => {
    const idx = new VectorIndex();
    idx.upsertVector({
      referenceImageId: "old-dim",
      artworkId: "art-old",
      vector: new Float32Array([1, 0]),
    });
    idx.upsertVector({
      referenceImageId: "new-dim",
      artworkId: "art-new",
      vector: new Float32Array([0, 1, 0]),
    });

    const hits = idx.search(new Float32Array([0, 1, 0]), 3);
    expect(hits).toHaveLength(1);
    expect(hits[0].artworkId).toBe("art-new");
    expect(hits[0].score).toBeCloseTo(1, 5);
  });

  it("supports removeImage, removeArtwork, and reloadFromDb", () => {
    const db = openDatabase(":memory:");
    createArtwork(db, { id: "a1", slug: "a1", title: "A1" });
    createArtwork(db, { id: "a2", slug: "a2", title: "A2" });

    addReferenceImage(db, {
      id: "i1",
      artworkId: "a1",
      filePath: "i1-display.webp",
      thumbPath: "i1-thumb.webp",
      embedPath: "i1-embed.jpg",
      embedding: l2Normalize(new Float32Array([1, 0, 0])),
      embeddingModel: "dev-local",
    });
    addReferenceImage(db, {
      id: "i2",
      artworkId: "a1",
      filePath: "i2-display.webp",
      thumbPath: "i2-thumb.webp",
      embedPath: "i2-embed.jpg",
      embedding: l2Normalize(new Float32Array([0, 1, 0])),
      embeddingModel: "qwen3-vl-embedding",
    });
    addReferenceImage(db, {
      id: "i3",
      artworkId: "a2",
      filePath: "i3-display.webp",
      thumbPath: "i3-thumb.webp",
      embedPath: "i3-embed.jpg",
      embedding: l2Normalize(new Float32Array([0, 0, 1])),
      embeddingModel: "dev-local",
    });

    const idx = new VectorIndex();
    const count = idx.reloadFromDb(db, "dev-local");
    expect(count).toBe(2);
    expect(idx.size).toBe(2);

    idx.removeImage("i1");
    expect(idx.size).toBe(1);
    expect(idx.search(new Float32Array([1, 0, 0]), 3)[0].artworkId).toBe("a2");

    idx.removeArtwork("a2");
    expect(idx.size).toBe(0);
    db.close();
  });
});

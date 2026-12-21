import type Database from "better-sqlite3";
import {
  bufferToFloat32,
  listAllModelEmbeddings,
  listAllReferenceImages,
  listReferenceImagesForProvider,
} from "./db.js";

export interface VectorEntry {
  referenceImageId: string;
  artworkId: string;
  vector: Float32Array;
}

export interface VectorSearchHit {
  artworkId: string;
  score: number;
  bestReferenceImageId: string;
}

export interface ModelIndexSummary {
  modelKey: string;
  count: number;
  dimensions: number | null;
}

const DEFAULT_NAMESPACE = "__default__";

export function l2Normalize(vec: Float32Array): Float32Array {
  const out = new Float32Array(vec.length);
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i];
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm === 0 || !Number.isFinite(norm)) {
    return out;
  }
  const inv = 1 / norm;
  for (let i = 0; i < vec.length; i += 1) {
    out[i] = vec[i] * inv;
  }
  return out;
}

export function dotProduct(a: Float32Array, b: Float32Array): number {
  const len = a.length;
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += a[i] * b[i];
  }
  return sum;
}

export class VectorIndex {
  private readonly namespaces = new Map<string, Map<string, VectorEntry>>();
  private readonly namespaceDimensions = new Map<string, number>();
  private defaultModelKey = DEFAULT_NAMESPACE;

  get activeModelKey(): string {
    return this.defaultModelKey;
  }

  setActiveModelKey(modelKey: string): void {
    this.defaultModelKey = modelKey || DEFAULT_NAMESPACE;
  }

  get size(): number {
    return this.namespaces.get(this.defaultModelKey)?.size ?? 0;
  }

  getIndexSize(modelKey: string): number {
    return this.namespaces.get(modelKey)?.size ?? 0;
  }

  getIndexDimensions(modelKey: string): number | null {
    return this.namespaceDimensions.get(modelKey) ?? null;
  }

  hasCompatibleIndex(modelKey: string, expectedDimensions?: number): boolean {
    const ns = this.namespaces.get(modelKey);
    if (!ns || ns.size === 0) return false;
    const dims = this.namespaceDimensions.get(modelKey);
    if (dims === undefined || dims <= 0) return false;
    if (expectedDimensions !== undefined && expectedDimensions > 0) {
      return dims === expectedDimensions;
    }
    return true;
  }

  listModelIndexes(): ModelIndexSummary[] {
    const out: ModelIndexSummary[] = [];
    for (const [modelKey, ns] of this.namespaces.entries()) {
      if (ns.size === 0) continue;
      out.push({
        modelKey,
        count: ns.size,
        dimensions: this.namespaceDimensions.get(modelKey) ?? null,
      });
    }
    return out;
  }

  clear(): void {
    this.namespaces.clear();
    this.namespaceDimensions.clear();
  }

  reloadFromDb(db: Database.Database, activeProviderId: string): number {
    this.clear();
    this.defaultModelKey = activeProviderId || DEFAULT_NAMESPACE;
    const rows = listReferenceImagesForProvider(db, activeProviderId);
    for (const row of rows) {
      if (!row.embedding || row.embedding.byteLength === 0) continue;
      const vec = bufferToFloat32(row.embedding);
      if (vec.length === 0) continue;
      this.upsertVectorForModel(this.defaultModelKey, {
        referenceImageId: row.id,
        artworkId: row.artwork_id,
        vector: vec,
      });
    }
    return this.size;
  }

  /**
   * Loads all persisted model-specific indexes from both `reference_images`
   * and `reference_image_embeddings` into isolated namespaces.
   */
  reloadAllFromDb(db: Database.Database, activeModelKey?: string): number {
    this.clear();
    if (activeModelKey) {
      this.defaultModelKey = activeModelKey;
    }

    const refRows = listAllReferenceImages(db);
    for (const row of refRows) {
      if (!row.embedding || row.embedding.byteLength === 0 || !row.embedding_model) {
        continue;
      }
      const vec = bufferToFloat32(row.embedding);
      if (vec.length === 0) continue;
      this.upsertVectorForModel(row.embedding_model, {
        referenceImageId: row.id,
        artworkId: row.artwork_id,
        vector: vec,
      });
    }

    const multiRows = listAllModelEmbeddings(db);
    for (const row of multiRows) {
      if (!row.embedding || row.embedding.byteLength === 0 || !row.model_key) {
        continue;
      }
      const vec = bufferToFloat32(row.embedding);
      if (vec.length === 0 || vec.length !== row.dimensions) continue;
      this.upsertVectorForModel(row.model_key, {
        referenceImageId: row.reference_image_id,
        artworkId: row.artwork_id,
        vector: vec,
      });
    }

    return this.size;
  }

  upsertVector(entry: VectorEntry): void {
    this.upsertVectorForModel(this.defaultModelKey, entry);
  }

  upsertVectorForModel(modelKey: string, entry: VectorEntry): void {
    if (entry.vector.length === 0) return;
    const key = modelKey || DEFAULT_NAMESPACE;
    let ns = this.namespaces.get(key);
    if (!ns) {
      ns = new Map<string, VectorEntry>();
      this.namespaces.set(key, ns);
    }
    this.namespaceDimensions.set(key, entry.vector.length);
    const normalized = l2Normalize(entry.vector);
    ns.set(entry.referenceImageId, {
      referenceImageId: entry.referenceImageId,
      artworkId: entry.artworkId,
      vector: normalized,
    });
  }

  removeImage(referenceImageId: string): boolean {
    let removed = false;
    for (const [modelKey, ns] of this.namespaces.entries()) {
      if (ns.delete(referenceImageId)) {
        removed = true;
        if (ns.size === 0) {
          this.namespaceDimensions.delete(modelKey);
        }
      }
    }
    return removed;
  }

  removeArtwork(artworkId: string): number {
    let removed = 0;
    for (const [modelKey, ns] of this.namespaces.entries()) {
      let nsRemoved = 0;
      for (const [key, entry] of ns.entries()) {
        if (entry.artworkId === artworkId) {
          ns.delete(key);
          nsRemoved += 1;
        }
      }
      if (ns.size === 0) {
        this.namespaceDimensions.delete(modelKey);
      }
      if (modelKey === this.defaultModelKey || removed === 0) {
        removed = Math.max(removed, nsRemoved);
      }
    }
    return removed;
  }

  search(queryVector: Float32Array, topK = 3): VectorSearchHit[] {
    return this.searchForModel(this.defaultModelKey, queryVector, topK);
  }

  searchForModel(
    modelKey: string,
    queryVector: Float32Array,
    topK = 3
  ): VectorSearchHit[] {
    const key = modelKey || DEFAULT_NAMESPACE;
    const ns = this.namespaces.get(key);
    if (!ns || ns.size === 0 || queryVector.length === 0 || topK <= 0) {
      return [];
    }

    const query = l2Normalize(queryVector);
    let hasNonZero = false;
    for (let i = 0; i < query.length; i += 1) {
      if (query[i] !== 0) {
        hasNonZero = true;
        break;
      }
    }
    if (!hasNonZero) {
      return [];
    }

    const bestByArtwork = new Map<string, VectorSearchHit>();

    for (const entry of ns.values()) {
      if (entry.vector.length !== query.length) {
        continue;
      }
      const score = dotProduct(query, entry.vector);
      const existing = bestByArtwork.get(entry.artworkId);
      if (!existing || score > existing.score) {
        bestByArtwork.set(entry.artworkId, {
          artworkId: entry.artworkId,
          score,
          bestReferenceImageId: entry.referenceImageId,
        });
      }
    }

    const sorted = Array.from(bestByArtwork.values()).sort(
      (a, b) => b.score - a.score
    );
    return sorted.slice(0, topK);
  }
}

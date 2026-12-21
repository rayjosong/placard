import { useEffect, useRef, useState } from "react";
import {
  ApiError,
  bulkImportArtworks,
  createAdminArtwork,
  type BulkImportResponse,
} from "../../api";

interface BulkUploadTabProps {
  onChanged: () => Promise<void>;
  onUnauthorized: () => void;
}

interface DraftRow {
  localId: string;
  file: File;
  previewUrl: string;
  title: string;
  slug: string;
  seriesName: string;
  medium: string;
  location: string;
  story: string;
  timelapseUrl: string;
  externalUrl: string;
  status: "pending" | "creating" | "done" | "error";
  error?: string;
}

function titleFromFilename(filename: string): string {
  const base = filename.replace(/\.[^/.]+$/, "");
  const cleaned = base.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "Untitled Artwork";
  return cleaned.replace(/\b\w/g, (c) => c.toUpperCase());
}

export default function BulkUploadTab({
  onChanged,
  onUnauthorized,
}: BulkUploadTabProps) {
  // ZIP + Manifest state
  const [zipFile, setZipFile] = useState<File | null>(null);
  const [zipUploading, setZipUploading] = useState(false);
  const [zipError, setZipError] = useState<string | null>(null);
  const [zipResult, setZipResult] = useState<BulkImportResponse | null>(null);

  // Quick Multi-Image Drop state
  const [drafts, setDrafts] = useState<DraftRow[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);

  const draftsRef = useRef<DraftRow[]>(drafts);
  draftsRef.current = drafts;

  useEffect(() => {
    return () => {
      for (const row of draftsRef.current) {
        URL.revokeObjectURL(row.previewUrl);
      }
    };
  }, []);

  const handleZipSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!zipFile) {
      setZipError("Select a .zip bundle first.");
      return;
    }

    setZipUploading(true);
    setZipError(null);
    setZipResult(null);

    try {
      const result = await bulkImportArtworks(zipFile);
      setZipResult(result);
      await onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setZipError(
        err instanceof Error ? err.message : "Bulk import failed.",
      );
    } finally {
      setZipUploading(false);
    }
  };

  const appendImageFiles = (files: FileList | File[] | null) => {
    if (!files) return;
    const imageFiles = Array.from(files).filter((f) =>
      f.type.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(f.name),
    );
    if (imageFiles.length === 0) return;

    const newRows: DraftRow[] = imageFiles.map((file, idx) => ({
      localId: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      file,
      previewUrl: URL.createObjectURL(file),
      title: titleFromFilename(file.name),
      slug: "",
      seriesName: "",
      medium: "",
      location: "",
      story: "",
      timelapseUrl: "",
      externalUrl: "",
      status: "pending",
    }));

    setDrafts((prev) => [...prev, ...newRows]);
  };

  const updateDraft = (localId: string, patch: Partial<DraftRow>) => {
    setDrafts((prev) =>
      prev.map((row) => (row.localId === localId ? { ...row, ...patch } : row)),
    );
  };

  const removeDraft = (localId: string) => {
    setDrafts((prev) => {
      const target = prev.find((r) => r.localId === localId);
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((r) => r.localId !== localId);
    });
  };

  const handleCreateAll = async () => {
    const queue = drafts.filter(
      (d) => d.status === "pending" || d.status === "error",
    );
    if (queue.length === 0 || batchRunning) return;

    setBatchRunning(true);
    setBatchProgress({ done: 0, total: queue.length });

    let completed = 0;
    for (const item of queue) {
      const current = draftsRef.current.find((d) => d.localId === item.localId);
      if (!current) continue;

      updateDraft(item.localId, { status: "creating", error: undefined });
      try {
        await createAdminArtwork({
          title: current.title.trim() || titleFromFilename(current.file.name),
          slug: current.slug.trim() || undefined,
          seriesName: current.seriesName.trim() || undefined,
          medium: current.medium.trim() || undefined,
          location: current.location.trim() || undefined,
          story: current.story,
          timelapseUrl: current.timelapseUrl.trim() || undefined,
          externalUrl: current.externalUrl.trim() || undefined,
          images: [current.file],
        });
        updateDraft(item.localId, { status: "done" });
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          setBatchRunning(false);
          return;
        }
        updateDraft(item.localId, {
          status: "error",
          error: err instanceof Error ? err.message : "Upload failed",
        });
      }

      completed += 1;
      setBatchProgress({ done: completed, total: queue.length });
    }

    setBatchRunning(false);
    await onChanged();
  };

  const pendingCount = drafts.filter(
    (d) => d.status === "pending" || d.status === "error",
  ).length;

  return (
    <section className="admin-section">
      <div className="card admin-form">
        <h2>ZIP and manifest upload</h2>
        <p className="muted-text">
          Upload a <code>.zip</code> containing a <code>manifest.csv</code>{" "}
          (or <code>manifest.json</code>) and an <code>images/</code> folder.
          Optional columns: <code>series</code>,{" "}
          <code>series_description</code>, <code>medium</code>,{" "}
          <code>location</code>, <code>timelapse_url</code>,{" "}
          <code>reference_photo</code> (path in ZIP),{" "}
          <code>reference_photo_caption</code>.
        </p>

        <pre className="code-block">
          {`slug,title,series,medium,location,story,images,timelapse_url,external_url
drifting-above,"Drifting Above","Small Guy, Big Sky","Ink &amp; gouache","Philippines","Story text...",images/balloon.png,https://cdn.example.com/tl.mp4,
midnight-sun,"Midnight Sun","Test Series","Crayon","","Story text...",images/sq.png;images/card.png,,https://...`}
        </pre>

        <form onSubmit={handleZipSubmit} className="admin-form">
          <label className="field">
            <span>Select ZIP archive</span>
            <input
              type="file"
              accept=".zip,application/zip,application/x-zip-compressed"
              onChange={(e) => setZipFile(e.target.files?.[0] ?? null)}
            />
          </label>

          {zipError && (
            <div className="alert alert-error" role="alert">
              {zipError}
            </div>
          )}

          <div className="form-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!zipFile || zipUploading}
            >
              {zipUploading ? "Importing and indexing…" : "Upload & Import ZIP"}
            </button>
          </div>
        </form>

        {zipResult && (
          <div className="import-summary">
            <div className="alert alert-ok" role="status">
              Processed {zipResult.totalRows} row(s): {zipResult.imported}{" "}
              imported, {zipResult.updated} updated, {zipResult.imagesAdded}{" "}
              image(s) added.
            </div>
            {zipResult.errors.length > 0 && (
              <div className="alert alert-error">
                <strong>Row errors ({zipResult.errors.length}):</strong>
                <ul className="error-list">
                  {zipResult.errors.map((err, idx) => (
                    <li key={idx}>
                      Row {err.row}
                      {err.slug ? ` (${err.slug})` : ""}: {err.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </div>

      <div className="card admin-form">
        <h2>Quick multi-image drop</h2>
        <p className="muted-text">
          Select multiple artwork images, fill in titles and stories, and create
          them in one batch.
        </p>

        <label
          className={`dropzone${isDragging ? " is-dragging" : ""}`}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDragging(false);
            appendImageFiles(e.dataTransfer.files);
          }}
        >
          <span>Drop artwork images here, or click to select files</span>
          <input
            type="file"
            accept="image/*"
            multiple
            className="sr-only"
            onChange={(e) => {
              appendImageFiles(e.target.files);
              e.target.value = "";
            }}
          />
        </label>

        {drafts.length > 0 && (
          <>
            <div className="drafts-toolbar">
              <span>
                {drafts.length} draft(s)
                {batchProgress
                  ? ` · Created ${batchProgress.done} of ${batchProgress.total}`
                  : ""}
              </span>
              <button
                type="button"
                className="btn btn-primary"
                disabled={batchRunning || pendingCount === 0}
                onClick={handleCreateAll}
              >
                {batchRunning
                  ? `Creating (${batchProgress?.done ?? 0}/${batchProgress?.total ?? 0})…`
                  : `Create All (${pendingCount})`}
              </button>
            </div>

            <div className="drafts-list">
              {drafts.map((row) => (
                <div key={row.localId} className="draft-row">
                  <img
                    src={row.previewUrl}
                    alt={row.title}
                    className="draft-thumb"
                  />
                  <div className="draft-fields">
                    <div className="draft-header">
                      <small className="muted-text">{row.file.name}</small>
                      {row.status === "done" && (
                        <span className="badge badge-ok">Created</span>
                      )}
                      {row.status === "creating" && (
                        <span className="badge">Creating…</span>
                      )}
                      {row.status === "error" && (
                        <span className="badge badge-danger">
                          {row.error || "Error"}
                        </span>
                      )}
                    </div>

                    <div className="form-grid-2">
                      <input
                        type="text"
                        className="input"
                        value={row.title}
                        disabled={row.status === "done" || row.status === "creating"}
                        onChange={(e) =>
                          updateDraft(row.localId, { title: e.target.value })
                        }
                        placeholder="Title *"
                      />

                      <input
                        type="text"
                        className="input"
                        value={row.slug}
                        disabled={row.status === "done" || row.status === "creating"}
                        onChange={(e) =>
                          updateDraft(row.localId, { slug: e.target.value })
                        }
                        placeholder="Slug (optional)"
                      />
                    </div>

                    <div className="form-grid-2">
                      <input
                        type="text"
                        className="input"
                        value={row.seriesName}
                        disabled={row.status === "done" || row.status === "creating"}
                        onChange={(e) =>
                          updateDraft(row.localId, { seriesName: e.target.value })
                        }
                        placeholder="Series name (optional)"
                      />

                      <input
                        type="text"
                        className="input"
                        value={row.medium}
                        disabled={row.status === "done" || row.status === "creating"}
                        onChange={(e) =>
                          updateDraft(row.localId, { medium: e.target.value })
                        }
                        placeholder="Medium (optional)"
                      />
                    </div>

                    <textarea
                      className="input textarea"
                      rows={2}
                      value={row.story}
                      disabled={row.status === "done" || row.status === "creating"}
                      onChange={(e) =>
                        updateDraft(row.localId, { story: e.target.value })
                      }
                      placeholder="Story…"
                    />

                    <div className="form-grid-2">
                      <input
                        type="url"
                        className="input"
                        value={row.timelapseUrl}
                        disabled={row.status === "done" || row.status === "creating"}
                        onChange={(e) =>
                          updateDraft(row.localId, {
                            timelapseUrl: e.target.value,
                          })
                        }
                        placeholder="Timelapse URL (optional)"
                      />

                      <input
                        type="url"
                        className="input"
                        value={row.externalUrl}
                        disabled={row.status === "done" || row.status === "creating"}
                        onChange={(e) =>
                          updateDraft(row.localId, {
                            externalUrl: e.target.value,
                          })
                        }
                        placeholder="External URL (optional)"
                      />
                    </div>
                  </div>

                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={row.status === "creating"}
                    onClick={() => removeDraft(row.localId)}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </section>
  );
}

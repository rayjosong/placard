import { useEffect, useMemo, useState } from "react";
import {
  ExternalLink,
  Eye,
  Film,
  Image as ImageIcon,
  Layers,
  Link2,
  Maximize2,
  X,
} from "lucide-react";
import {
  addAdminArtworkImages,
  ApiError,
  createAdminArtwork,
  deleteAdminArtwork,
  deleteAdminImage,
  updateAdminArtwork,
  updateAdminSeries,
  uploadAdminArtworkReferencePhoto,
  uploadAdminArtworkTimelapse,
  type AdminArtwork,
  type AdminSeries,
} from "../../api";
import type { RouteState } from "../../lib/router";
import AssetPreviewModal, { type PreviewAsset } from "./AssetPreviewModal";
import SeriesManager from "./SeriesManager";

interface ArtworksTabProps {
  artworks: AdminArtwork[];
  seriesList: AdminSeries[];
  activeProvider: string;
  loading: boolean;
  onRefresh: () => Promise<void>;
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
  onUnauthorized: () => void;
}

const NEW_SERIES_VALUE = "__new__";
const SAFE_LOCAL_MEDIA_PATH = /^\/media\/[a-zA-Z0-9._-]+$/;

function safeAssetUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (SAFE_LOCAL_MEDIA_PATH.test(trimmed) && !trimmed.includes("..")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function safeExternalUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
  } catch {
    return null;
  }
  return null;
}

function useObjectUrls(files: File[]): string[] {
  const urls = useMemo(
    () =>
      files.map((file) =>
        typeof URL.createObjectURL === "function"
          ? URL.createObjectURL(file)
          : "",
      ),
    [files],
  );

  useEffect(() => {
    return () => {
      if (typeof URL.revokeObjectURL !== "function") return;
      for (const url of urls) {
        if (url) URL.revokeObjectURL(url);
      }
    };
  }, [urls]);

  return urls;
}

function useSingleObjectUrl(file: File | null): string | null {
  const url = useMemo(() => {
    if (!file || typeof URL.createObjectURL !== "function") return null;
    return URL.createObjectURL(file);
  }, [file]);

  useEffect(() => {
    return () => {
      if (url && typeof URL.revokeObjectURL === "function") {
        URL.revokeObjectURL(url);
      }
    };
  }, [url]);

  return url;
}

export default function ArtworksTab({
  artworks,
  seriesList,
  activeProvider,
  loading,
  onRefresh,
  onNavigate,
  onUnauthorized,
}: ArtworksTabProps) {
  const [search, setSearch] = useState("");
  const [showAddForm, setShowAddForm] = useState(false);
  const [showSeriesManager, setShowSeriesManager] = useState(false);
  const [previewAsset, setPreviewAsset] = useState<PreviewAsset | null>(null);

  // Add Artwork form state
  const [newTitle, setNewTitle] = useState("");
  const [newSlug, setNewSlug] = useState("");
  const [newSeriesChoice, setNewSeriesChoice] = useState("");
  const [newSeriesName, setNewSeriesName] = useState("");
  const [newSeriesDescription, setNewSeriesDescription] = useState("");
  const [newMedium, setNewMedium] = useState("");
  const [newLocation, setNewLocation] = useState("");
  const [newStory, setNewStory] = useState("");
  const [newTimelapseUrl, setNewTimelapseUrl] = useState("");
  const [newTimelapseFile, setNewTimelapseFile] = useState<File | null>(null);
  const [newRefPhotoFile, setNewRefPhotoFile] = useState<File | null>(null);
  const [newRefPhotoCaption, setNewRefPhotoCaption] = useState("");
  const [newExternalUrl, setNewExternalUrl] = useState("");
  const [newFiles, setNewFiles] = useState<File[]>([]);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const newFilePreviews = useObjectUrls(newFiles);
  const newTimelapsePreview = useSingleObjectUrl(newTimelapseFile);
  const newRefPhotoPreview = useSingleObjectUrl(newRefPhotoFile);

  // Inline edit panel state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editSlug, setEditSlug] = useState("");
  const [editSeriesChoice, setEditSeriesChoice] = useState("");
  const [editNewSeriesName, setEditNewSeriesName] = useState("");
  const [editSeriesDescription, setEditSeriesDescription] = useState("");
  const [editMedium, setEditMedium] = useState("");
  const [editLocation, setEditLocation] = useState("");
  const [editStory, setEditStory] = useState("");
  const [editTimelapseUrl, setEditTimelapseUrl] = useState("");
  const [editTimelapseError, setEditTimelapseError] = useState<string | null>(
    null,
  );
  const [editRefPhotoUrl, setEditRefPhotoUrl] = useState("");
  const [editRefPhotoCaption, setEditRefPhotoCaption] = useState("");
  const [editRefPhotoError, setEditRefPhotoError] = useState<string | null>(
    null,
  );
  const [editExternalUrl, setEditExternalUrl] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [uploadingTimelapse, setUploadingTimelapse] = useState(false);
  const [uploadingRefPhoto, setUploadingRefPhoto] = useState(false);
  const [uploadingRefs, setUploadingRefs] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const seriesById = useMemo(() => {
    const map = new Map<string, AdminSeries>();
    for (const s of seriesList) {
      map.set(s.id, s);
    }
    return map;
  }, [seriesList]);

  useEffect(() => {
    setEditTimelapseError(null);
  }, [editTimelapseUrl]);

  useEffect(() => {
    setEditRefPhotoError(null);
  }, [editRefPhotoUrl]);

  const handleApiError = (err: unknown, fallback: string) => {
    if (err instanceof ApiError && err.status === 401) {
      onUnauthorized();
      return;
    }
    setActionError(err instanceof Error ? err.message : fallback);
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return artworks;
    return artworks.filter(
      (a) =>
        a.title.toLowerCase().includes(q) ||
        a.slug.toLowerCase().includes(q) ||
        (a.seriesName?.toLowerCase().includes(q) ?? false) ||
        (a.medium?.toLowerCase().includes(q) ?? false) ||
        (a.location?.toLowerCase().includes(q) ?? false),
    );
  }, [artworks, search]);

  const openStoryPreview = (slug: string) => {
    onNavigate(`/art/${encodeURIComponent(slug)}`, {
      state: { trackView: false, storySource: "direct" },
    });
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) {
      setCreateError("Title is required.");
      return;
    }
    if (newFiles.length === 0) {
      setCreateError("Select at least one reference image.");
      return;
    }
    if (newSeriesChoice === NEW_SERIES_VALUE && !newSeriesName.trim()) {
      setCreateError("Enter a name for the new series.");
      return;
    }

    setCreating(true);
    setCreateError(null);
    try {
      await createAdminArtwork({
        title: newTitle.trim(),
        slug: newSlug.trim() || undefined,
        story: newStory,
        externalUrl: newExternalUrl.trim() || undefined,
        seriesId:
          newSeriesChoice && newSeriesChoice !== NEW_SERIES_VALUE
            ? newSeriesChoice
            : undefined,
        seriesName:
          newSeriesChoice === NEW_SERIES_VALUE
            ? newSeriesName.trim()
            : undefined,
        seriesDescription:
          newSeriesChoice === NEW_SERIES_VALUE
            ? newSeriesDescription
            : undefined,
        medium: newMedium.trim() || undefined,
        location: newLocation.trim() || undefined,
        timelapseUrl: newTimelapseUrl.trim() || undefined,
        timelapseFile: newTimelapseFile ?? undefined,
        referencePhotoFile: newRefPhotoFile ?? undefined,
        referencePhotoCaption: newRefPhotoCaption.trim() || undefined,
        images: newFiles,
      });
      setNewTitle("");
      setNewSlug("");
      setNewSeriesChoice("");
      setNewSeriesName("");
      setNewSeriesDescription("");
      setNewMedium("");
      setNewLocation("");
      setNewStory("");
      setNewTimelapseUrl("");
      setNewTimelapseFile(null);
      setNewRefPhotoFile(null);
      setNewRefPhotoCaption("");
      setNewExternalUrl("");
      setNewFiles([]);
      setShowAddForm(false);
      setActionMessage("Created artwork and indexed reference images.");
      await onRefresh();
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setCreateError(
        err instanceof Error ? err.message : "Failed to create artwork.",
      );
    } finally {
      setCreating(false);
    }
  };

  const populateEditor = (artwork: AdminArtwork) => {
    setEditTitle(artwork.title);
    setEditSlug(artwork.slug);
    setEditSeriesChoice(artwork.seriesId ?? "");
    setEditNewSeriesName("");
    const currentSeriesDesc = artwork.seriesId
      ? seriesById.get(artwork.seriesId)?.description ??
        artwork.seriesDescription ??
        ""
      : "";
    setEditSeriesDescription(currentSeriesDesc);
    setEditMedium(artwork.medium ?? "");
    setEditLocation(artwork.location ?? "");
    setEditStory(artwork.story);
    setEditTimelapseUrl(artwork.timelapseUrl ?? "");
    setEditTimelapseError(null);
    setEditRefPhotoUrl(artwork.referencePhotoUrl ?? "");
    setEditRefPhotoCaption(artwork.referencePhotoCaption ?? "");
    setEditRefPhotoError(null);
    setEditExternalUrl(artwork.externalUrl ?? "");
  };

  const openEditor = (artwork: AdminArtwork) => {
    if (editingId === artwork.id) {
      setEditingId(null);
      setActionMessage(null);
      setActionError(null);
      return;
    }
    setEditingId(artwork.id);
    populateEditor(artwork);
    setActionMessage(null);
    setActionError(null);
  };

  const isArtworkDirty = (artwork: AdminArtwork): boolean => {
    if (editingId !== artwork.id) return false;
    const savedSeriesDesc = artwork.seriesId
      ? seriesById.get(artwork.seriesId)?.description ??
        artwork.seriesDescription ??
        ""
      : "";
    return (
      editTitle !== artwork.title ||
      editSlug !== artwork.slug ||
      editSeriesChoice !== (artwork.seriesId ?? "") ||
      editNewSeriesName !== "" ||
      (editSeriesChoice !== "" && editSeriesDescription !== savedSeriesDesc) ||
      editMedium !== (artwork.medium ?? "") ||
      editLocation !== (artwork.location ?? "") ||
      editStory !== artwork.story ||
      editTimelapseUrl !== (artwork.timelapseUrl ?? "") ||
      editRefPhotoUrl !== (artwork.referencePhotoUrl ?? "") ||
      editRefPhotoCaption !== (artwork.referencePhotoCaption ?? "") ||
      editExternalUrl !== (artwork.externalUrl ?? "")
    );
  };

  const handleEditSeriesChange = (value: string) => {
    setEditSeriesChoice(value);
    if (!value || value === NEW_SERIES_VALUE) {
      setEditSeriesDescription("");
      return;
    }
    const existingSeries = seriesById.get(value);
    setEditSeriesDescription(existingSeries?.description ?? "");
  };

  const handleSaveEdit = async (artworkId: string) => {
    if (!editTitle.trim()) {
      setActionError("Title is required.");
      return;
    }
    if (editSeriesChoice === NEW_SERIES_VALUE && !editNewSeriesName.trim()) {
      setActionError("Enter a name for the new series.");
      return;
    }
    setSavingEdit(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const patch: Parameters<typeof updateAdminArtwork>[1] = {
        title: editTitle.trim(),
        slug: editSlug.trim(),
        story: editStory,
        medium: editMedium.trim(),
        location: editLocation.trim(),
        timelapseUrl: editTimelapseUrl.trim() ? editTimelapseUrl.trim() : null,
        referencePhotoUrl: editRefPhotoUrl.trim()
          ? editRefPhotoUrl.trim()
          : null,
        referencePhotoCaption: editRefPhotoCaption.trim(),
        externalUrl: editExternalUrl.trim() ? editExternalUrl.trim() : null,
      };

      if (editSeriesChoice === NEW_SERIES_VALUE) {
        patch.seriesName = editNewSeriesName.trim();
        patch.seriesDescription = editSeriesDescription;
      } else {
        patch.seriesId = editSeriesChoice || null;
        if (editSeriesChoice) {
          const existingSeries = seriesById.get(editSeriesChoice);
          if (
            existingSeries &&
            editSeriesDescription !== existingSeries.description
          ) {
            await updateAdminSeries(editSeriesChoice, {
              description: editSeriesDescription,
            });
          }
        }
      }

      const res = await updateAdminArtwork(artworkId, patch);
      setEditSlug(res.artwork.slug);
      setEditTitle(res.artwork.title);
      setEditSeriesChoice(res.artwork.seriesId ?? "");
      setEditNewSeriesName("");
      setEditSeriesDescription(res.artwork.seriesDescription ?? "");
      setEditMedium(res.artwork.medium ?? "");
      setEditLocation(res.artwork.location ?? "");
      setEditStory(res.artwork.story);
      setEditTimelapseUrl(res.artwork.timelapseUrl ?? "");
      setEditRefPhotoUrl(res.artwork.referencePhotoUrl ?? "");
      setEditRefPhotoCaption(res.artwork.referencePhotoCaption ?? "");
      setEditExternalUrl(res.artwork.externalUrl ?? "");
      setActionMessage("Saved artwork details.");
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to update artwork.");
    } finally {
      setSavingEdit(false);
    }
  };

  const handleUploadTimelapse = async (
    artworkId: string,
    files: FileList | null,
  ) => {
    const file = files?.[0];
    if (!file) return;
    setUploadingTimelapse(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await uploadAdminArtworkTimelapse(artworkId, file);
      setEditTimelapseUrl(res.artwork.timelapseUrl ?? "");
      setEditTimelapseError(null);
      setActionMessage("Uploaded timelapse video.");
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to upload timelapse video.");
    } finally {
      setUploadingTimelapse(false);
    }
  };

  const handleUploadReferencePhoto = async (
    artworkId: string,
    files: FileList | null,
  ) => {
    const file = files?.[0];
    if (!file) return;
    setUploadingRefPhoto(true);
    setActionError(null);
    setActionMessage(null);
    try {
      const res = await uploadAdminArtworkReferencePhoto(
        artworkId,
        file,
        editRefPhotoCaption.trim(),
      );
      setEditRefPhotoUrl(res.artwork.referencePhotoUrl ?? "");
      setEditRefPhotoError(null);
      setActionMessage("Uploaded reference photo.");
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to upload reference photo.");
    } finally {
      setUploadingRefPhoto(false);
    }
  };

  const handleDeleteArtwork = async (artwork: AdminArtwork) => {
    if (
      !window.confirm(
        `Delete "${artwork.title}" and all its reference images?`,
      )
    ) {
      return;
    }
    setActionError(null);
    try {
      await deleteAdminArtwork(artwork.id);
      if (editingId === artwork.id) setEditingId(null);
      setActionMessage(`Deleted "${artwork.title}".`);
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to delete artwork.");
    }
  };

  const handleSetPrimary = async (artworkId: string, imageId: string) => {
    setActionError(null);
    try {
      await updateAdminArtwork(artworkId, { primaryImageId: imageId });
      setActionMessage("Updated primary cover image.");
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to set primary image.");
    }
  };

  const handleDeleteImage = async (imageId: string) => {
    if (!window.confirm("Remove this reference image?")) return;
    setActionError(null);
    try {
      await deleteAdminImage(imageId);
      setActionMessage("Removed reference image.");
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to remove image.");
    }
  };

  const handleAddReferenceImages = async (
    artworkId: string,
    files: FileList | null,
  ) => {
    if (!files || files.length === 0) return;
    setUploadingRefs(true);
    setActionError(null);
    setActionMessage(null);
    try {
      await addAdminArtworkImages(artworkId, Array.from(files));
      setActionMessage(`Added ${files.length} reference image(s).`);
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to add reference images.");
    } finally {
      setUploadingRefs(false);
    }
  };

  const safeNewTimelapseUrl =
    newTimelapsePreview ?? safeAssetUrl(newTimelapseUrl);

  return (
    <section className="admin-section">
      <div className="admin-toolbar">
        <input
          type="search"
          className="input"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter artworks…"
          aria-label="Filter artworks"
        />
        <button
          type="button"
          className="btn btn-secondary"
          onClick={() => setShowSeriesManager((prev) => !prev)}
        >
          <Layers size={15} strokeWidth={1.75} aria-hidden="true" />
          Series ({seriesList.length})
        </button>
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => {
            setShowAddForm((prev) => !prev);
            setCreateError(null);
          }}
        >
          {showAddForm ? "Close" : "+ Add artwork"}
        </button>
      </div>

      {activeProvider && (
        <p className="muted-text small-note">
          Active embedding provider: <strong>{activeProvider}</strong>
        </p>
      )}

      {showSeriesManager && (
        <SeriesManager
          seriesList={seriesList}
          onRefresh={onRefresh}
          onFilterBySeries={(name) => setSearch(name)}
          onUnauthorized={onUnauthorized}
          onClose={() => setShowSeriesManager(false)}
        />
      )}

      {showAddForm && (
        <form className="card admin-form" onSubmit={handleCreateSubmit}>
          <h2>Add artwork</h2>
          {createError && (
            <div className="alert alert-error" role="alert">
              {createError}
            </div>
          )}

          <div className="form-grid-2">
            <label className="field">
              <span>Title *</span>
              <input
                type="text"
                className="input"
                required
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="e.g. Drifting Above"
              />
            </label>

            <label className="field">
              <span>Slug (optional)</span>
              <input
                type="text"
                className="input"
                value={newSlug}
                onChange={(e) => setNewSlug(e.target.value)}
                placeholder="auto-generated from title if empty"
              />
            </label>
          </div>

          <label className="field">
            <span>Series</span>
            <select
              className="input"
              value={newSeriesChoice}
              onChange={(e) => setNewSeriesChoice(e.target.value)}
            >
              <option value="">No series</option>
              {seriesList.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
              <option value={NEW_SERIES_VALUE}>+ New series…</option>
            </select>
          </label>

          {newSeriesChoice === NEW_SERIES_VALUE && (
            <div className="card admin-form">
              <label className="field">
                <span>New series name *</span>
                <input
                  type="text"
                  className="input"
                  value={newSeriesName}
                  onChange={(e) => setNewSeriesName(e.target.value)}
                  placeholder="e.g. Small Guy, Big Sky"
                />
              </label>
              <label className="field">
                <span>About the series</span>
                <textarea
                  className="input textarea"
                  rows={3}
                  value={newSeriesDescription}
                  onChange={(e) => setNewSeriesDescription(e.target.value)}
                  placeholder="Shared description shown on Chapter 2 for all pieces in this series…"
                />
              </label>
            </div>
          )}

          <div className="form-grid-2">
            <label className="field">
              <span>Medium (optional)</span>
              <input
                type="text"
                className="input"
                value={newMedium}
                onChange={(e) => setNewMedium(e.target.value)}
                placeholder="e.g. Crayon, ink, watercolor"
              />
            </label>

            <label className="field">
              <span>Location (optional)</span>
              <input
                type="text"
                className="input"
                value={newLocation}
                onChange={(e) => setNewLocation(e.target.value)}
                placeholder="e.g. Philippines"
              />
            </label>
          </div>

          <label className="field">
            <span>Story</span>
            <textarea
              className="input textarea"
              rows={4}
              value={newStory}
              onChange={(e) => setNewStory(e.target.value)}
              placeholder="The story behind this illustration…"
            />
          </label>

          <div className="form-grid-2">
            <label className="field">
              <span>Timelapse URL (optional)</span>
              <input
                type="url"
                className="input"
                value={newTimelapseUrl}
                onChange={(e) => setNewTimelapseUrl(e.target.value)}
                placeholder="https://… (.mp4 or .webm)"
              />
            </label>

            <label className="field">
              <span>Or upload timelapse video (.mp4 / .webm)</span>
              <input
                type="file"
                accept="video/mp4,video/webm,.mp4,.webm"
                onChange={(e) =>
                  setNewTimelapseFile(e.target.files?.[0] ?? null)
                }
              />
            </label>
          </div>

          {safeNewTimelapseUrl && (
            <div className="admin-asset-preview">
              <video
                src={safeNewTimelapseUrl}
                controls
                playsInline
                preload="metadata"
                className="admin-asset-video"
              />
              <div className="admin-asset-preview-meta">
                <span className="muted-text small-note">
                  {newTimelapseFile ? newTimelapseFile.name : newTimelapseUrl}
                </span>
                {newTimelapseFile && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => setNewTimelapseFile(null)}
                  >
                    Clear file
                  </button>
                )}
              </div>
            </div>
          )}

          <div className="form-grid-2">
            <label className="field">
              <span>Reference photo (optional, e.g. sky)</span>
              <input
                type="file"
                accept="image/*"
                onChange={(e) =>
                  setNewRefPhotoFile(e.target.files?.[0] ?? null)
                }
              />
            </label>

            <label className="field">
              <span>Reference photo caption (optional)</span>
              <input
                type="text"
                className="input"
                value={newRefPhotoCaption}
                onChange={(e) => setNewRefPhotoCaption(e.target.value)}
                placeholder="e.g. Evening sky over Manila"
              />
            </label>
          </div>

          {newRefPhotoPreview && (
            <div className="admin-asset-preview admin-asset-preview-row">
              <button
                type="button"
                className="admin-thumb-button"
                aria-label="Preview selected reference photo"
                onClick={() =>
                  setPreviewAsset({
                    kind: "image",
                    src: newRefPhotoPreview,
                    title: newRefPhotoFile?.name ?? "Reference photo",
                    caption: newRefPhotoCaption || undefined,
                  })
                }
              >
                <img
                  src={newRefPhotoPreview}
                  alt="Selected reference photo preview"
                  className="admin-asset-image"
                />
              </button>
              <div className="admin-asset-preview-meta">
                <span className="muted-text small-note">
                  {newRefPhotoFile?.name}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setNewRefPhotoFile(null)}
                >
                  Clear photo
                </button>
              </div>
            </div>
          )}

          <label className="field">
            <span>External URL (optional)</span>
            <input
              type="url"
              className="input"
              value={newExternalUrl}
              onChange={(e) => setNewExternalUrl(e.target.value)}
              placeholder="https://…"
            />
          </label>

          <label className="field">
            <span>Reference images (1 or more) *</span>
            <input
              type="file"
              accept="image/*"
              multiple
              onChange={(e) =>
                setNewFiles(e.target.files ? Array.from(e.target.files) : [])
              }
            />
            {newFiles.length > 0 && (
              <small className="muted-text">
                {newFiles.length} file(s) selected
              </small>
            )}
          </label>

          {newFiles.length > 0 && (
            <div className="admin-selected-grid">
              {newFiles.map((file, idx) => {
                const preview = newFilePreviews[idx];
                return (
                  <div
                    key={`${file.name}-${idx}`}
                    className="admin-selected-item"
                  >
                    {preview && (
                      <button
                        type="button"
                        className="admin-thumb-button"
                        aria-label={`Preview ${file.name}`}
                        onClick={() =>
                          setPreviewAsset({
                            kind: "image",
                            src: preview,
                            title: file.name,
                            badges:
                              idx === 0
                                ? [{ label: "Primary", tone: "ok" }]
                                : undefined,
                          })
                        }
                      >
                        <img
                          src={preview}
                          alt={file.name}
                          className="admin-selected-thumb"
                        />
                      </button>
                    )}
                    <div className="admin-selected-footer">
                      <span className="muted-text small-note admin-selected-name">
                        {file.name}
                      </span>
                      <button
                        type="button"
                        className="btn-icon"
                        aria-label={`Remove ${file.name}`}
                        onClick={() =>
                          setNewFiles((prev) =>
                            prev.filter((_, i) => i !== idx),
                          )
                        }
                      >
                        <X size={13} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="form-actions">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={creating}
            >
              {creating ? "Creating and indexing…" : "Create artwork"}
            </button>
          </div>
        </form>
      )}

      {!editingId && actionError && (
        <div className="alert alert-error" role="alert">
          {actionError}
        </div>
      )}
      {!editingId && actionMessage && (
        <div className="alert alert-ok" role="status">
          {actionMessage}
        </div>
      )}

      {loading && artworks.length === 0 ? (
        <div className="card">
          <p className="muted-text">Loading artworks…</p>
        </div>
      ) : filtered.length === 0 ? (
        <div className="card empty-state">
          <p className="muted-text">No artworks found.</p>
        </div>
      ) : (
        <div className="admin-artwork-list">
          {filtered.map((art) => {
            const hasStale = art.referenceImages.some((r) => r.isStale);
            const isEditing = editingId === art.id;
            const dirty = isArtworkDirty(art);
            const coverSrc = art.imageUrl || art.thumbUrl || null;
            const editSafeTimelapse = safeAssetUrl(editTimelapseUrl);
            const editSafeRefPhoto = safeAssetUrl(editRefPhotoUrl);
            const editSafeExternal = safeExternalUrl(editExternalUrl);
            const savedTimelapseUrl = art.timelapseUrl ?? "";
            const savedRefPhotoUrl = art.referencePhotoUrl ?? "";
            const urlDirty =
              editTimelapseUrl !== savedTimelapseUrl ||
              editRefPhotoUrl !== savedRefPhotoUrl;

            return (
              <div key={art.id} className="card admin-artwork-card">
                <div className="admin-artwork-row">
                  <div className="admin-artwork-thumb-wrap">
                    {coverSrc ? (
                      <button
                        type="button"
                        className="admin-thumb-button"
                        aria-label={`Preview ${art.title} cover image`}
                        onClick={() =>
                          setPreviewAsset({
                            kind: "image",
                            src: coverSrc,
                            title: art.title,
                            subtitle: `/${art.slug}`,
                            badges: hasStale
                              ? [{ label: "Stale embedding", tone: "warn" }]
                              : undefined,
                          })
                        }
                      >
                        <img
                          src={art.thumbUrl || art.imageUrl || ""}
                          alt={art.title}
                          className="admin-artwork-thumb"
                        />
                      </button>
                    ) : (
                      <div className="admin-artwork-thumb placeholder">
                        No img
                      </div>
                    )}
                  </div>

                  <div className="admin-artwork-info">
                    <div className="admin-artwork-title-row">
                      <strong>{art.title}</strong>
                      {art.seriesName && (
                        <span className="badge">{art.seriesName}</span>
                      )}
                      {hasStale && (
                        <span className="badge badge-warn">
                          Stale embedding
                        </span>
                      )}
                    </div>
                    <div className="muted-text small-note mono-meta admin-artwork-meta">
                      <span>
                        /{art.slug} · {art.viewCount} views · {art.scanCount}{" "}
                        scans · {art.referenceImages.length} ref(s)
                      </span>
                      {art.timelapseUrl && (
                        <span className="admin-media-flag" title="Has timelapse">
                          <Film size={12} strokeWidth={1.75} aria-hidden="true" />
                          Timelapse
                        </span>
                      )}
                      {art.referencePhotoUrl && (
                        <span
                          className="admin-media-flag"
                          title="Has reference photo"
                        >
                          <ImageIcon
                            size={12}
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                          Ref photo
                        </span>
                      )}
                      {art.externalUrl && (
                        <span
                          className="admin-media-flag"
                          title="Has external link"
                        >
                          <Link2
                            size={12}
                            strokeWidth={1.75}
                            aria-hidden="true"
                          />
                          Link
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="admin-artwork-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      aria-label={`Preview ${art.title}`}
                      onClick={() => openStoryPreview(art.slug)}
                    >
                      <Eye size={14} strokeWidth={1.75} aria-hidden="true" />
                      Preview
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      aria-expanded={isEditing}
                      aria-label={
                        isEditing ? `Close ${art.title} editor` : `Edit ${art.title}`
                      }
                      onClick={() => openEditor(art)}
                    >
                      {isEditing ? "Close" : "Edit"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      onClick={() => handleDeleteArtwork(art)}
                    >
                      Delete
                    </button>
                  </div>
                </div>

                {isEditing && (
                  <div className="admin-edit-panel">
                    {actionError && (
                      <div className="alert alert-error" role="alert">
                        {actionError}
                      </div>
                    )}
                    {actionMessage && (
                      <div className="alert alert-ok" role="status">
                        {actionMessage}
                      </div>
                    )}

                    <div className="admin-form">
                      <div className="section-header-row">
                        <h3>Artwork details</h3>
                        <div className="admin-artwork-actions">
                          {dirty && (
                            <span className="badge badge-warn">
                              Unsaved changes
                            </span>
                          )}
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => openStoryPreview(art.slug)}
                            title={
                              dirty
                                ? "Preview last saved version on the public story page"
                                : "Preview on the public story page"
                            }
                          >
                            <Eye
                              size={14}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                            Preview story
                          </button>
                          <a
                            href={`/art/${encodeURIComponent(art.slug)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="btn btn-secondary btn-sm"
                          >
                            <ExternalLink
                              size={14}
                              strokeWidth={1.75}
                              aria-hidden="true"
                            />
                            New tab
                          </a>
                        </div>
                      </div>

                      <div className="form-grid-2">
                        <label className="field">
                          <span>Title</span>
                          <input
                            type="text"
                            className="input"
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                          />
                        </label>

                        <label className="field">
                          <span>Slug</span>
                          <input
                            type="text"
                            className="input"
                            value={editSlug}
                            onChange={(e) => setEditSlug(e.target.value)}
                          />
                        </label>
                      </div>

                      <label className="field">
                        <span>Series</span>
                        <select
                          className="input"
                          value={editSeriesChoice}
                          onChange={(e) =>
                            handleEditSeriesChange(e.target.value)
                          }
                        >
                          <option value="">No series</option>
                          {seriesList.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                          <option value={NEW_SERIES_VALUE}>
                            + New series…
                          </option>
                        </select>
                      </label>

                      {editSeriesChoice === NEW_SERIES_VALUE && (
                        <label className="field">
                          <span>New series name *</span>
                          <input
                            type="text"
                            className="input"
                            value={editNewSeriesName}
                            onChange={(e) =>
                              setEditNewSeriesName(e.target.value)
                            }
                            placeholder="e.g. Test Series"
                          />
                        </label>
                      )}

                      {editSeriesChoice && (
                        <label className="field">
                          <span>About the series</span>
                          <textarea
                            className="input textarea"
                            rows={3}
                            value={editSeriesDescription}
                            onChange={(e) =>
                              setEditSeriesDescription(e.target.value)
                            }
                            placeholder="Shared description for this series…"
                          />
                        </label>
                      )}

                      <div className="form-grid-2">
                        <label className="field">
                          <span>Medium</span>
                          <input
                            type="text"
                            className="input"
                            value={editMedium}
                            onChange={(e) => setEditMedium(e.target.value)}
                            placeholder="e.g. Crayon, ink, watercolor"
                          />
                        </label>

                        <label className="field">
                          <span>Location</span>
                          <input
                            type="text"
                            className="input"
                            value={editLocation}
                            onChange={(e) => setEditLocation(e.target.value)}
                            placeholder="e.g. Philippines"
                          />
                        </label>
                      </div>

                      <label className="field">
                        <span>Story</span>
                        <textarea
                          className="input textarea"
                          rows={4}
                          value={editStory}
                          onChange={(e) => setEditStory(e.target.value)}
                        />
                      </label>

                      <label className="field">
                        <span>External URL</span>
                        <div className="admin-inline-field">
                          <input
                            type="url"
                            className="input"
                            value={editExternalUrl}
                            onChange={(e) =>
                              setEditExternalUrl(e.target.value)
                            }
                            placeholder="https://…"
                          />
                          {editSafeExternal && (
                            <a
                              href={editSafeExternal}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="btn btn-secondary btn-sm"
                            >
                              <ExternalLink
                                size={14}
                                strokeWidth={1.75}
                                aria-hidden="true"
                              />
                              Open
                            </a>
                          )}
                        </div>
                      </label>

                      <div className="admin-media-editor">
                        <div className="section-header-row">
                          <h3>Story media</h3>
                          {urlDirty && (
                            <span className="muted-text small-note">
                              Save changes to persist URL edits or removals.
                            </span>
                          )}
                        </div>

                        <div className="admin-media-grid">
                          <div className="admin-media-card">
                            <div className="admin-media-card-head">
                              <strong>Timelapse video</strong>
                              {editSafeTimelapse && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() =>
                                    setPreviewAsset({
                                      kind: "video",
                                      src: editSafeTimelapse,
                                      title: `${art.title} — Timelapse`,
                                      subtitle: editTimelapseUrl,
                                    })
                                  }
                                >
                                  <Maximize2
                                    size={13}
                                    strokeWidth={1.75}
                                    aria-hidden="true"
                                  />
                                  Expand
                                </button>
                              )}
                            </div>

                            {editSafeTimelapse ? (
                              editTimelapseError ? (
                                <div className="admin-asset-empty">
                                  <span className="muted-text small-note">
                                    {editTimelapseError}
                                  </span>
                                  <a
                                    href={editSafeTimelapse}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="btn-link small-note"
                                  >
                                    Open video URL
                                  </a>
                                </div>
                              ) : (
                                <video
                                  src={editSafeTimelapse}
                                  controls
                                  playsInline
                                  preload="metadata"
                                  className="admin-asset-video"
                                  onError={() =>
                                    setEditTimelapseError(
                                      "Preview unavailable inline for this URL.",
                                    )
                                  }
                                />
                              )
                            ) : (
                              <div className="admin-asset-empty">
                                <Film
                                  size={16}
                                  strokeWidth={1.5}
                                  aria-hidden="true"
                                />
                                <span className="muted-text small-note">
                                  No timelapse attached
                                </span>
                              </div>
                            )}

                            <label className="field">
                              <span>Timelapse URL</span>
                              <div className="admin-inline-field">
                                <input
                                  type="text"
                                  className="input"
                                  value={editTimelapseUrl}
                                  onChange={(e) =>
                                    setEditTimelapseUrl(e.target.value)
                                  }
                                  placeholder="https://… or /media/…"
                                />
                                {editTimelapseUrl && (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    aria-label="Clear timelapse URL"
                                    onClick={() => setEditTimelapseUrl("")}
                                  >
                                    Clear
                                  </button>
                                )}
                              </div>
                            </label>

                            <label className="field">
                              <span>
                                {editTimelapseUrl
                                  ? "Replace timelapse (.mp4 / .webm)"
                                  : "Upload timelapse (.mp4 / .webm)"}
                              </span>
                              <input
                                type="file"
                                accept="video/mp4,video/webm,.mp4,.webm"
                                disabled={uploadingTimelapse}
                                onChange={(e) => {
                                  void handleUploadTimelapse(
                                    art.id,
                                    e.target.files,
                                  );
                                  e.target.value = "";
                                }}
                              />
                              {uploadingTimelapse && (
                                <small className="muted-text">
                                  Uploading video…
                                </small>
                              )}
                            </label>
                          </div>

                          <div className="admin-media-card">
                            <div className="admin-media-card-head">
                              <strong>Reference photo</strong>
                              {editSafeRefPhoto && (
                                <button
                                  type="button"
                                  className="btn btn-secondary btn-sm"
                                  onClick={() =>
                                    setPreviewAsset({
                                      kind: "image",
                                      src: editSafeRefPhoto,
                                      title: `${art.title} — Reference photo`,
                                      subtitle: editRefPhotoUrl,
                                      caption: editRefPhotoCaption || undefined,
                                    })
                                  }
                                >
                                  <Maximize2
                                    size={13}
                                    strokeWidth={1.75}
                                    aria-hidden="true"
                                  />
                                  Expand
                                </button>
                              )}
                            </div>

                            {editSafeRefPhoto ? (
                              editRefPhotoError ? (
                                <div className="admin-asset-empty">
                                  <span className="muted-text small-note">
                                    {editRefPhotoError}
                                  </span>
                                  <a
                                    href={editSafeRefPhoto}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="btn-link small-note"
                                  >
                                    Open photo URL
                                  </a>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="admin-media-preview-btn"
                                  aria-label="Preview reference photo full size"
                                  onClick={() =>
                                    setPreviewAsset({
                                      kind: "image",
                                      src: editSafeRefPhoto,
                                      title: `${art.title} — Reference photo`,
                                      subtitle: editRefPhotoUrl,
                                      caption: editRefPhotoCaption || undefined,
                                    })
                                  }
                                >
                                  <img
                                    src={editSafeRefPhoto}
                                    alt={
                                      editRefPhotoCaption ||
                                      `${art.title} reference photo`
                                    }
                                    className="admin-asset-image-wide"
                                    onError={() =>
                                      setEditRefPhotoError(
                                        "Could not load image preview.",
                                      )
                                    }
                                  />
                                </button>
                              )
                            ) : (
                              <div className="admin-asset-empty">
                                <ImageIcon
                                  size={16}
                                  strokeWidth={1.5}
                                  aria-hidden="true"
                                />
                                <span className="muted-text small-note">
                                  No reference photo attached
                                </span>
                              </div>
                            )}

                            <label className="field">
                              <span>Reference photo URL (optional, skies)</span>
                              <div className="admin-inline-field">
                                <input
                                  type="text"
                                  className="input"
                                  value={editRefPhotoUrl}
                                  onChange={(e) =>
                                    setEditRefPhotoUrl(e.target.value)
                                  }
                                  placeholder="https://… or /media/…"
                                />
                                {editRefPhotoUrl && (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    aria-label="Clear reference photo URL"
                                    onClick={() => setEditRefPhotoUrl("")}
                                  >
                                    Clear
                                  </button>
                                )}
                              </div>
                            </label>

                            <label className="field">
                              <span>
                                {editRefPhotoUrl
                                  ? "Replace reference photo"
                                  : "Upload reference photo (e.g. sky)"}
                              </span>
                              <input
                                type="file"
                                accept="image/*"
                                disabled={uploadingRefPhoto}
                                onChange={(e) => {
                                  void handleUploadReferencePhoto(
                                    art.id,
                                    e.target.files,
                                  );
                                  e.target.value = "";
                                }}
                              />
                              {uploadingRefPhoto && (
                                <small className="muted-text">
                                  Uploading photo…
                                </small>
                              )}
                            </label>

                            <label className="field">
                              <span>Reference photo caption (optional)</span>
                              <input
                                type="text"
                                className="input"
                                value={editRefPhotoCaption}
                                onChange={(e) =>
                                  setEditRefPhotoCaption(e.target.value)
                                }
                                placeholder="e.g. Sky photographed in Manila, 6:15pm"
                              />
                            </label>
                          </div>
                        </div>
                      </div>

                      <div className="form-actions">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={savingEdit}
                          onClick={() => handleSaveEdit(art.id)}
                        >
                          {savingEdit ? "Saving…" : "Save Changes"}
                        </button>
                        {dirty && (
                          <button
                            type="button"
                            className="btn btn-secondary"
                            disabled={savingEdit}
                            onClick={() => {
                              populateEditor(art);
                              setActionError(null);
                              setActionMessage(null);
                            }}
                          >
                            Reset
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn-secondary"
                          disabled={savingEdit}
                          onClick={() => openEditor(art)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>

                    <div className="ref-images-section">
                      <h3>Reference images ({art.referenceImages.length})</h3>
                      <div className="ref-images-grid">
                        {art.referenceImages.map((img, idx) => {
                          const isPrimary = art.primaryImageId === img.id;
                          const canRemove = art.referenceImages.length > 1;
                          const fullSrc = img.imageUrl || img.thumbUrl;
                          return (
                            <div key={img.id} className="ref-image-item">
                              <button
                                type="button"
                                className="admin-ref-preview-btn"
                                aria-label={`Preview reference image ${idx + 1} for ${art.title}`}
                                onClick={() =>
                                  setPreviewAsset({
                                    kind: "image",
                                    src: fullSrc,
                                    title: `${art.title} — Reference ${idx + 1}`,
                                    subtitle:
                                      img.embeddingModel ?? "unindexed",
                                    badges: [
                                      ...(isPrimary
                                        ? [
                                            {
                                              label: "Primary",
                                              tone: "ok" as const,
                                            },
                                          ]
                                        : []),
                                      ...(img.isStale
                                        ? [
                                            {
                                              label: "Stale",
                                              tone: "warn" as const,
                                            },
                                          ]
                                        : []),
                                    ],
                                    onSetPrimary: isPrimary
                                      ? undefined
                                      : () =>
                                          void handleSetPrimary(art.id, img.id),
                                    onRemove: () =>
                                      void handleDeleteImage(img.id),
                                    removeDisabled: !canRemove,
                                    removeTitle: !canRemove
                                      ? "Keep at least one reference image"
                                      : "Remove reference image",
                                  })
                                }
                              >
                                <img
                                  src={img.thumbUrl || img.imageUrl}
                                  alt={`Reference ${idx + 1}`}
                                  className="ref-image-thumb"
                                />
                              </button>
                              <div className="ref-image-meta">
                                <small className="muted-text">
                                  {img.embeddingModel ?? "unindexed"}
                                </small>
                                {img.isStale && (
                                  <span className="badge badge-warn">
                                    Stale
                                  </span>
                                )}
                                {isPrimary && (
                                  <span className="badge badge-ok">
                                    Primary
                                  </span>
                                )}
                              </div>
                              <div className="ref-image-btns">
                                {!isPrimary && (
                                  <button
                                    type="button"
                                    className="btn btn-secondary btn-sm"
                                    onClick={() =>
                                      handleSetPrimary(art.id, img.id)
                                    }
                                  >
                                    Set Primary
                                  </button>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-danger btn-sm"
                                  disabled={!canRemove}
                                  title={
                                    !canRemove
                                      ? "Keep at least one reference image"
                                      : "Remove reference image"
                                  }
                                  onClick={() => handleDeleteImage(img.id)}
                                >
                                  Remove
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      <label className="field add-refs-field">
                        <span>Add reference photos</span>
                        <input
                          type="file"
                          accept="image/*"
                          multiple
                          disabled={uploadingRefs}
                          onChange={(e) => {
                            void handleAddReferenceImages(
                              art.id,
                              e.target.files,
                            );
                            e.target.value = "";
                          }}
                        />
                        {uploadingRefs && (
                          <small className="muted-text">
                            Uploading & indexing…
                          </small>
                        )}
                      </label>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <AssetPreviewModal
        asset={previewAsset}
        onClose={() => setPreviewAsset(null)}
      />
    </section>
  );
}

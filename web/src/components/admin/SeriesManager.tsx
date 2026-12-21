import { useState } from "react";
import {
  ApiError,
  createAdminSeries,
  deleteAdminSeries,
  updateAdminSeries,
  type AdminSeries,
} from "../../api";

interface SeriesManagerProps {
  seriesList: AdminSeries[];
  onRefresh: () => Promise<void>;
  onFilterBySeries: (seriesName: string) => void;
  onUnauthorized: () => void;
  onClose: () => void;
}

export default function SeriesManager({
  seriesList,
  onRefresh,
  onFilterBySeries,
  onUnauthorized,
  onClose,
}: SeriesManagerProps) {
  const [newName, setNewName] = useState("");
  const [newSlug, setNewSlug] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [creating, setCreating] = useState(false);

  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editSlug, setEditSlug] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [savingId, setSavingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleApiError = (err: unknown, fallback: string) => {
    if (err instanceof ApiError && err.status === 401) {
      onUnauthorized();
      return;
    }
    setError(err instanceof Error ? err.message : fallback);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) {
      setError("Series name is required.");
      return;
    }
    setCreating(true);
    setError(null);
    setMessage(null);
    try {
      await createAdminSeries({
        name: newName.trim(),
        slug: newSlug.trim() || undefined,
        description: newDescription.trim(),
      });
      setNewName("");
      setNewSlug("");
      setNewDescription("");
      setMessage("Created series.");
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to create series.");
    } finally {
      setCreating(false);
    }
  };

  const startEdit = (series: AdminSeries) => {
    if (editingId === series.id) {
      setEditingId(null);
      return;
    }
    setEditingId(series.id);
    setEditName(series.name);
    setEditSlug(series.slug);
    setEditDescription(series.description);
    setError(null);
    setMessage(null);
  };

  const handleSave = async (seriesId: string) => {
    if (!editName.trim()) {
      setError("Series name is required.");
      return;
    }
    setSavingId(seriesId);
    setError(null);
    setMessage(null);
    try {
      await updateAdminSeries(seriesId, {
        name: editName.trim(),
        slug: editSlug.trim() || undefined,
        description: editDescription,
      });
      setEditingId(null);
      setMessage("Updated series.");
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to update series.");
    } finally {
      setSavingId(null);
    }
  };

  const handleDelete = async (series: AdminSeries) => {
    const suffix =
      series.artworkCount > 0
        ? ` ${series.artworkCount} artwork${series.artworkCount === 1 ? "" : "s"} will be unassigned.`
        : "";
    if (!window.confirm(`Delete series "${series.name}"?${suffix}`)) {
      return;
    }
    setDeletingId(series.id);
    setError(null);
    setMessage(null);
    try {
      await deleteAdminSeries(series.id);
      if (editingId === series.id) setEditingId(null);
      setMessage(`Deleted series "${series.name}".`);
      await onRefresh();
    } catch (err) {
      handleApiError(err, "Failed to delete series.");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="card admin-form admin-series-panel">
      <div className="section-header-row">
        <div>
          <h2>Series ({seriesList.length})</h2>
          <p className="muted-text small-note">
            Rename series, edit shared descriptions, or remove unused ones.
          </p>
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={onClose}
        >
          Close
        </button>
      </div>

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}
      {message && (
        <div className="alert alert-ok" role="status">
          {message}
        </div>
      )}

      {seriesList.length === 0 ? (
        <p className="muted-text small-note">
          No series yet. Create one below or assign one when editing an artwork.
        </p>
      ) : (
        <div className="admin-series-list">
          {seriesList.map((series) => {
            const isEditing = editingId === series.id;
            return (
              <div key={series.id} className="admin-series-item">
                <div className="admin-series-row">
                  <div className="admin-series-info">
                    <div className="admin-artwork-title-row">
                      <strong>{series.name}</strong>
                      <span className="mono-meta">/{series.slug}</span>
                      <button
                        type="button"
                        className="btn-link mono-meta"
                        onClick={() => onFilterBySeries(series.name)}
                        title="Filter artworks in this series"
                      >
                        {series.artworkCount} artwork
                        {series.artworkCount === 1 ? "" : "s"}
                      </button>
                    </div>
                    {series.description && !isEditing && (
                      <p className="muted-text small-note admin-series-desc">
                        {series.description}
                      </p>
                    )}
                  </div>
                  <div className="admin-artwork-actions">
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => startEdit(series)}
                    >
                      {isEditing ? "Cancel" : "Edit"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={deletingId === series.id}
                      onClick={() => void handleDelete(series)}
                    >
                      {deletingId === series.id ? "Deleting…" : "Delete"}
                    </button>
                  </div>
                </div>

                {isEditing && (
                  <div className="admin-series-edit admin-form">
                    <div className="form-grid-2">
                      <label className="field">
                        <span>Series name</span>
                        <input
                          type="text"
                          className="input"
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                        />
                      </label>
                      <label className="field">
                        <span>Series slug</span>
                        <input
                          type="text"
                          className="input"
                          value={editSlug}
                          onChange={(e) => setEditSlug(e.target.value)}
                        />
                      </label>
                    </div>
                    <label className="field">
                      <span>About the series</span>
                      <textarea
                        className="input textarea"
                        rows={3}
                        value={editDescription}
                        onChange={(e) => setEditDescription(e.target.value)}
                      />
                    </label>
                    <div className="form-actions">
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={savingId === series.id}
                        onClick={() => void handleSave(series.id)}
                      >
                        {savingId === series.id ? "Saving…" : "Save series"}
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setEditingId(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <form className="admin-series-create admin-form" onSubmit={handleCreate}>
        <h3>New series</h3>
        <div className="form-grid-2">
          <label className="field">
            <span>Name *</span>
            <input
              type="text"
              className="input"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="e.g. Small Guy, Big Sky"
            />
          </label>
          <label className="field">
            <span>Slug (optional)</span>
            <input
              type="text"
              className="input"
              value={newSlug}
              onChange={(e) => setNewSlug(e.target.value)}
              placeholder="auto-generated if empty"
            />
          </label>
        </div>
        <label className="field">
          <span>Description (optional)</span>
          <textarea
            className="input textarea"
            rows={2}
            value={newDescription}
            onChange={(e) => setNewDescription(e.target.value)}
            placeholder="Shared description shown on Chapter 2…"
          />
        </label>
        <div className="form-actions">
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={creating}
          >
            {creating ? "Creating…" : "Create series"}
          </button>
        </div>
      </form>
    </div>
  );
}

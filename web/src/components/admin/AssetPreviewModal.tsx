import { useEffect } from "react";
import { ExternalLink, X } from "lucide-react";

export interface PreviewAsset {
  kind: "image" | "video";
  src: string;
  title: string;
  subtitle?: string;
  caption?: string;
  badges?: Array<{ label: string; tone?: "default" | "ok" | "warn" }>;
  onSetPrimary?: () => void;
  onRemove?: () => void;
  removeDisabled?: boolean;
  removeTitle?: string;
}

interface AssetPreviewModalProps {
  asset: PreviewAsset | null;
  onClose: () => void;
}

export default function AssetPreviewModal({
  asset,
  onClose,
}: AssetPreviewModalProps) {
  useEffect(() => {
    if (!asset) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [asset, onClose]);

  if (!asset) return null;

  return (
    <div
      className="admin-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Preview ${asset.title}`}
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div className="admin-modal">
        <div className="admin-modal-header">
          <div className="admin-modal-title-wrap">
            <h2>{asset.title}</h2>
            {asset.subtitle && (
              <span className="mono-meta">{asset.subtitle}</span>
            )}
          </div>
          <div className="admin-modal-header-actions">
            <a
              href={asset.src}
              target="_blank"
              rel="noopener noreferrer"
              className="btn btn-secondary btn-sm"
            >
              <ExternalLink size={14} strokeWidth={1.75} aria-hidden="true" />
              Open file
            </a>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              aria-label="Close preview"
              onClick={onClose}
            >
              <X size={15} strokeWidth={1.75} aria-hidden="true" />
              Close
            </button>
          </div>
        </div>

        <div className="admin-modal-body">
          {asset.kind === "video" ? (
            <video
              src={asset.src}
              controls
              playsInline
              preload="metadata"
              className="admin-modal-media"
            />
          ) : (
            <img
              src={asset.src}
              alt={asset.title}
              className="admin-modal-media"
            />
          )}
        </div>

        {(asset.caption ||
          (asset.badges && asset.badges.length > 0) ||
          asset.onSetPrimary ||
          asset.onRemove) && (
          <div className="admin-modal-footer">
            <div className="admin-modal-meta">
              {asset.badges?.map((badge) => (
                <span
                  key={badge.label}
                  className={`badge${
                    badge.tone === "ok"
                      ? " badge-ok"
                      : badge.tone === "warn"
                        ? " badge-warn"
                        : ""
                  }`}
                >
                  {badge.label}
                </span>
              ))}
              {asset.caption && (
                <span className="muted-text small-note">{asset.caption}</span>
              )}
            </div>

            {(asset.onSetPrimary || asset.onRemove) && (
              <div className="admin-modal-actions">
                {asset.onSetPrimary && (
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => {
                      asset.onSetPrimary?.();
                      onClose();
                    }}
                  >
                    Set Primary
                  </button>
                )}
                {asset.onRemove && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={asset.removeDisabled}
                    title={asset.removeTitle}
                    onClick={() => {
                      asset.onRemove?.();
                      onClose();
                    }}
                  >
                    Remove
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

import { useEffect, useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import type { SiteConfig } from "../../siteConfig";
import {
  MAX_SITE_CONFIG_IMPORT_BYTES,
  SITE_CONFIG_EXPORT_FILENAME,
  parseSiteConfigImport,
  serializeSiteConfigExport,
} from "../../siteConfigTransfer";
import "./siteConfigTransfer.css";

interface SiteConfigTransferProps {
  /** The live config. Export downloads this, never the unsaved draft. */
  saved: SiteConfig;
  /** Import merges onto the draft so the preview updates before Save. */
  draft: SiteConfig;
  dirty: boolean;
  disabled?: boolean;
  onImport: (config: SiteConfig) => void;
}

/**
 * Backup and transfer for the site settings. Export is a download of
 * the saved config with no logo reference. Import loads a file into
 * the draft only. Nothing goes live until the admin saves, and the
 * current logo always stays in place.
 */
export default function SiteConfigTransfer({
  saved,
  draft,
  dirty,
  disabled = false,
  onImport,
}: SiteConfigTransferProps) {
  const [error, setError] = useState<string | null>(null);
  const [messages, setMessages] = useState<string[]>([]);

  // A new saved config means a save or logo change landed, so any
  // earlier transfer message no longer describes the current state.
  const savedRef = useRef(saved);
  useEffect(() => {
    if (savedRef.current !== saved) {
      savedRef.current = saved;
      setError(null);
      setMessages([]);
    }
  }, [saved]);

  const handleExport = () => {
    setError(null);
    const blob = new Blob([serializeSiteConfigExport(saved)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = SITE_CONFIG_EXPORT_FILENAME;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    setMessages([
      `Saved settings downloaded as ${SITE_CONFIG_EXPORT_FILENAME}. The logo file is not included.`,
    ]);
  };

  const handleImportFile = async (file: File) => {
    setError(null);
    setMessages([]);
    if (file.size > MAX_SITE_CONFIG_IMPORT_BYTES) {
      setError(
        "That file is too large to be a Placard settings file. Nothing was imported.",
      );
      return;
    }
    try {
      const text = await file.text();
      const result = parseSiteConfigImport(text, draft);
      onImport(result.config);
      setMessages([
        "Settings loaded into the draft. Nothing is live yet. Check the preview, then use Save changes to apply them.",
        ...result.notices,
      ]);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "That file could not be imported. Nothing was imported.",
      );
    }
  };

  return (
    <>
      <div className="section-header-row customize-section-head">
        <div className="customize-section-titles">
          <h2>Backup and transfer</h2>
          <p className="muted-text small-note">
            Keep a backup of your settings or move them to another Placard
          </p>
        </div>
      </div>

      <div className="customize-transfer-grid">
        <button
          type="button"
          className="customize-transfer-card"
          disabled={disabled}
          onClick={handleExport}
        >
          <span className="customize-transfer-card-title">
            <Download size={16} strokeWidth={1.75} aria-hidden="true" />
            Download settings
          </span>
          <span className="muted-text small-note">
            Downloads the saved settings as JSON. Unsaved draft edits are
            not included. The logo file is not included, so upload the
            logo again on the other Placard.
          </span>
        </button>

        <label
          className={`customize-transfer-card${disabled ? " is-disabled" : ""}`}
        >
          <span className="customize-transfer-card-title">
            <Upload size={16} strokeWidth={1.75} aria-hidden="true" />
            Import settings
          </span>
          <span className="muted-text small-note">
            Choose a settings JSON file. It loads into the draft for
            preview and nothing goes live until you save. Fields missing
            from the file keep their current draft values. Your current
            logo stays in place.
          </span>
          <input
            type="file"
            className="customize-transfer-file"
            accept="application/json,.json"
            aria-label="Import settings file"
            disabled={disabled}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void handleImportFile(file);
            }}
          />
        </label>
      </div>

      {dirty && (
        <p className="muted-text small-note" role="status">
          You have unsaved draft edits. Save first if they should be in
          the download.
        </p>
      )}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}
      {messages.map((message) => (
        <div key={message} className="alert alert-ok" role="status">
          {message}
        </div>
      ))}
    </>
  );
}

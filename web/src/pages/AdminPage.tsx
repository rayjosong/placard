import { useCallback, useEffect, useState } from "react";
import {
  BarChart3,
  Camera,
  Images,
  Palette,
  LogOut,
  ScanSearch,
  Upload,
} from "lucide-react";
import {
  ApiError,
  getAdminSession,
  listAdminArtworks,
  loginAdmin,
  logoutAdmin,
  type AdminArtwork,
  type AdminSeries,
} from "../api";
import CustomizeTab from "../components/admin/CustomizeTab";
import ArtworksTab from "../components/admin/ArtworksTab";
import BulkUploadTab from "../components/admin/BulkUploadTab";
import StatsTab from "../components/admin/StatsTab";
import type { RouteState } from "../lib/router";
import {
  clearAdminSessionHint,
  markAdminSessionHint,
} from "../lib/adminPreview";
import "../admin.css";

interface AdminPageProps {
  onNavigate: (
    to: string,
    options?: { replace?: boolean; state?: RouteState },
  ) => void;
}

type AdminTab = "artworks" | "bulk" | "stats" | "customize";

const TAB_META: Record<
  AdminTab,
  { label: string; title: string; description: string }
> = {
  artworks: {
    label: "Artworks",
    title: "Artworks",
    description: "Catalogue, series and reference images for scanning",
  },
  bulk: {
    label: "Bulk Upload",
    title: "Bulk upload",
    description: "Import many artworks from a ZIP archive or image drop",
  },
  stats: {
    label: "Stats & Indexing",
    title: "Stats and indexing",
    description: "Embedding provider, index health and booth analytics",
  },
  customize: {
    label: "Customize",
    title: "Customize",
    description: "Identity, theme, labels and features for your public site",
  },
};

function AdminBrand() {
  return (
    <div className="admin-brand">
      <span className="admin-brand-mark" aria-hidden="true">
        <ScanSearch size={16} strokeWidth={1.75} />
      </span>
      <span className="admin-brand-text">
        <strong>image-to-link</strong>
        <span>Booth admin</span>
      </span>
    </div>
  );
}

export default function AdminPage({ onNavigate }: AdminPageProps) {
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);

  const [password, setPassword] = useState("");
  const [loggingIn, setLoggingIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [activeTab, setActiveTab] = useState<AdminTab>("artworks");
  const [customizeDirty, setCustomizeDirty] = useState(false);

  const switchTab = useCallback(
    (tab: AdminTab) => {
      if (tab === activeTab) return;
      if (
        activeTab === "customize" &&
        customizeDirty &&
        !window.confirm("Discard unsaved Customize changes?")
      ) {
        return;
      }
      setActiveTab(tab);
    },
    [activeTab, customizeDirty],
  );
  const [artworks, setArtworks] = useState<AdminArtwork[]>([]);
  const [seriesList, setSeriesList] = useState<AdminSeries[]>([]);
  const [activeProvider, setActiveProvider] = useState("");
  const [loadingArtworks, setLoadingArtworks] = useState(false);

  const handleUnauthorized = useCallback(() => {
    clearAdminSessionHint();
    setAuthenticated(false);
    setLoginError("Session expired. Please log in again.");
  }, []);

  const loadArtworks = useCallback(async () => {
    setLoadingArtworks(true);
    try {
      const data = await listAdminArtworks();
      setArtworks(data.artworks);
      setSeriesList(data.series ?? []);
      setActiveProvider(data.activeProvider);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        handleUnauthorized();
      }
    } finally {
      setLoadingArtworks(false);
    }
  }, [handleUnauthorized]);

  useEffect(() => {
    let cancelled = false;
    getAdminSession()
      .then((res) => {
        if (cancelled) return;
        if (res.authenticated) {
          markAdminSessionHint();
        } else {
          clearAdminSessionHint();
        }
        setAuthenticated(res.authenticated);
        setCheckingAuth(false);
        if (res.authenticated) {
          void loadArtworks();
        }
      })
      .catch(() => {
        if (cancelled) return;
        setAuthenticated(false);
        setCheckingAuth(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadArtworks]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!password) return;
    setLoggingIn(true);
    setLoginError(null);

    try {
      await loginAdmin(password);
      markAdminSessionHint();
      setPassword("");
      setAuthenticated(true);
      await loadArtworks();
    } catch (err) {
      setLoginError(err instanceof Error ? err.message : "Invalid password.");
    } finally {
      setLoggingIn(false);
    }
  };

  const handleLogout = async () => {
    await logoutAdmin().catch(() => {});
    clearAdminSessionHint();
    setAuthenticated(false);
    setArtworks([]);
    setSeriesList([]);
  };

  if (checkingAuth) {
    return (
      <main className="page admin-page">
        <div className="admin-login">
          <AdminBrand />
          <p className="muted-text">Checking session…</p>
        </div>
      </main>
    );
  }

  if (!authenticated) {
    return (
      <main className="page admin-page">
        <div className="admin-login">
          <AdminBrand />
          <form
            className="card admin-login-card admin-form"
            onSubmit={handleLogin}
          >
            <div>
              <h1>Sign in</h1>
              <p className="muted-text">
                Enter the admin password to manage artworks, uploads and
                indexing.
              </p>
            </div>

            {loginError && (
              <div className="alert alert-error" role="alert">
                {loginError}
              </div>
            )}

            <label className="field">
              <span>Password</span>
              <input
                type="password"
                className="input"
                required
                autoFocus
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>

            <button
              type="submit"
              className="btn btn-primary btn-block"
              disabled={loggingIn}
            >
              {loggingIn ? "Signing in…" : "Log in"}
            </button>
          </form>
          <div className="admin-login-links">
            <button
              type="button"
              className="btn-link"
              onClick={() => onNavigate("/")}
            >
              Home
            </button>
          </div>
        </div>
      </main>
    );
  }

  const staleCount = artworks.reduce(
    (sum, a) => sum + a.referenceImages.filter((r) => r.isStale).length,
    0,
  );
  const meta = TAB_META[activeTab];

  const navItems: Array<{
    tab: AdminTab;
    icon: React.ReactNode;
    count?: number;
  }> = [
    {
      tab: "artworks",
      icon: <Images size={16} strokeWidth={1.75} aria-hidden="true" />,
      count: artworks.length,
    },
    {
      tab: "bulk",
      icon: <Upload size={16} strokeWidth={1.75} aria-hidden="true" />,
    },
    {
      tab: "stats",
      icon: <BarChart3 size={16} strokeWidth={1.75} aria-hidden="true" />,
    },
    {
      tab: "customize",
      icon: <Palette size={16} strokeWidth={1.75} aria-hidden="true" />,
    },
  ];

  return (
    <main className="page admin-page">
      <div className="admin-shell">
        <aside className="admin-sidebar">
          <AdminBrand />

          <nav className="admin-nav" aria-label="Admin sections">
            <p className="admin-nav-label">Manage</p>
            {navItems.map(({ tab, icon, count }) => (
              <button
                key={tab}
                type="button"
                className={`admin-nav-item${activeTab === tab ? " is-active" : ""}`}
                aria-current={activeTab === tab ? "page" : undefined}
                onClick={() => switchTab(tab)}
              >
                {icon}
                {TAB_META[tab].label}
                {count !== undefined && (
                  <span className="admin-nav-count">{count}</span>
                )}
              </button>
            ))}
          </nav>

          <div className="admin-sidebar-footer">
            <div className="admin-status" role="status">
              <span
                className={`admin-status-dot${staleCount > 0 ? " is-warn" : ""}`}
                aria-hidden="true"
              />
              <span>
                {staleCount > 0
                  ? `${staleCount} stale embedding${staleCount === 1 ? "" : "s"}`
                  : "Index up to date"}
                {activeProvider && (
                  <span className="admin-status-meta">{activeProvider}</span>
                )}
              </span>
            </div>
            <button
              type="button"
              className="admin-nav-item"
              onClick={() => onNavigate("/scan")}
            >
              <Camera size={16} strokeWidth={1.75} aria-hidden="true" />
              Scanner
            </button>
            <button
              type="button"
              className="admin-nav-item"
              onClick={() => void handleLogout()}
            >
              <LogOut size={16} strokeWidth={1.75} aria-hidden="true" />
              Log out
            </button>
          </div>
        </aside>

        <div className="admin-main">
          <header className="admin-topbar">
            <div className="admin-topbar-title">
              <h1>{meta.title}</h1>
              <p>{meta.description}</p>
            </div>
            <div className="admin-topbar-actions">
              {staleCount > 0 && (
                <span className="badge badge-warn">{staleCount} stale</span>
              )}
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => onNavigate("/scan")}
              >
                <Camera size={16} strokeWidth={1.75} aria-hidden="true" />
                View scanner
              </button>
            </div>
          </header>

          <div className="admin-content">
            {activeTab === "artworks" && (
              <ArtworksTab
                artworks={artworks}
                seriesList={seriesList}
                activeProvider={activeProvider}
                loading={loadingArtworks}
                onRefresh={loadArtworks}
                onNavigate={onNavigate}
                onUnauthorized={handleUnauthorized}
              />
            )}

            {activeTab === "bulk" && (
              <BulkUploadTab
                onChanged={loadArtworks}
                onUnauthorized={handleUnauthorized}
              />
            )}

            {activeTab === "stats" && (
              <StatsTab
                onChanged={loadArtworks}
                onUnauthorized={handleUnauthorized}
              />
            )}

            {activeTab === "customize" && (
              <CustomizeTab
                onNavigate={onNavigate}
                onUnauthorized={handleUnauthorized}
                onDirtyChange={setCustomizeDirty}
              />
            )}
          </div>
        </div>
      </div>
    </main>
  );
}

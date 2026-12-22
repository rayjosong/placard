/**
 * Frozen P0 site_config API client (coordinator-owned, shared by parallel
 * issue branches). Talks to the endpoints from placard-p0-spec.md:
 *   GET    /api/site                 -> SiteConfig
 *   PATCH  /api/admin/site           -> SiteConfigResponse
 *   POST   /api/admin/site/logo      -> SiteConfigResponse (multipart)
 *   DELETE /api/admin/site/logo      -> SiteConfigResponse
 */
import type {
  SiteConfig,
  SiteConfigPatch,
  SiteConfigResponse,
} from "./siteConfig";

async function parseOrThrow<T>(response: Response): Promise<T> {
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    const errObj =
      data && typeof data === "object"
        ? (data as Record<string, unknown>)
        : null;
    const msg =
      (typeof errObj?.error === "string" && errObj.error) ||
      `Request failed (${response.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export async function getSiteConfig(): Promise<SiteConfig> {
  const response = await fetch("/api/site", {
    credentials: "same-origin",
  });
  return parseOrThrow<SiteConfig>(response);
}

export async function patchSiteConfig(
  patch: SiteConfigPatch,
): Promise<SiteConfigResponse> {
  const response = await fetch("/api/admin/site", {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  return parseOrThrow<SiteConfigResponse>(response);
}

export async function uploadSiteLogo(
  file: File,
): Promise<SiteConfigResponse> {
  const form = new FormData();
  form.append("logo", file);
  const response = await fetch("/api/admin/site/logo", {
    method: "POST",
    credentials: "same-origin",
    body: form,
  });
  return parseOrThrow<SiteConfigResponse>(response);
}

export async function deleteSiteLogo(): Promise<SiteConfigResponse> {
  const response = await fetch("/api/admin/site/logo", {
    method: "DELETE",
    credentials: "same-origin",
  });
  return parseOrThrow<SiteConfigResponse>(response);
}

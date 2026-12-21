import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import AdminPreviewBar from "../src/components/AdminPreviewBar";
import { markAdminSessionHint } from "../src/lib/adminPreview";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function mockSession(authenticated: boolean) {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({ authenticated }), { status: 200 }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("AdminPreviewBar", () => {
  it("renders nothing and makes no request for public visitors", () => {
    const fetchMock = mockSession(true);
    const onExpandedChange = vi.fn();
    render(
      <AdminPreviewBar
        routeName="home"
        onNavigate={vi.fn()}
        onExpandedChange={onExpandedChange}
      />,
    );
    expect(screen.queryByText("Admin preview")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onExpandedChange).toHaveBeenCalledWith(false);
  });

  it("shows for a verified admin, navigates back, and hides to a tab", async () => {
    markAdminSessionHint();
    mockSession(true);
    const onNavigate = vi.fn();
    const onExpandedChange = vi.fn();
    render(
      <AdminPreviewBar
        routeName="gallery"
        onNavigate={onNavigate}
        onExpandedChange={onExpandedChange}
      />,
    );

    expect(await screen.findByText("Admin preview")).toBeTruthy();
    await vi.waitFor(() => {
      expect(onExpandedChange).toHaveBeenCalledWith(true);
    });

    fireEvent.click(screen.getByRole("button", { name: /back to admin/i }));
    expect(onNavigate).toHaveBeenCalledWith("/admin");

    fireEvent.click(
      screen.getByRole("button", { name: /hide admin preview bar/i }),
    );
    expect(screen.queryByText("Admin preview")).toBeNull();
    await vi.waitFor(() => {
      expect(onExpandedChange).toHaveBeenLastCalledWith(false);
    });

    fireEvent.click(
      screen.getByRole("button", { name: /show admin preview bar/i }),
    );
    expect(await screen.findByText("Admin preview")).toBeTruthy();
  });

  it("stays hidden and clears the hint when the session is gone", async () => {
    markAdminSessionHint();
    mockSession(false);
    render(
      <AdminPreviewBar
        routeName="home"
        onNavigate={vi.fn()}
        onExpandedChange={vi.fn()}
      />,
    );
    await vi.waitFor(() => {
      expect(window.localStorage.getItem("image-to-link:admin-session")).toBeNull();
    });
    expect(screen.queryByText("Admin preview")).toBeNull();
  });
});

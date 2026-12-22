import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import QrSign from "../src/components/admin/QrSign";
import { DEFAULT_SITE_CONFIG, type SiteConfig } from "../src/siteConfig";

// jsdom has no canvas QR rendering; the component logic under test is the
// wiring (URL in, options, states), not the library's module placement.
const toDataURLMock = vi.fn(async (_text: string, _options: unknown) =>
  "data:image/png;base64,iVBORw0KGgo="
);
const createMock = vi.fn((_text: string, _options: unknown) => ({
  modules: { size: 3, data: new Uint8Array([1, 0, 1, 0, 1, 0, 1, 0, 1]) },
}));

vi.mock("qrcode", () => ({
  default: {
    toDataURL: (text: string, options: unknown) => toDataURLMock(text, options),
    create: (text: string, options: unknown) => createMock(text, options),
  },
}));

function configWith(patch: Partial<SiteConfig>): SiteConfig {
  return { ...structuredClone(DEFAULT_SITE_CONFIG), ...patch };
}

afterEach(() => {
  cleanup();
  document.querySelector(".qr-sign-print-root")?.remove();
});

describe("QrSign", () => {
  it("renders the sign from the default config and generates a QR for the origin", async () => {
    render(<QrSign config={DEFAULT_SITE_CONFIG} />);

    const urlInput = screen.getByLabelText("Public URL") as HTMLInputElement;
    expect(urlInput.value).toBe(window.location.origin);

    expect(screen.getByText("Your Name")).toBeTruthy();
    expect(screen.getByText("Exhibition")).toBeTruthy();
    expect(screen.getByText("Scan an artwork")).toBeTruthy();
    expect(
      screen.getByText("Point your camera at any print on the table to read the story behind it.")
    ).toBeTruthy();
    expect(screen.getByText("Powered by Placard")).toBeTruthy();

    const qrImg = await screen.findByAltText(/QR code linking to/, {}, { timeout: 3000 });
    expect(qrImg.getAttribute("src")).toContain("data:image/png");
    expect(toDataURLMock).toHaveBeenCalledWith(
      `${window.location.origin}/`,
      expect.objectContaining({
        errorCorrectionLevel: "Q",
        color: { dark: "#1c1917", light: "#ffffff" },
      })
    );
  });

  it("shows the logo instead of the display name when logoUrl is set", () => {
    const config = configWith({
      identity: {
        ...DEFAULT_SITE_CONFIG.identity,
        displayName: "Deb Tan",
        logoUrl: "/media/branding/logo.png",
      },
    });
    render(<QrSign config={config} />);
    const logo = screen.getByAltText("Deb Tan") as HTMLImageElement;
    expect(logo.getAttribute("src")).toBe("/media/branding/logo.png");
    expect(screen.queryByText("Deb Tan")).toBeNull();
  });

  it("hides the credit line when placardCredit is off", () => {
    const config = configWith({
      features: { ...DEFAULT_SITE_CONFIG.features, placardCredit: false },
    });
    render(<QrSign config={config} />);
    expect(screen.queryByText("Powered by Placard")).toBeNull();
  });

  it("blocks generation with a clear message for an invalid URL", async () => {
    render(<QrSign config={DEFAULT_SITE_CONFIG} />);
    await screen.findByAltText(/QR code linking to/, {}, { timeout: 3000 });

    fireEvent.change(screen.getByLabelText("Public URL"), {
      target: { value: "not a url" },
    });

    expect(screen.getByRole("alert").textContent).toMatch(/not a valid URL/);
    expect(
      (screen.getByRole("button", { name: /Download PNG/ }) as HTMLButtonElement).disabled
    ).toBe(true);
    expect((screen.getByRole("button", { name: "Print" }) as HTMLButtonElement).disabled).toBe(
      true
    );
    expect(screen.queryByAltText(/QR code linking to/)).toBeNull();

    fireEvent.change(screen.getByLabelText("Public URL"), {
      target: { value: "ftp://example.com" },
    });
    expect(screen.getByRole("alert").textContent).toMatch(/http:\/\/ or https:\/\//);
  });

  it("switches layout between A5 table sign and A4 poster", () => {
    const { container } = render(<QrSign config={DEFAULT_SITE_CONFIG} />);
    const sheet = container.querySelector(".qr-sign-sheet") as HTMLElement;
    expect(sheet.dataset.layout).toBe("a5");
    expect(screen.getByRole("radio", { name: /Table sign/ }).getAttribute("aria-checked")).toBe(
      "true"
    );
    expect(screen.getByRole("button", { name: /Download PNG \(A5/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("radio", { name: /Poster/ }));

    expect(sheet.dataset.layout).toBe("a4");
    expect(container.querySelector(".qr-sign-preview--a4")).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Poster/ }).getAttribute("aria-checked")).toBe(
      "true"
    );
    expect(screen.getByRole("button", { name: /Download PNG \(A4/ })).toBeTruthy();
  });

  it("downloads a 300 dpi PNG for the chosen layout", async () => {
    const ctxStub = {
      fillStyle: "",
      strokeStyle: "",
      lineWidth: 1,
      globalAlpha: 1,
      font: "",
      textAlign: "",
      textBaseline: "",
      letterSpacing: "",
      fillRect: vi.fn(),
      fillText: vi.fn(),
      drawImage: vi.fn(),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      arcTo: vi.fn(),
      closePath: vi.fn(),
      fill: vi.fn(),
      stroke: vi.fn(),
      measureText: vi.fn((text: string) => ({ width: text.length * 10 })),
    };
    let canvasSize: { width: number; height: number } | null = null;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (
      this: HTMLCanvasElement
    ) {
      canvasSize = { width: this.width, height: this.height };
      return ctxStub as unknown as CanvasRenderingContext2D;
    });
    const toBlobMock = vi
      .spyOn(HTMLCanvasElement.prototype, "toBlob")
      .mockImplementation((callback) => callback(new Blob(["png"], { type: "image/png" })));
    const createObjectURL = vi.fn(() => "blob:qr-sign");
    URL.createObjectURL = createObjectURL;
    URL.revokeObjectURL = vi.fn();
    let downloadName = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement
    ) {
      downloadName = this.download;
    });

    render(<QrSign config={DEFAULT_SITE_CONFIG} />);
    fireEvent.click(screen.getByRole("radio", { name: /Poster/ }));
    fireEvent.click(screen.getByRole("button", { name: /Download PNG \(A4/ }));

    await waitFor(() => expect(createObjectURL).toHaveBeenCalled());
    expect(canvasSize).toEqual({ width: 2480, height: 3508 });
    expect(toBlobMock).toHaveBeenCalledWith(expect.any(Function), "image/png");
    expect(createMock).toHaveBeenCalledWith(
      `${window.location.origin}/`,
      expect.objectContaining({ errorCorrectionLevel: "Q" })
    );
    expect(downloadName).toBe("placard-sign-a4.png");
    // The sign text was actually drawn, not just a blank canvas.
    const drawnText = ctxStub.fillText.mock.calls.map((call) => call[0]);
    expect(drawnText).toContain("Your Name");
    expect(drawnText).toContain("Scan an artwork");
    expect(drawnText).toContain("POWERED BY PLACARD");
  });

  it("print prepares a lone print-root clone and cleans it up after", () => {
    const printMock = vi.fn();
    window.print = printMock;
    render(<QrSign config={DEFAULT_SITE_CONFIG} />);

    fireEvent.click(screen.getByRole("button", { name: "Print" }));
    expect(printMock).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("beforeprint"));
    const root = document.querySelector(".qr-sign-print-root--a5");
    expect(root).toBeTruthy();
    expect(root?.querySelector(".qr-sign-sheet")).toBeTruthy();
    expect(root?.textContent).toContain("Scan an artwork");

    window.dispatchEvent(new Event("afterprint"));
    expect(document.querySelector(".qr-sign-print-root")).toBeNull();
  });
});

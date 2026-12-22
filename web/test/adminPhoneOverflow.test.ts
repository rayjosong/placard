import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Regression guard for the admin phone-width horizontal overflow
 * (scrollWidth 449-569 at a 390px viewport across all four tabs).
 *
 * jsdom does no layout, so this asserts the CSS invariants that caused
 * it instead of measuring pixels:
 *
 * 1. A bare `grid-template-columns: 1fr` is `minmax(auto, 1fr)` — the
 *    column takes the min-content width of its widest child (the
 *    non-wrapping mobile nav row, a wide analytics table), pushing the
 *    shell past the viewport. Single-column collapses must use
 *    `minmax(0, 1fr)`.
 * 2. Scroll containers that sit as flex/grid items (.table-scroll,
 *    .code-block) need `min-width: 0`, or their automatic minimum size
 *    is the content's min-content and they stretch their card instead
 *    of scrolling internally.
 */
const adminCss = fs.readFileSync(
  path.resolve(__dirname, "../src/admin.css"),
  "utf8",
);
const qrSignCss = fs.readFileSync(
  path.resolve(__dirname, "../src/components/admin/qrSign.css"),
  "utf8",
);

function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  if (!match) throw new Error(`selector not found: ${selector}`);
  return match[1];
}

describe("admin phone overflow guards", () => {
  it("has no bare 1fr grid columns in admin styles", () => {
    for (const css of [adminCss, qrSignCss]) {
      expect(css).not.toMatch(/grid-template-columns:\s*1fr\s*;/);
      expect(css).not.toMatch(/grid-template-columns:\s*1fr\s+1fr\s*;/);
    }
  });

  it("collapses the shell to minmax(0, 1fr) on small screens", () => {
    const mobile = adminCss.slice(adminCss.indexOf("@media (max-width: 860px)"));
    expect(ruleBody(mobile, ".admin-shell")).toContain(
      "grid-template-columns: minmax(0, 1fr)",
    );
    expect(ruleBody(mobile, ".admin-sidebar")).toContain("min-width: 0");
    expect(ruleBody(mobile, ".admin-nav")).toContain("min-width: 0");
  });

  it("lets wide tables and code blocks scroll inside their card", () => {
    for (const selector of [".admin-page .table-scroll", ".admin-page .code-block"]) {
      // A selector may have several rules (density, then layout bases);
      // the guard must hold in at least one of them.
      const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const bodies = [...adminCss.matchAll(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "g"))].map(
        (m) => m[1],
      );
      expect(bodies.length).toBeGreaterThan(0);
      expect(
        bodies.some(
          (b) => b.includes("min-width: 0") && b.includes("overflow-x: auto"),
        ),
      ).toBe(true);
    }
  });
});

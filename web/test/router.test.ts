import { describe, expect, it } from "vitest";
import { parseRoute } from "../src/lib/router";

describe("parseRoute", () => {
  it("resolves home, scan, gallery (with ?series=), about, admin, and story routes", () => {
    expect(parseRoute("/")).toEqual({ name: "home" });
    expect(parseRoute("")).toEqual({ name: "home" });
    expect(parseRoute("/scan")).toEqual({ name: "scan" });
    expect(parseRoute("/scan/")).toEqual({ name: "scan" });
    expect(parseRoute("/gallery")).toEqual({
      name: "gallery",
      seriesSlug: null,
    });
    expect(parseRoute("/gallery/", "?series=small-guy-big-sky")).toEqual({
      name: "gallery",
      seriesSlug: "small-guy-big-sky",
    });
    expect(parseRoute("/about")).toEqual({ name: "about" });
    expect(parseRoute("/about/")).toEqual({ name: "about" });
    expect(parseRoute("/admin")).toEqual({ name: "admin" });
    expect(parseRoute("/art/drifting-above")).toEqual({
      name: "story",
      slug: "drifting-above",
    });
    expect(parseRoute("/art/midnight%20sun/")).toEqual({
      name: "story",
      slug: "midnight sun",
    });
  });

  it("returns not-found for unknown or nested paths", () => {
    expect(parseRoute("/unknown")).toEqual({
      name: "not-found",
      pathname: "/unknown",
    });
    expect(parseRoute("/art/a/b")).toEqual({
      name: "not-found",
      pathname: "/art/a/b",
    });
    expect(parseRoute("/art/%E0%A4%A")).toEqual({
      name: "not-found",
      pathname: "/art/%E0%A4%A",
    });
  });
});

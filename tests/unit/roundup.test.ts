import { describe, test, expect } from "bun:test";
import { inferYearFromTitle, inferGenreFromTitle } from "../../domain/roundup";

describe("inferYearFromTitle", () => {
  test("reads the year the page title names", () => {
    expect(inferYearFromTitle("The 30 Best Electronic Albums of 2026")).toBe(2026);
    expect(inferYearFromTitle("Best of 1998")).toBe(1998);
  });

  test("no year in the title answers undefined — never a guess", () => {
    expect(inferYearFromTitle("The Best Electronic Albums")).toBeUndefined();
    expect(inferYearFromTitle("")).toBeUndefined();
    // A number that is not a year is not a year.
    expect(inferYearFromTitle("The 30 Best Albums")).toBeUndefined();
    expect(inferYearFromTitle("Top 1000 Records")).toBeUndefined();
  });
});

describe("inferGenreFromTitle", () => {
  test("matches the vocabulary the title names", () => {
    expect(inferGenreFromTitle("The 30 Best Electronic Albums of 2026")).toBe("electronic");
    expect(inferGenreFromTitle("The Best Jazz Records of 2026")).toBe("jazz");
    expect(inferGenreFromTitle("Hip-Hop's Year in Review")).toBe("hip-hop");
    expect(inferGenreFromTitle("Best Hip Hop 2026")).toBe("hip-hop");
    expect(inferGenreFromTitle("R&B Albums of the Year")).toBe("r&b");
    expect(inferGenreFromTitle("Ambient and Experimental")).toBe("ambient");
  });

  test("the earliest match wins; a longer term beats a shorter one at the same spot", () => {
    expect(inferGenreFromTitle("Best Jazz and Soul of 2026")).toBe("jazz");
    expect(inferGenreFromTitle("Indie Rock Roundup")).toBe("indie");
  });

  test("no vocabulary match answers undefined — the prose is not searched", () => {
    expect(inferGenreFromTitle("The 30 Best Albums of 2026")).toBeUndefined();
    expect(inferGenreFromTitle("")).toBeUndefined();
    expect(inferGenreFromTitle("The 30 Best Shoegaze Records")).toBeUndefined();
    // Whole words only: "dreampop" does not name "pop".
    expect(inferGenreFromTitle("Shoegaze and Dreampop")).toBeUndefined();
  });
});

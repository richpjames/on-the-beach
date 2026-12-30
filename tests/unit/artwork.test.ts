import { describe, expect, test } from "bun:test";
import { thumbnailArtworkUrl } from "../../domain/artwork";

describe("thumbnailArtworkUrl", () => {
  test("rewrites Apple Music 1200x1200 artwork to a 300x300 thumbnail", () => {
    expect(
      thumbnailArtworkUrl(
        "https://is1-ssl.mzstatic.com/image/thumb/Music69/v4/dd/5d/38/x/dj.ugwzrjnx.jpg/1200x1200bb.jpg",
      ),
    ).toBe(
      "https://is1-ssl.mzstatic.com/image/thumb/Music69/v4/dd/5d/38/x/dj.ugwzrjnx.jpg/300x300bb.jpg",
    );
  });

  test("preserves the Apple artwork suffix (bb vs sr) and honours a custom size", () => {
    expect(thumbnailArtworkUrl("https://a.mzstatic.com/image/thumb/x/1200x1200sr.png", 600)).toBe(
      "https://a.mzstatic.com/image/thumb/x/600x600sr.png",
    );
  });

  test("scales Apple artwork proportionally and never upscales", () => {
    expect(thumbnailArtworkUrl("https://a.mzstatic.com/image/thumb/x/1200x630bb.jpg")).toBe(
      "https://a.mzstatic.com/image/thumb/x/300x158bb.jpg",
    );
    expect(thumbnailArtworkUrl("https://a.mzstatic.com/image/thumb/x/100x100bb.jpg")).toBe(
      "https://a.mzstatic.com/image/thumb/x/100x100bb.jpg",
    );
  });

  test("rewrites Bandcamp _10 artwork to the right variant for the size bucket", () => {
    // Bandcamp codes are not ordered by size: _4=300px, _5=700px, _7=150px.
    expect(thumbnailArtworkUrl("https://f4.bcbits.com/img/a998877_10.jpg")).toBe(
      "https://f4.bcbits.com/img/a998877_4.jpg",
    );
    expect(thumbnailArtworkUrl("https://f4.bcbits.com/img/a998877_10.jpg", 600)).toBe(
      "https://f4.bcbits.com/img/a998877_5.jpg",
    );
    expect(thumbnailArtworkUrl("https://f4.bcbits.com/img/a998877_10.jpg", 120)).toBe(
      "https://f4.bcbits.com/img/a998877_7.jpg",
    );
  });

  test("rewrites large YouTube thumbnails to mqdefault for cards only", () => {
    expect(thumbnailArtworkUrl("https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg")).toBe(
      "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg",
    );
    // Larger sizes keep the original 16:9 variant (hqdefault has baked-in bars).
    expect(thumbnailArtworkUrl("https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg", 600)).toBe(
      "https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg",
    );
    // Query strings / fragments don't defeat the rewrite.
    expect(thumbnailArtworkUrl("https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg?v=2")).toBe(
      "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg?v=2",
    );
  });

  test("downsizes Wikimedia thumbnail URLs but leaves small ones alone", () => {
    expect(
      thumbnailArtworkUrl(
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/File.jpg/1200px-File.jpg",
      ),
    ).toBe("https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/File.jpg/300px-File.jpg");
    expect(
      thumbnailArtworkUrl(
        "https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/File.jpg/200px-File.jpg",
      ),
    ).toBe("https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/File.jpg/200px-File.jpg");
  });

  test("rewrites SoundCloud -t500x500 artwork to -t300x300", () => {
    expect(thumbnailArtworkUrl("https://i1.sndcdn.com/artworks-abc-t500x500.jpg")).toBe(
      "https://i1.sndcdn.com/artworks-abc-t300x300.jpg",
    );
  });

  test("leaves unknown hosts, uploads, and data URLs untouched", () => {
    for (const url of [
      "https://cdn.example.com/covers/rounds.jpg",
      "/uploads/cover.png",
      "data:image/png;base64,iVBORw0KGgo",
    ]) {
      expect(thumbnailArtworkUrl(url)).toBe(url);
    }
  });
});

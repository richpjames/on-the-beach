/**
 * Thumbnail renditions for release artwork.
 *
 * Ingest stores full-size cover URLs (Apple Music 1200x1200, Bandcamp _10,
 * etc.) because the release page and the player want the best-looking cover.
 * Rendering those originals inside a ~100px list card wastes megabytes on a
 * cold mobile-webview launch, so known CDN URL shapes are rewritten to a
 * card-sized variant at render time. Anything unrecognised passes through
 * untouched.
 */
export function thumbnailArtworkUrl(url: string, size = 300): string {
  if (!url || url.startsWith("/") || url.startsWith("data:")) return url;

  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return url;
  }

  // Apple Music / iTunes artwork: .../1200x1200bb.jpg (also -sr). Scale
  // proportionally and only downscale, so non-square renditions aren't
  // distorted and small originals aren't upscaled.
  if (host === "mzstatic.com" || host.endsWith(".mzstatic.com")) {
    return url.replace(
      /\/(\d+)x(\d+)(bb|sr)\./i,
      (match, width: string, height: string, suffix: string) => {
        const w = Number(width);
        const h = Number(height);
        if (Math.max(w, h) <= size) return match;
        const ratio = size / Math.max(w, h);
        return `/${Math.max(1, Math.round(w * ratio))}x${Math.max(1, Math.round(h * ratio))}${suffix}.`;
      },
    );
  }

  // Bandcamp: .../img/a1234567890_10.jpg — the CDN's size codes are not ordered
  // by resolution (verified against the community size table): _7=150px,
  // _9=210px, _4=300px, _2=350px, _5=700px, _10=1200px.
  if (host === "bcbits.com" || host.endsWith(".bcbits.com")) {
    const code =
      size <= 150 ? "7" : size <= 300 ? "4" : size <= 350 ? "2" : size <= 700 ? "5" : "10";
    return url.replace(
      /(\/img\/[^/]+_)(\d+)(\.\w+)(?=$|[?#])/,
      (_match, prefix: string, _current: string, ext: string) => `${prefix}${code}${ext}`,
    );
  }

  // YouTube thumbnails: /vi/<id>/maxresdefault.jpg (1280 wide) etc. Only the
  // 16:9-clean buckets are used: hqdefault/sddefault (and the 4:3 default)
  // bake letterbox bars into 16:9 videos, so cards use mqdefault and larger
  // sizes keep the original variant.
  if (host === "i.ytimg.com" || host === "img.youtube.com") {
    if (size > 320) return url;
    return url.replace(
      /\/(default|mqdefault|hqdefault|sddefault|maxresdefault)\.(jpe?g|webp)(?=[?#]|$)/i,
      "/mqdefault.$2",
    );
  }

  // Wikimedia Commons thumbnails: .../thumb/x/xx/File.jpg/1200px-File.jpg.
  if (host === "upload.wikimedia.org") {
    return url.replace(/\/(\d+)px-([^/?#]+)(?=[?#]|$)/, (match, width: string, file: string) =>
      Number(width) > size ? `/${size}px-${file}` : match,
    );
  }

  // SoundCloud artwork: ...-t500x500.jpg.
  if (host === "sndcdn.com" || host.endsWith(".sndcdn.com")) {
    return url.replace(
      /-t(\d+)x(\d+)(\.\w+)/,
      (match, width: string, height: string, ext: string) =>
        Math.max(Number(width), Number(height)) > size ? `-t${size}x${size}${ext}` : match,
    );
  }

  return url;
}

/**
 * Hostname sources: the site an unmodelled page belongs to, as a storage and
 * display name.
 *
 * Classification stays with the registry (`parseUrl` keeps answering `unknown`
 * for unmodelled hosts); this is only what the `sources` row is called, so the
 * badge says the site rather than "Link". A look-alike domain gets its own row
 * and never borrows a modelled source's capabilities or listing key — the
 * `ebay.com.de` lesson: registrable label, not a suffix match.
 */

/**
 * TLDs that take two labels, so the registrable name is the one before both.
 * Small and deliberate: anything not listed takes one TLD label, which is what
 * keeps `ebay.com.de` out of eBay's row (its registrable label is `com`).
 */
const TWO_PART_TLDS = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "co.nz",
  "com.br",
  "com.mx",
  "com.ar",
  "co.za",
  "co.in",
  "co.kr",
  "com.sg",
  "com.hk",
  "com.tw",
  "com.cn",
  "com.tr",
]);

/**
 * The source name a URL's host earns: strip `www.`, take the registrable label
 * (`blog.stereogum.com` → `stereogum`, `ra.co` → `ra`). Null for anything that
 * names no public site — IP literals, single-label intranet names, non-http(s)
 * URLs — which keeps its link's source null rather than inventing a row.
 */
export function hostSourceForUrl(url: string): { name: string } | null {
  let hostname: string;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return null;
  }
  if (!hostname || hostname.startsWith("[") || !hostname.includes(".")) return null;

  const labels = hostname.replace(/^www\./, "").split(".");
  // An IP literal is no site: every label numeric (dotted quad) — never a row.
  if (labels.every((label) => /^\d+$/.test(label))) return null;

  const lastTwo = labels.slice(-2).join(".");
  const tldLabels = TWO_PART_TLDS.has(lastTwo) ? 2 : 1;
  const name = labels[labels.length - 1 - tldLabels];
  return name ? { name } : null;
}

/**
 * Tracking parameters stripped from a captured store link where easy: share
 * ids (`si`), campaign tags (`utm_*`), referral and affiliate markers. The
 * storefront path and anything identifying the record itself stay as printed.
 */
const TRACKING_PARAMS = new Set([
  "si",
  "ref",
  "tag",
  "asc",
  "ascsubtag",
  "asc_campaign",
  "fbclid",
  "gclid",
]);

export function stripTrackingParams(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  // Snapshot the names: deleting while iterating the live iterator skips entries.
  for (const name of Array.from(parsed.searchParams.keys())) {
    if (TRACKING_PARAMS.has(name.toLowerCase()) || name.toLowerCase().startsWith("utm_")) {
      parsed.searchParams.delete(name);
    }
  }
  parsed.hash = "";
  return parsed.toString();
}

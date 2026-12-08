/**
 * Page-level inference for a roundup/list: what the article's own title says
 * about the records it lists. Entry-level evidence always wins over these —
 * they only fill gaps the entries themselves leave.
 */

/** The year a page title names ("The 30 Best Electronic Albums of 2026"). */
export function inferYearFromTitle(title: string): number | undefined {
  const match = title.match(/\b(19|20)\d{2}\b/);
  if (!match) return undefined;
  const year = Number.parseInt(match[0], 10);
  return Number.isFinite(year) ? year : undefined;
}

/**
 * The genre vocabulary a page title is matched against. Small and deliberate:
 * no match answers null rather than guessing a genre from the prose.
 */
const GENRE_VOCABULARY: ReadonlyArray<{ term: string; genre: string }> = [
  { term: "electronic", genre: "electronic" },
  { term: "ambient", genre: "ambient" },
  { term: "experimental", genre: "experimental" },
  { term: "hip-hop", genre: "hip-hop" },
  { term: "hip hop", genre: "hip-hop" },
  { term: "rap", genre: "rap" },
  { term: "r&b", genre: "r&b" },
  { term: "r and b", genre: "r&b" },
  { term: "rock", genre: "rock" },
  { term: "indie", genre: "indie" },
  { term: "punk", genre: "punk" },
  { term: "metal", genre: "metal" },
  { term: "jazz", genre: "jazz" },
  { term: "blues", genre: "blues" },
  { term: "soul", genre: "soul" },
  { term: "funk", genre: "funk" },
  { term: "reggae", genre: "reggae" },
  { term: "latin", genre: "latin" },
  { term: "classical", genre: "classical" },
  { term: "folk", genre: "folk" },
  { term: "country", genre: "country" },
  { term: "pop", genre: "pop" },
];

/**
 * The genre a page title names, or undefined. The earliest match in the title
 * wins ("Best Jazz and Soul of 2026" is jazz); a longer term beats a shorter
 * one starting at the same spot.
 */
export function inferGenreFromTitle(title: string): string | undefined {
  const haystack = title.toLowerCase();
  let best: { index: number; length: number; genre: string } | null = null;
  for (const { term, genre } of GENRE_VOCABULARY) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = haystack.match(new RegExp(`\\b${escaped}\\b`));
    if (!match || match.index === undefined) continue;
    if (
      !best ||
      match.index < best.index ||
      (match.index === best.index && term.length > best.length)
    ) {
      best = { index: match.index, length: term.length, genre };
    }
  }
  return best?.genre;
}

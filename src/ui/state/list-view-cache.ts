import type { MusicItemFull } from "../../../domain/types";

/**
 * The last few list views, keyed by their href, so returning to one — back
 * from a release page, browser back/forward — can paint its items straight
 * away. The list's server load always sends the default view (it reads nothing
 * from the query string, so browsing changes cost no server round trip), which
 * otherwise flashes the wrong cards until the client refetch lands.
 *
 * In memory only: a reload starts empty and falls back to the refetch. The
 * items are the same arrays the list rendered, kept by reference — nothing is
 * copied or serialised.
 */
const MAX_VIEWS = 4;
const views = new Map<string, MusicItemFull[]>();

/** Record the items a list href was showing. Re-inserts so eviction is by age. */
export function rememberListView(href: string, items: MusicItemFull[]): void {
  views.delete(href);
  views.set(href, items);
  if (views.size > MAX_VIEWS) {
    const oldest = views.keys().next().value;
    if (oldest !== undefined) views.delete(oldest);
  }
}

/** The items last shown for this href, if we still have them. */
export function cachedListItems(href: string): MusicItemFull[] | undefined {
  return views.get(href);
}

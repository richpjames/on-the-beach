import type { ItemType } from "./types";
import { normalize } from "./text";

/**
 * What each item type means — the one definition the whole app shares.
 *
 * The union in `types.ts` carries no semantics; before this file the meaning of
 * "mix" lived scattered in the LLM extraction prompt, the NTS and Qobuz scrapes,
 * the Discogs format table and the OG fallback. Prompts and adapters reference
 * these definitions so a DJ mix is the same kind of thing everywhere.
 */
export const ITEM_TYPE_DEFINITIONS: Record<ItemType, string> = {
  album: "a studio album — a coherent set of tracks recorded and released as one work",
  ep: "an EP — a short release, longer than a single and shorter than an album",
  single: "a single — one song, with any b-sides, released as its own record",
  track: "one track — a single song, not a whole release",
  mix: "a continuous DJ mix, radio show or episode — a mix/broadcast recording, not a studio album",
  compilation:
    "a various-artists collection — tracks by different artists gathered into one release",
};

/**
 * The canonical Various Artists credit. A compilation is filed under this one
 * shared artist row (see `getOrCreateArtist`), never under the acts on its
 * sleeve, and the row is pinned `muted` so artist-watch never polls it.
 */
export const VARIOUS_ARTISTS_NAME = "Various Artists";

export function isVariousArtistsName(name: string): boolean {
  return normalize(name) === normalize(VARIOUS_ARTISTS_NAME);
}

/**
 * The item type a roundup entry's own structure says it is — cues only, no
 * guesswork and no mix-series keyword list.
 *
 * A Various Artists credit is a compilation; an explicit " EP"/" E.P." in the
 * title is an EP; the entry's heading or prose calling the record a mix, show
 * or episode makes it a mix (DJ-Kicks is caught because its prose calls it a
 * mix, not because the series is on a list). Everything else is an album.
 * MusicBrainz secondary types correct the filing later (see
 * `itemTypeForReleaseGroup`).
 */
export function structuralItemType(cues: {
  artist?: string;
  title?: string;
  /** The entry's own heading and prose — where the mix/show/episode cues live. */
  text?: string;
}): ItemType {
  if (cues.artist && isVariousArtistsName(cues.artist)) return "compilation";
  if (cues.title && /\bEP\b|\bE\.P\./i.test(cues.title)) return "ep";
  if (cues.text && /\b(?:mix|mixes|show|shows|episode|episodes)\b/i.test(cues.text)) return "mix";
  return "album";
}

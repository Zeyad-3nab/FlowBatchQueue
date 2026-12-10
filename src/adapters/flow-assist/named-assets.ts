/**
 * Google Flow's "library" is the Flow project itself: `@Herodotus` in a prompt means the image titled "Herodotus" in the open
 * Flow project (the user uploads the picture into the project in Flow and renames it). The extension cannot list the project
 * up front, so every @name that is not a prompt of the batch becomes a library ASSET SNAPSHOT standing for "the image of this
 * name" (media reference `fa1n:<name>`). Validation and the queue engine then treat it like any library asset; the page finds
 * and attaches the image when the prompt is prepared, and the batch start checks that every name exists (checkNamedAssets).
 *
 * Pure: used by the side panel (live validation) and the service worker (batch creation) so both see the same assets.
 */
import type { AssetId, AssetRef } from '../../core/types';
import { normalizeName } from '../../core/prompt/normalize';
import { parsePrompts } from '../../core/prompt/parser';
import { encodeNameRef, refDisplay } from './shared';

export interface FlowNamedAssets {
  assets: AssetRef[];
  /** The names as written (first spelling of each), in order of first use. */
  names: string[];
}

export function flowNamedAssets(text: string): FlowNamedAssets {
  const { prompts } = parsePrompts(text);
  const local = new Set(prompts.map(p => p.producesName).filter((n): n is string => n !== undefined));
  const byKey = new Map<string, string>();
  for (const p of prompts) {
    for (const s of p.segments) {
      if (s.t !== 'ref' || local.has(s.name) || byKey.has(s.name)) continue;
      const display = refDisplay(s.raw);
      if (display) byKey.set(s.name, display);
    }
  }
  const assets = [...byKey.entries()].map(([key, display], i): AssetRef => ({
    id: `asset_flowname_${i + 1}` as AssetId, mediaRef: encodeNameRef(display), displayName: display,
    normalizedNames: [normalizeName(key)], createdAt: 0, kind: 'image',
  }));
  return { assets, names: [...byKey.values()] };
}

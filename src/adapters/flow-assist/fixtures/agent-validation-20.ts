/**
 * The 20-prompt Flow Agent validation batch run live on 2026-11-30 (project eac3327a…): the prompts exactly as sent and the
 * result rows exactly in the order Flow's list showed them (newest first, NOT prompt order: results arrive in parallel).
 * Row structure copied from the live page: one `img[data-media-id]` per row, a Download button, and the prompt inside
 * `flow-expandable-prompt` followed by a `keyboard_return` icon. The first 8 characters of each media id are the real ones
 * (that is what the extension stores); the rest of each id is padding.
 */
const PRE = 'Cinematic film still, golden hour light, 35mm lens, shallow depth of field, rich natural colors: ';

export const AGENT20_PROMPTS: readonly string[] = [
  'A red fire truck parked on a quiet street, photograph.',
  'A white swan on a calm green lake, photograph.',
  'A stack of blue books on a wooden desk, photograph.',
  'A yellow taxi in the rain at night, photograph.',
  'A brown teddy bear on a pink blanket, photograph.',
  'A silver bicycle leaning against a red brick wall, photograph.',
  'A bowl of fresh strawberries on a white marble counter, photograph.',
  'A black grand piano in an empty concert hall, photograph.',
  'A green cactus in a terracotta pot on a sunny windowsill, photograph.',
  'A yellow rubber duck floating in a bathtub, studio photograph.',
  'A yellow rubber duck floating in a bathtub, studio photograph.',
  `${PRE}an old fisherman mending a bright orange net on a wooden dock beside small boats, seagulls in the distance, calm turquoise sea.`,
  `${PRE}a red vintage convertible driving along a winding coastal road above the ocean, cliffs and wildflowers beside the road.`,
  `${PRE}a woman in a yellow raincoat walking a dalmatian through an autumn park full of orange maple leaves.`,
  `${PRE}a steam locomotive crossing a stone viaduct over a green valley, white smoke trailing across the sky.`,
  `${PRE}a small cottage with a blue door on a grassy hill, white laundry drying on a line in the wind.`,
  `${PRE}a street market stall piled with colorful spices in woven baskets, a vendor in a white apron smiling.`,
  `${PRE}a snowy log cabin with glowing windows in a pine forest at dusk, a wooden sled leaning against the porch.`,
  `${PRE}a sailboat with white sails on a deep blue lake surrounded by mountains, a small wooden pier in front.`,
  `${PRE}an astronaut in a white suit standing in a field of sunflowers, looking up at a pale daytime moon.`,
];

/** [prompt number (1-based), real media key] in the list order Flow showed. Prompts 10 and 11 are the identical pair. */
export const AGENT20_ROWS: readonly [number, string][] = [
  [19, '49a3cd85'], [18, '0f458e1a'], [17, 'dd0e96f4'], [16, '6b835b0c'], [15, 'c885f732'], [14, '241ee096'], [13, '983deae7'],
  [12, 'ff077987'], [10, '8ebf34a9'], [10, '9e0b6f2a'], [9, 'f2833e67'], [8, '28105a32'], [7, '5c81a5ad'], [6, 'b2a0ab46'],
  [5, '3f7525bc'], [4, '271b09ba'], [3, '22f123c9'], [2, '14954dfe'], [1, '56bdb83c'], [20, 'b198ffec'],
];

export const agent20Id = (key: string): string => `${key}-0000-4000-8000-000000000000`;

/** One live-structured result row. */
export function agentRowHtml(mediaId: string, prompt: string): string {
  return `<div class="batch-container"><flow-grid-tile-container role="group"><flow-image-tile>`
    + `<img data-media-id="${mediaId}" src="https://flow.google.com/asb/${mediaId.slice(0, 8)}"></flow-image-tile></flow-grid-tile-container>`
    + `<flow-batch-info><button aria-label="Favorite">favorite</button><button aria-label="Download">download</button>`
    + `<button aria-label="Reuse prompt">undo</button><button aria-label="Trash batch">delete</button>`
    + `<flow-expandable-prompt><div><div><span>${prompt}</span></div><div><button flow-icon-button=""><span></span>`
    + `<mat-icon>keyboard_return</mat-icon><span></span></button></div></div></flow-expandable-prompt>`
    + `<div>Created Nov 30, 2026 🍌 Nano Banana 2.1 • Thinking level High <mat-icon>crop_square</mat-icon> 1:1</div></flow-batch-info></div>`;
}

// Cube content shape, the cheap metadata-only pre-filter that both the walker
// (grind) and the parallel scan (backfill) run before fetching an
// inscription's body. Skips every inscription that is no HTML, smaller than six
// ids or larger than a cube can be; a survivor still has to match the cube
// marker in `parse-cube.mjs` on its actual content.

export const HTML_CONTENT_TYPES = new Set(['text/html;charset=utf-8', 'text/html']);
export const MIN_LEN = 400;
/**
 * The largest cube in bytes: the same limit as `MAX_CUBE_BYTES` in cubes-frontend
 * (genesis repo, src/shared/ordinals/cube-size.ts), whose form offers no cube
 * above it. `content_length` is the stored size; the body is counted again,
 * decoded, while it is read (`MAX_CONTENT_BYTES` in ord.mjs).
 */
export const MAX_LEN = 16_384;

export function looksLikeCubeShape(meta) {
  if (!HTML_CONTENT_TYPES.has((meta.content_type ?? '').toLowerCase())) return false;
  const len = meta.content_length;
  return typeof len === 'number' && len >= MIN_LEN && len <= MAX_LEN;
}

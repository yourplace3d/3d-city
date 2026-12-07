/** Bytes per piece: base64 adds a third, so a piece crosses the app's bridge as a 4 MB string. */
export const PIECE = 3 * 1024 * 1024;

/**
 * A file as base64 pieces, so a large print file never crosses the bridge in one string. Each piece
 * decodes on its own; a multiple of 3 bytes keeps padding out of all but the last.
 */
export async function* base64Pieces(blob: Blob, piece = PIECE): AsyncGenerator<string> {
  for (let at = 0; at === 0 || at < blob.size; at += piece) {
    const bytes = new Uint8Array(await blob.slice(at, at + piece).arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    yield btoa(binary);
  }
}

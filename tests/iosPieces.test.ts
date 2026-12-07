import { describe, expect, it } from 'vitest';
import { base64Pieces } from '../src/ios/pieces';

/** The pieces as the app writes them: each one decoded on its own, then put end to end. */
async function rejoin(blob: Blob, piece: number): Promise<{ count: number; bytes: Uint8Array }> {
  const parts: Uint8Array[] = [];
  for await (const b64 of base64Pieces(blob, piece)) parts.push(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return { count: parts.length, bytes };
}

describe('a file in base64 pieces, for the share sheet in the iPhone app', () => {
  it('gives back the same bytes, whatever the piece size', async () => {
    const small = Uint8Array.from({ length: 1000 }, (_, i) => (i * 31 + 7) % 256);
    for (const piece of [3, 7, 999, 1000, 4096]) {
      const back = await rejoin(new Blob([small]), piece);
      expect(back.count).toBe(Math.ceil(small.length / piece));
      expect(back.bytes).toEqual(small);
    }
  });

  it('copes with pieces larger than one string conversion step', async () => {
    const large = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 131 + 17) % 256);
    const back = await rejoin(new Blob([large]), 65_538);
    expect(back.count).toBe(4);
    expect(back.bytes).toEqual(large);
  });

  it('writes an empty file as one empty piece', async () => {
    const back = await rejoin(new Blob([]), 3);
    expect(back.count).toBe(1);
    expect(back.bytes.length).toBe(0);
  });
});

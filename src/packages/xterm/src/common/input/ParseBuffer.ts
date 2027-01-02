/**
 * Orca: terminals share two spares, one for replays and one for live output, each checked out until the parser finishes.
 * @license MIT
 */

const SMALL_LIMIT = 16384;
const EMPTY = new Uint32Array(0);
let largeSpare: Uint32Array = EMPTY;
let smallSpare: Uint32Array = EMPTY;

export function borrowParseBuffer(size: number): Uint32Array {
  const large = size > SMALL_LIMIT;
  const spare = large ? largeSpare : smallSpare;
  if (spare.length < size) {
    return new Uint32Array(Math.max(4096, size));
  }
  if (large) {
    largeSpare = EMPTY;
  } else {
    smallSpare = EMPTY;
  }
  return spare;
}

/** Clears the decoded text before another session can borrow the storage. */
export function releaseParseBuffer(buffer: Uint32Array, used: number): Uint32Array {
  if (buffer.length > SMALL_LIMIT) {
    if (buffer.length > largeSpare.length) {
      largeSpare = buffer.fill(0);
    }
  } else if (buffer.length > smallSpare.length) {
    smallSpare = buffer.fill(0, 0, used);
  }
  return EMPTY;
}

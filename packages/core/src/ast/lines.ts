export interface Position {
  /** 1-based. */
  line: number;
  /** 1-based, in UTF-16 units. */
  col: number;
}

/** Converts offsets into positions. Lines end at `\n`, as in `files.line_count`. */
export type LineIndex = (offset: number) => Position;

export function createLineIndex(source: string): LineIndex {
  const lineStarts = [0];
  for (let at = source.indexOf("\n"); at !== -1; at = source.indexOf("\n", at + 1)) {
    lineStarts.push(at + 1);
  }

  return (offset) => {
    // Binary search for the last line that starts at or before the offset.
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >>> 1;
      if ((lineStarts[middle] ?? 0) <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, col: offset - (lineStarts[low] ?? 0) + 1 };
  };
}

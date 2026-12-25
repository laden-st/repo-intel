/** SQLite reads `LIMIT -1` as "no limit", so a limit from outside is checked before it is bound. */
export function assertLimit(limit: number, max: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > max) {
    throw new RangeError(`limit must be an integer from 1 to ${max}, got ${limit}`);
  }
}

/**
 * Collects lines and renders them.
 * Its line range must cover the whole class.
 */
export class Report {
  private readonly lines: string[] = [];

  /** Adds one line. */
  add(
    label: string,
    value: number,
  ): this {
    this.lines.push(`${label}: ${value}`);
    return this;
  }

  render(): string {
    return this.lines.join("\n");
  }
}

export default function createReport(
  title: string,
): Report {
  return new Report().add(title, 0);
}

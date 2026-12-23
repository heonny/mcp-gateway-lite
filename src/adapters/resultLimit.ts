export interface LimitedRows<T> {
  rows: T[];
  truncated: boolean;
}

export function limitRows<T>(rows: T[], maxRows: number): LimitedRows<T> {
  if (rows.length <= maxRows) {
    return { rows, truncated: false };
  }
  return { rows: rows.slice(0, maxRows), truncated: true };
}

export function toToolContent(
  text: string,
  truncated: boolean,
  maxRows: number,
  unit: "rows" | "elements" = "rows",
): Array<{ type: "text"; text: string }> {
  const content: Array<{ type: "text"; text: string }> = [{ type: "text", text }];
  if (truncated) {
    content.push({ type: "text", text: `Result truncated to the first ${maxRows} ${unit}.` });
  }
  return content;
}

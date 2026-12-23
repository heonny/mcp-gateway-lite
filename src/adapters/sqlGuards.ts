const allowedSqlKeywords = ["select", "with", "explain", "show", "describe", "desc", "values"];

const leadingNoise = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\()+/u;

function firstKeyword(sql: string): string {
  const match = /^[a-z]+/iu.exec(sql.replace(leadingNoise, ""));
  return match ? match[0].toLowerCase() : "";
}

// This is a first filter only: a statement that starts with an allowed keyword can still
// write (data-modifying CTEs, SELECT INTO, EXPLAIN ANALYZE). Each adapter enforces read-only
// execution and the single-statement rule on the server side.
export function validateReadOnlySql(sql: string): void {
  if (!allowedSqlKeywords.includes(firstKeyword(sql))) {
    throw new Error("Only read-only SQL statements are allowed.");
  }
}

import vm from "node:vm";

/**
 * Shape a `browser_evaluate` script so a function is called, not returned.
 *
 * Playwright's `page.evaluate(string)` evaluates the string as is, so a script
 * written as a function (`() => …`, `async () => { … }`) comes back as the
 * uncalled function, which serializes to `undefined`. When the script is a
 * single expression, wrap it so a function value is called with no arguments
 * and its result awaited, and any other value is returned (awaited) as before.
 * Anything else (statement lists, top-level `await`) is returned unchanged.
 */
export function evaluationScript(script: string): string {
  const expression = script.trim().replace(/;+$/, "").trimEnd();
  if (expression === "" || !isExpression(expression)) return script;
  return (
    `(async () => { const value = (${expression}\n); ` +
    `return typeof value === "function" ? await value() : await value; })()`
  );
}

/** Whether `source` parses as one expression; compiles it without running it. */
function isExpression(source: string): boolean {
  try {
    new vm.Script(`(${source}\n)`);
    return true;
  } catch {
    return false;
  }
}

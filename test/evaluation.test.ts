import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { evaluationScript } from "../src/evaluation";

/** Run a script the way the page would (a plain, non-function evaluation) and await the value. */
async function run(script: string, globals: Record<string, unknown> = {}): Promise<unknown> {
  return (await vm.runInNewContext(script, { ...globals })) as unknown;
}

describe("evaluationScript", () => {
  it.each([
    ["arrow", "() => 1 + 1"],
    ["async arrow", "async () => 1 + 1"],
    ["function", "function () { return 1 + 1; }"],
    ["async function", "async function () { return 1 + 1; }"],
    ["named function", "function two() { return 1 + 1; }"],
    [
      "async arrow with a body",
      "async () => {\n  const a = await Promise.resolve(1);\n  return a + 1;\n}",
    ],
  ])("calls a %s and returns its awaited result", async (_name, script) => {
    expect(await run(evaluationScript(script))).toBe(2);
  });

  it("calls a function that ends in a line comment", async () => {
    expect(await run(evaluationScript("() => 2 // two"))).toBe(2);
  });

  it("calls a function written with surrounding whitespace or a trailing semicolon", async () => {
    expect(await run(evaluationScript("\n  () => 2;  \n"))).toBe(2);
  });

  it("leaves a plain expression's value unchanged", async () => {
    const globals = { document: { title: "iso" } };
    expect(await run(evaluationScript("document.title"), globals)).toBe("iso");
    expect(await run(evaluationScript("1 + 1"))).toBe(2);
    expect(await run(evaluationScript("undefined"))).toBeUndefined();
  });

  it("leaves an IIFE's value unchanged", async () => {
    expect(await run(evaluationScript("(() => 2)()"))).toBe(2);
    expect(await run(evaluationScript("(async () => { return 2; })()"))).toBe(2);
  });

  it("returns an object literal as an object", async () => {
    expect(await run(evaluationScript("{ a: 1, b: [2] }"))).toEqual({ a: 1, b: [2] });
  });

  it.each([
    ["statements", "const a = 1; const b = 2; a + b"],
    ["top-level await", "await Promise.resolve(2)"],
    ["an if statement", "if (true) { 2 }"],
  ])("passes %s through untouched", (_name, script) => {
    expect(evaluationScript(script)).toBe(script);
  });

  it("still runs statements as before", async () => {
    expect(await run(evaluationScript("const a = 1; const b = 2; a + b"))).toBe(3);
  });
});

import test from "node:test";
import assert from "node:assert/strict";
import { Interpreter, displayResults, LanguageError } from "../src/index.ts";
import { single, singleton, unwrap } from "../src/values.ts";
import type { Closure, Value } from "../src/values.ts";

test("callable classification uses the existing overload representation", () => {
  const interpreter = new Interpreter();
  const closure = (source: string): Closure => {
    const value = unwrap(single(interpreter.run(source)));
    assert.equal(value.kind, "closure");
    if (value.kind !== "closure") throw new Error("expected a closure");
    return value;
  };
  const integer = closure("(x :: Int) -> x");
  const string = closure("(x :: String) -> x");
  const abstract = closure("(x :: (pattern Int64)) -> x");
  const polymorphic = single(interpreter.run("PolymorphicValue"));
  const matches = (value: Value) =>
    displayResults(
      interpreter.call("matches", singleton(value), singleton(polymorphic)),
    );
  const group = (candidates: Closure[]): Value => ({
    kind: "overload",
    name: "host group",
    candidates,
  });
  assert.equal(matches(group([integer, string])), "True");
  assert.equal(matches(group([integer])), "False");
  assert.equal(matches(group([abstract])), "True");
  assert.equal(matches(group([])), "False");
});

test("classification binding does not introduce a reserved or portable atom", () => {
  const interpreter = new Interpreter();
  assert.equal(
    displayResults(interpreter.run("PolymorphicValue .matches Type")),
    "True",
  );
  assert.equal(
    displayResults(
      interpreter.run(":PolymorphicValue .matches UpperCamelSymbol"),
    ),
    "True",
  );
  assert.throws(
    () => interpreter.run("toString(Type)(PolymorphicValue)"),
    (error: unknown) =>
      error instanceof LanguageError &&
      error.diagnostic.code === "E_TYPE_SERIALIZATION",
  );
  assert.throws(
    () => interpreter.run("def identity(x :: Int) x\nidentity"),
    (error: unknown) =>
      error instanceof LanguageError &&
      error.diagnostic.code === "E_FUNCTION_NOT_VALUE",
  );
});

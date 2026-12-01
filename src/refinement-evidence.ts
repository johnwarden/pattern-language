/**
 * Refinement evidence helpers: Predicate case inventory, predicate ids on
 * refined types, and definition-time evidence obligation checking.
 */
import {
  LanguageError,
  binary,
  operator,
  isName,
  fieldPattern,
  positional,
} from "./syntax.ts";
import type { Syntax, Field } from "./syntax.ts";
import type {
  TypeValue,
  Closure,
  Value,
  Candidate,
  Binding,
} from "./values.ts";
import {
  Scope,
  unwrap,
  asNumeric,
  equal,
  valSymbol,
  concreteSpace,
} from "./values.ts";
import {
  isRational,
  fitsFixedNumeric,
  isFixedNumericKind,
  fitPredicateFor,
  fixedNumericTypeName,
  promoteArithmeticKinds,
  type FixedNumericKind,
} from "./rational.ts";
import type { Pattern } from "./pattern.ts";
import { runtimeDependency, patternExpressions } from "./availability.ts";

/** Predicate enum cases: initial refinement cases plus fixed-format fit cases
 * from specs/fixed-precision-numbers.md. `isNegative` is also required by
 * overload-disjointness examples in type-values.
 */
export const PREDICATE_CASES = [
  "isNonZero",
  "isPositive",
  "isNegative",
  "isSquare",
  "fitsInt32",
  "fitsInt64",
  "fitsUInt64",
  "fitsFloat32",
  "fitsFloat64",
] as const;
export type PredicateCase = (typeof PREDICATE_CASES)[number];

export function isPredicateCase(name: string): name is PredicateCase {
  return (PREDICATE_CASES as readonly string[]).includes(name);
}

/** Structural predicate id stored on refinement map patterns. */
export type PredicateId = string;

export function predicateIdFromIdentity(
  identity: unknown,
): PredicateId | undefined {
  if (
    Array.isArray(identity) &&
    identity[0] === "predicate" &&
    identity.length >= 2
  ) {
    const id = identity[1];
    if (typeof id === "string") return id;
    if (typeof id === "number") return "fn:" + id;
    if (Array.isArray(id)) return "fn:" + id.join(",");
  }
}

/** Collect predicate ids required by a type (including nested refinements). */
export function predicatesOfType(type: TypeValue): Set<PredicateId> {
  const found = new Set<PredicateId>();
  // Use the type's own key, not structural typeIdentity: a named alias such as
  // `def Positive … .where …` shares typeIdentity with its refinement body, and
  // collapsing those would skip the map that carries the predicate id.
  const seen = new Set<string>();
  const visitType = (t: TypeValue) => {
    if (seen.has(t.key)) return;
    seen.add(t.key);
    if (t.unionMembers) {
      for (const m of t.unionMembers) visitType(m);
      return;
    }
    visitPattern(t.pattern());
  };
  const visitPattern = (p: Pattern<Value>) => {
    switch (p.kind) {
      case "map": {
        const id = predicateIdFromIdentity(p.identity);
        if (id) found.add(id);
        visitPattern(p.pattern);
        break;
      }
      case "ref":
        if (
          p.referent &&
          typeof p.referent === "object" &&
          "kind" in p.referent &&
          (p.referent as TypeValue).kind === "type"
        )
          visitType(p.referent as TypeValue);
        else visitPattern(p.resolve());
        break;
      case "capture":
      case "label":
      case "row":
        visitPattern(p.pattern);
        break;
      case "union":
        for (const c of p.choices) visitPattern(c);
        break;
      // Structural shapes keep nested field/element refinements on those
      // slots; they are not obligations on the compound value as a whole.
      default:
        break;
    }
  };
  visitType(type);
  return found;
}

export type EvidenceMap = Map<string, Set<PredicateId>>;

export function emptyEvidence(): EvidenceMap {
  return new Map();
}

export function copyEvidence(evidence: EvidenceMap): EvidenceMap {
  const copy: EvidenceMap = new Map();
  for (const [name, ids] of evidence) copy.set(name, new Set(ids));
  return copy;
}

export function addEvidence(
  evidence: EvidenceMap,
  name: string,
  ids: Iterable<PredicateId>,
): void {
  let set = evidence.get(name);
  if (!set) {
    set = new Set();
    evidence.set(name, set);
  }
  for (const id of ids) set.add(id);
}

/**
 * Replace evidence for a binding. A new binding starts empty; callers then
 * add annotation predicates or copy evidence from a source binding.
 * Keyed by binding identity: shadowing must not keep the shadowed name's set.
 */
export function setEvidence(
  evidence: EvidenceMap,
  name: string,
  ids: Iterable<PredicateId> = [],
): void {
  evidence.set(name, new Set(ids));
}

/** Evidence known for `name` under the binding-identity rule. */
export function evidenceOf(
  evidence: EvidenceMap,
  name: string,
  scope?: Scope,
): Set<PredicateId> {
  if (evidence.has(name)) return new Set(evidence.get(name));
  if (!scope) return new Set();
  // A local binding without an evidence entry starts with none.
  if (scope.bindings.has(name)) return new Set();
  const parent = scope.parent as
    | (Scope & { evidence?: EvidenceMap })
    | undefined;
  if (parent?.evidence) return evidenceOf(parent.evidence, name, parent);
  return new Set();
}

export function hasEvidence(
  evidence: EvidenceMap,
  name: string,
  required: Set<PredicateId>,
  scope?: Scope,
): boolean {
  if (!required.size) return true;
  // A present entry (including an empty tombstone) is this binding's evidence.
  if (evidence.has(name)) {
    const local = evidence.get(name)!;
    return [...required].every((id) => local.has(id));
  }
  if (!scope) return false;
  // Shadowing: a local binding does not inherit parent evidence by name.
  if (scope.bindings.has(name)) return false;
  const parent = scope.parent as
    | (Scope & { evidence?: EvidenceMap })
    | undefined;
  if (parent?.evidence)
    return hasEvidence(parent.evidence, name, required, parent);
  return false;
}

/** Bare name designator after peeling packs and ascriptions. */
function bareDesignator(
  expression: Syntax,
): Extract<Syntax, { kind: "symbol" }> | undefined {
  let n = expression;
  while (true) {
    const annotation = binary(n, "::");
    if (annotation) {
      n = annotation[0];
      continue;
    }
    if (n.kind === "pack" && n.body.length === 1) {
      n = n.body[0].value;
      continue;
    }
    break;
  }
  return n.kind === "symbol" && !n.quoted ? n : undefined;
}

/** `x .matches T` desugars to matches(x)(T). */
export function matchesCheck(
  condition: Syntax,
):
  | { subject: Extract<Syntax, { kind: "symbol" }>; type: Syntax }
  | undefined {
  if (condition.kind !== "apply") return;
  const inner = condition.head;
  if (inner.kind !== "apply") return;
  if (!isName(inner.head, "matches")) return;
  if (inner.body.length !== 1 || condition.body.length !== 1) return;
  const subject = inner.body[0].value;
  if (subject.kind !== "symbol" || subject.quoted) return;
  return { subject, type: condition.body[0].value };
}

/**
 * Definition bodies may still hold surface `assert condition` sequences before
 * AssertStatement elaboration. Recognize both shapes.
 */
export function surfaceAssert(
  n: Syntax,
): { condition: Syntax } | undefined {
  if (n.kind === "form" && n.name === "AssertStatement") {
    const condition = n.captures.get("condition")?.fields[0]?.value;
    if (condition) return { condition };
    return;
  }
  if (n.kind !== "sequence" || n.items.length < 2) return;
  const head = n.items[0];
  if (head.kind !== "symbol" || head.quoted || head.name !== "assert") return;
  if (n.items.length === 2) return { condition: n.items[1] };
  // Spaced operands after assert: treat the remainder as one sequence condition.
  return {
    condition: { kind: "sequence", items: n.items.slice(1), span: n.span },
  };
}

/**
 * Definition bodies may still hold surface `if cond … else …` sequences
 * before IfExpression elaboration. Recognize both shapes.
 */
export function surfaceIf(
  n: Syntax,
):
  | { condition: Syntax; consequent: Syntax; alternative: Syntax }
  | undefined {
  if (n.kind === "form" && n.name === "IfExpression") {
    const condition = n.captures.get("condition")?.fields[0]?.value;
    const consequent = n.captures.get("consequent")?.fields[0]?.value;
    const alternative = n.captures.get("alternative")?.fields[0]?.value;
    if (condition && consequent && alternative)
      return { condition, consequent, alternative };
    return;
  }
  if (n.kind !== "block" || n.lines.length < 2) return;
  const first =
    n.lines[0].kind === "sequence" && n.lines[0].items.length >= 3
      ? n.lines[0]
      : undefined;
  const second =
    n.lines[1].kind === "sequence" && n.lines[1].items.length >= 2
      ? n.lines[1]
      : undefined;
  if (
    !first ||
    !second ||
    first.items[0].kind !== "symbol" ||
    first.items[0].quoted ||
    first.items[0].name !== "if" ||
    second.items[0].kind !== "symbol" ||
    second.items[0].quoted ||
    second.items[0].name !== "else"
  )
    return;
  return {
    condition: first.items[1],
    consequent: first.items[2],
    alternative: second.items[1],
  };
}

export type TypeResolver = (syntax: Syntax, env: Scope) => TypeValue;
export type CaptureNames = (pattern: Syntax) => Set<string>;

/** Names that carry runtime provenance even after a local binding. */
type RuntimeNames = Set<string>;

/**
 * Private record of one operand already supplied to a mixed-fit / nonzero
 * arithmetic partial. Kind, constant/runtime status, binding identity,
 * evidence and computation provenance are fixed at capture and must not be
 * re-resolved through a later shadow of the same spelling. Aliases copy this
 * record; evaluated native `applied` Values reconstruct a constant record.
 */
type AppliedOperand = {
  /** Absent only for value-reconstructed constant slots from `native.applied`. */
  expression?: Syntax;
  /** Binding object identity when the operand was a bare name at capture. */
  binding?: Binding;
  /** Evidence known for that binding at capture time. */
  evidenceAtCapture?: Set<PredicateId>;
  /** Static numeric kind known at capture. */
  kind?: FixedNumericKind | "rational";
  /** True when the operand had no runtime dependency at capture. */
  isConstant: boolean;
  /**
   * Runtime names (with binding identity) this expression depended on at
   * capture. Bare runtime names list themselves; computations list their
   * dependency. Empty for constants.
   */
  provenance: { name: string; binding?: Binding }[];
};

/**
 * Local aliases of mixed-fit arithmetic operators and their saved partials.
 * Declaration checking must see `add = +` and `saved = add(n)` the same way
 * as the infix operator head.
 */
type ArithmeticAlias =
  | { kind: "op"; name: string }
  | { kind: "partial"; op: string; applied: AppliedOperand[] };

type ArithmeticAliases = Map<string, ArithmeticAlias>;

/** Natives that convert a NumericValue into a fixed concrete format. */
const FIXED_CONVERTER_KINDS: Record<string, FixedNumericKind> = {
  int32: "int32",
  int64: "int64",
  uint64: "uint64",
  float32: "float32",
  float64: "float64",
};

/**
 * Walk a function body and reject refined uses of runtime names that lack
 * evidence. Constants are left to ordinary evaluation.
 */
export function checkBodyEvidence(options: {
  body: Syntax;
  env: Scope;
  evidence: EvidenceMap;
  binders: CaptureNames;
  resolveType: TypeResolver;
}): void {
  const { body, binders, resolveType } = options;
  const walkIf = (
    branch: { condition: Syntax; consequent: Syntax; alternative: Syntax },
    evidence: EvidenceMap,
    bound: Set<string>,
    runtimeNames: RuntimeNames,
    scope: Scope,
    aliases: ArithmeticAliases,
  ) => {
    const check = matchesCheck(branch.condition);
    if (check) {
      let type: TypeValue | undefined;
      try {
        type = resolveType(check.type, scope);
      } catch {
        type = undefined;
      }
      const thenEvidence = copyEvidence(evidence);
      if (type)
        addEvidence(thenEvidence, check.subject.name, predicatesOfType(type));
      walk(branch.condition, evidence, bound, runtimeNames, scope, aliases);
      // Branch bodies are lexical scopes: bindings must not rewrite outer slots.
      walk(
        branch.consequent,
        thenEvidence,
        bound,
        runtimeNames,
        new Scope(scope),
        new Map(aliases),
      );
      walk(
        branch.alternative,
        evidence,
        bound,
        runtimeNames,
        new Scope(scope),
        new Map(aliases),
      );
      return;
    }
    walk(branch.condition, evidence, bound, runtimeNames, scope, aliases);
    walk(
      branch.consequent,
      evidence,
      bound,
      runtimeNames,
      new Scope(scope),
      new Map(aliases),
    );
    walk(
      branch.alternative,
      evidence,
      bound,
      runtimeNames,
      new Scope(scope),
      new Map(aliases),
    );
  };
  const walkAssert = (
    condition: Syntax,
    evidence: EvidenceMap,
    bound: Set<string>,
    runtimeNames: RuntimeNames,
    scope: Scope,
    aliases: ArithmeticAliases,
  ) => {
    walk(condition, evidence, bound, runtimeNames, scope, aliases);
    // An assert always stops execution on failure, so a `.matches` check
    // establishes evidence for later statements in this scope.
    const check = matchesCheck(condition);
    if (!check) return;
    let type: TypeValue | undefined;
    try {
      type = resolveType(check.type, scope);
    } catch {
      type = undefined;
    }
    if (type) addEvidence(evidence, check.subject.name, predicatesOfType(type));
  };
  const walk = (
    n: Syntax,
    evidence: EvidenceMap,
    bound: Set<string>,
    runtimeNames: RuntimeNames,
    scope: Scope,
    aliases: ArithmeticAliases,
  ) => {
    if (
      n.kind === "literal" ||
      n.kind === "symbol" ||
      n.kind === "quote" ||
      n.kind === "typedQuote" ||
      n.kind === "template"
    )
      return;
    const assertion = surfaceAssert(n);
    if (assertion) {
      walkAssert(
        assertion.condition,
        evidence,
        bound,
        runtimeNames,
        scope,
        aliases,
      );
      return;
    }
    if (n.kind === "form") {
      const branch = surfaceIf(n);
      if (branch) {
        walkIf(branch, evidence, bound, runtimeNames, scope, aliases);
        return;
      }
      if (n.name === "Definition" || n.name === "MacroRegistration") return;
      for (const [, capture] of n.captures)
        for (const field of capture.fields)
          walk(field.value, evidence, bound, runtimeNames, scope, aliases);
      return;
    }
    if (n.kind === "block") {
      // Block bindings are lexical: isolate slots from the surrounding scope.
      const localScope = new Scope(scope);
      const localBound = new Set(bound);
      const localEvidence = copyEvidence(evidence);
      const localRuntime = new Set(runtimeNames);
      const localAliases = new Map(aliases);
      for (let i = 0; i < n.lines.length; ) {
        // An if/else occupying the next two lines grants evidence only in the
        // consequent; keep walking any statements that follow the conditional.
        if (i + 1 < n.lines.length) {
          const pair = surfaceIf({
            kind: "block",
            lines: n.lines.slice(i, i + 2),
            span: n.span,
          });
          if (pair) {
            walkIf(
              pair,
              localEvidence,
              localBound,
              localRuntime,
              localScope,
              localAliases,
            );
            i += 2;
            continue;
          }
        }
        const line = n.lines[i++];
        const item =
          line.kind === "sequence" && line.items.length === 1
            ? line.items[0]
            : line;
        const binding = operator(item, "=");
        if (binding) {
          for (const expression of patternExpressions({
            kind: "pack",
            body: binding[0],
          }))
            walk(
              expression,
              localEvidence,
              localBound,
              localRuntime,
              localScope,
              localAliases,
            );
          for (const field of binding[1])
            walk(
              field.value,
              localEvidence,
              localBound,
              localRuntime,
              localScope,
              localAliases,
            );
          requirePatternEvidence(
            binding[0],
            binding[1],
            localEvidence,
            localBound,
            localRuntime,
            localScope,
            binders,
            resolveType,
          );
          const rhsRuntime = binding[1].some((field) =>
            expressionDependsOnRuntime(
              field.value,
              localScope,
              binders,
              localBound,
              localRuntime,
            ),
          );
          // A sole bare RHS name is a direct copy; its evidence transfers.
          const copiedFrom =
            binding[1].length === 1
              ? bareDesignator(binding[1][0].value)
              : undefined;
          if (binding[1].length === 1) {
            for (const name of binders({ kind: "pack", body: binding[0] })) {
              const alias = arithmeticAliasOf(
                binding[1][0].value,
                localScope,
                localAliases,
                localEvidence,
                binders,
                localBound,
                localRuntime,
                resolveType,
              );
              if (alias) localAliases.set(name, alias);
            }
          }
          for (const name of binders({ kind: "pack", body: binding[0] })) {
            let annotatedType: TypeValue | undefined;
            let annotationEvidence: Set<PredicateId> | undefined;
            for (const field of binding[0]) {
              const annotation = binary(field.value, "::");
              const capture =
                field.value.kind === "symbol"
                  ? field.value
                  : annotation?.[0].kind === "symbol"
                    ? annotation[0]
                    : undefined;
              if (!capture || capture.quoted || capture.name !== name) continue;
              if (annotation) {
                try {
                  annotatedType = resolveType(annotation[1], localScope);
                  annotationEvidence = predicatesOfType(annotatedType);
                } catch {
                  /* type errors surface elsewhere */
                }
              }
            }
            // New binding identity: clear any shadowed evidence first.
            if (annotationEvidence) setEvidence(localEvidence, name, annotationEvidence);
            else if (copiedFrom)
              setEvidence(
                localEvidence,
                name,
                evidenceOf(localEvidence, copiedFrom.name, localScope),
              );
            else setEvidence(localEvidence, name);
            if (rhsRuntime) {
              // Preserve runtime provenance through aliases such as `alias = n`.
              localRuntime.add(name);
              localScope.runtimeBindings.add(name);
              let type = annotatedType;
              if (!type) {
                const source = binding[1]
                  .map((field) =>
                    runtimeSubject(
                      field.value,
                      localScope,
                      binders,
                      localBound,
                      localRuntime,
                    ),
                  )
                  .find(Boolean);
                if (source) {
                  const prior = localScope.get(source.name);
                  if (
                    prior &&
                    "kind" in prior &&
                    prior.kind === "slot" &&
                    prior.type?.kind === "type"
                  )
                    type = prior.type;
                }
              }
              if (!type) {
                try {
                  type = resolveType(
                    { kind: "symbol", name: "Any", quoted: false },
                    localScope,
                  );
                } catch {
                  /* keep undefined only if Any is unavailable */
                }
              }
              if (type)
                localScope.bindings.set(name, {
                  kind: "slot",
                  type,
                  value: valSymbol("\0runtime"),
                });
            } else {
              localBound.add(name);
              let type = annotatedType;
              // Constant fixed arithmetic / converters keep their format on the
              // binding so later mixed uses still see a concrete operand kind.
              if (!type && binding[1].length === 1) {
                const kind = operandNumericKind(
                  binding[1][0].value,
                  localScope,
                  resolveType,
                  localAliases,
                );
                if (isFixedNumericKind(kind)) {
                  try {
                    type = resolveType(
                      {
                        kind: "symbol",
                        name: fixedNumericTypeName(kind),
                        quoted: false,
                      },
                      localScope,
                    );
                  } catch {
                    /* type errors surface elsewhere */
                  }
                }
              }
              if (type)
                localScope.bindings.set(name, {
                  kind: "slot",
                  type,
                  value: valSymbol("\0bound"),
                });
            }
          }
        } else {
          walk(
            item,
            localEvidence,
            localBound,
            localRuntime,
            localScope,
            localAliases,
          );
        }
      }
      return;
    }
    if (n.kind === "pack") {
      for (const field of n.body)
        walk(field.value, evidence, bound, runtimeNames, scope, aliases);
      return;
    }
    if (n.kind === "sequence") {
      for (const item of n.items)
        walk(item, evidence, bound, runtimeNames, scope, aliases);
      return;
    }
    if (n.kind === "postfix") {
      walk(n.operand, evidence, bound, runtimeNames, scope, aliases);
      return;
    }
    const arrow = operator(n, "->");
    if (arrow) {
      for (const expression of patternExpressions({
        kind: "pack",
        body: arrow[0],
      }))
        walk(expression, evidence, bound, runtimeNames, scope, aliases);
      // Lambda parameters live in a child checker scope so they cannot change
      // the surrounding function's bindings, types, or evidence.
      const localScope = new Scope(scope);
      const localEvidence = copyEvidence(evidence);
      const localBound = new Set(bound);
      const localRuntime = new Set(runtimeNames);
      const localAliases = new Map(aliases);
      for (const name of binders({ kind: "pack", body: arrow[0] })) {
        let annotatedType: TypeValue | undefined;
        let annotationEvidence: Set<PredicateId> | undefined;
        for (const field of arrow[0]) {
          const annotation = binary(field.value, "::");
          const capture =
            field.value.kind === "symbol"
              ? field.value
              : annotation?.[0].kind === "symbol"
                ? annotation[0]
                : undefined;
          if (!capture || capture.quoted || capture.name !== name) continue;
          if (annotation) {
            try {
              annotatedType = resolveType(annotation[1], scope);
              annotationEvidence = predicatesOfType(annotatedType);
            } catch {
              /* type errors surface elsewhere */
            }
          }
        }
        // Lambda parameters are a new binding identity: no inherited evidence.
        setEvidence(localEvidence, name, annotationEvidence ?? []);
        localRuntime.add(name);
        localScope.runtimeBindings.add(name);
        const type =
          annotatedType ??
          (() => {
            try {
              return resolveType(
                { kind: "symbol", name: "Any", quoted: false },
                scope,
              );
            } catch {
              return undefined;
            }
          })();
        if (type)
          localScope.bindings.set(name, {
            kind: "slot",
            type,
            value: valSymbol("\0runtime"),
          });
      }
      for (const field of arrow[1])
        walk(
          field.value,
          localEvidence,
          localBound,
          localRuntime,
          localScope,
          localAliases,
        );
      return;
    }
    const annotation = binary(n, "::");
    if (annotation) {
      walk(annotation[0], evidence, bound, runtimeNames, scope, aliases);
      requireExpressionEvidence(
        annotation[0],
        annotation[1],
        evidence,
        bound,
        runtimeNames,
        scope,
        binders,
        resolveType,
      );
      return;
    }
    walk(n.head, evidence, bound, runtimeNames, scope, aliases);
    for (const field of n.body)
      walk(field.value, evidence, bound, runtimeNames, scope, aliases);
    requireCallEvidence(
      n,
      evidence,
      bound,
      runtimeNames,
      scope,
      binders,
      resolveType,
      aliases,
    );
  };
  walk(body, options.evidence, new Set(), new Set(), options.env, new Map());
}

/** True when `expression` is the bare runtime name (not a computation over it). */
function isDirectRuntimeDesignator(
  expression: Syntax,
  name: string,
): boolean {
  const designator = bareDesignator(expression);
  return !!designator && designator.name === name;
}

function expressionDependsOnRuntime(
  expression: Syntax,
  env: Scope,
  binders: CaptureNames,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
): boolean {
  if (expression.kind === "symbol" && !expression.quoted) {
    if (runtimeNames.has(expression.name)) return true;
  }
  return !!runtimeSubject(expression, env, binders, bound, runtimeNames);
}

function runtimeSubject(
  expression: Syntax,
  env: Scope,
  binders: CaptureNames,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
): Extract<Syntax, { kind: "symbol" }> | undefined {
  if (expression.kind === "symbol" && !expression.quoted) {
    if (runtimeNames.has(expression.name)) return expression;
  }
  const dependency = runtimeDependency(expression, env, binders, bound);
  if (dependency && runtimeNames.has(dependency.name)) return dependency;
  if (
    dependency &&
    !bound.has(dependency.name) &&
    !runtimeNames.has(dependency.name)
  )
    return dependency;
  // A local alias recorded in runtimeNames is found above; peel nested forms.
  if (expression.kind === "symbol" && runtimeNames.has(expression.name))
    return expression;
  return dependency;
}

function requireExpressionEvidence(
  expression: Syntax,
  typeSyntax: Syntax,
  evidence: EvidenceMap,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
  env: Scope,
  binders: CaptureNames,
  resolveType: TypeResolver,
  typeEnv: Scope = env,
): void {
  let type: TypeValue;
  try {
    type = resolveType(typeSyntax, typeEnv);
  } catch {
    return;
  }
  requireTypeEvidence(
    expression,
    type,
    evidence,
    bound,
    runtimeNames,
    env,
    binders,
  );
}

/** Positional field types from a struct/constructor type pattern. */
function fieldTypesOf(type: TypeValue): TypeValue[] | undefined {
  const fields: TypeValue[] = [];
  const visit = (p: Pattern<Value>): boolean => {
    switch (p.kind) {
      case "ref":
        if (
          p.referent &&
          typeof p.referent === "object" &&
          "kind" in p.referent &&
          (p.referent as TypeValue).kind === "type"
        )
          return visit((p.referent as TypeValue).pattern());
        return visit(p.resolve());
      case "capture":
      case "label":
      case "row":
      case "map":
        return visit(p.pattern);
      case "union":
        // Ambiguous field shape — not a single constructor alignment.
        return false;
      case "fields":
        for (const part of p.parts) {
          if (!visitFieldPart(part)) return false;
        }
        return true;
      case "sequence":
        for (const part of p.parts) {
          if (!visitFieldPart(part)) return false;
        }
        return true;
      case "node":
        return visit(p.body);
      default:
        return false;
    }
  };
  const visitFieldPart = (p: Pattern<Value>): boolean => {
    if (p.kind === "label" || p.kind === "row") return visitFieldPart(p.pattern);
    if (p.kind === "capture") return visitFieldPart(p.pattern);
    if (
      p.kind === "ref" &&
      p.referent &&
      typeof p.referent === "object" &&
      "kind" in p.referent &&
      (p.referent as TypeValue).kind === "type"
    ) {
      fields.push(p.referent as TypeValue);
      return true;
    }
    // Typed field stored as map/ref chain.
    if (p.kind === "map") return visitFieldPart(p.pattern);
    return false;
  };
  if (!visit(type.pattern())) return;
  return fields.length ? fields : undefined;
}

function requireTypeEvidence(
  expression: Syntax,
  type: TypeValue,
  evidence: EvidenceMap,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
  env: Scope,
  binders: CaptureNames,
): void {
  // Align constructor arguments with struct field refinements (including
  // each member of an abstract union of shapes).
  if (expression.kind === "apply" && expression.body.length) {
    const members = type.unionMembers ?? [type];
    let aligned = false;
    for (const member of members) {
      const fieldTypes = fieldTypesOf(member);
      if (!fieldTypes || fieldTypes.length !== expression.body.length) continue;
      aligned = true;
      for (let i = 0; i < fieldTypes.length; i++)
        requireTypeEvidence(
          expression.body[i].value,
          fieldTypes[i],
          evidence,
          bound,
          runtimeNames,
          env,
          binders,
        );
    }
    if (aligned) return;
  }
  const required = predicatesOfSelected(type, expression, env, binders, bound);
  if (!required.size) return;
  const dependency = runtimeSubject(
    expression,
    env,
    binders,
    bound,
    runtimeNames,
  );
  if (!dependency) return;
  // Evidence for `n` does not establish predicates for a computation over `n`.
  if (!isDirectRuntimeDesignator(expression, dependency.name)) {
    throw new LanguageError(
      "missing refinement evidence for computed value from " + dependency.name,
      expression.span,
      {
        code: "E_NO_METHOD",
        phase: "declaration",
        notes: [
          "A runtime computation needs its own evidence before a refined use; input evidence does not transfer.",
        ],
      },
    );
  }
  if (hasEvidence(evidence, dependency.name, required, env)) return;
  throw new LanguageError(
    "missing refinement evidence for " + dependency.name,
    dependency.span ?? expression.span,
    {
      code: "E_NO_METHOD",
      phase: "declaration",
      notes: [
        "A runtime value needs evidence from its type or an explicit check before a refined use.",
      ],
    },
  );
}

/**
 * Predicates required by `type` for this expression. Multi-member unions only
 * contribute predicates from members whose erased base matches the argument's
 * static type (so Float64 does not owe PositiveInt's isPositive).
 */
function predicatesOfSelected(
  type: TypeValue,
  expression: Syntax,
  env: Scope,
  binders: CaptureNames,
  bound: Set<string>,
): Set<PredicateId> {
  const members = type.unionMembers;
  if (!members || members.length <= 1) return predicatesOfType(type);
  void binders;
  void bound;
  let argType: TypeValue | undefined;
  const annotation = binary(expression, "::");
  if (annotation) {
    try {
      // Compare by resolved type when the checker can resolve the ascription.
      // Fall back to the symbol name for simple `:: Int` forms.
      const ascribed = annotation[1];
      if (ascribed.kind === "symbol" && !ascribed.quoted) {
        const binding = env.get(ascribed.name);
        argType =
          binding && "kind" in binding && binding.kind === "type"
            ? binding
            : undefined;
        if (!argType) {
          const matching = members.filter((member) => {
            const base = member.baseType ?? member;
            return base.name === ascribed.name || member.name === ascribed.name;
          });
          if (matching.length)
            return matching.reduce((ids, member) => {
              for (const id of predicatesOfType(member)) ids.add(id);
              return ids;
            }, new Set<PredicateId>());
        }
      }
    } catch {
      /* fall through */
    }
  } else if (expression.kind === "symbol" && !expression.quoted) {
    const binding = env.get(expression.name);
    if (
      binding &&
      "kind" in binding &&
      binding.kind === "slot" &&
      binding.type?.kind === "type"
    )
      argType = binding.type;
  }
  if (argType) {
    const argMembers = argType.unionMembers?.length
      ? argType.unionMembers
      : [argType];
    const required = new Set<PredicateId>();
    let matched = false;
    for (const argMember of argMembers) {
      const argBase = argMember.baseType ?? argMember;
      const matching = members.filter((member) => {
        const base = member.baseType ?? member;
        return (
          base.key === argBase.key ||
          base.name === argBase.name ||
          member.key === argMember.key ||
          member.name === argMember.name ||
          member.key === argType!.key ||
          member.name === argType!.name
        );
      });
      if (!matching.length) continue;
      matched = true;
      for (const member of matching)
        for (const id of predicatesOfType(member)) required.add(id);
    }
    // Typed argument that matches no member: no predicate obligation here.
    return matched ? required : new Set();
  }
  // Untyped designator: do not demand every member's predicates at once.
  return new Set();
}

function requirePatternEvidence(
  pattern: Field<Syntax>[],
  values: Field<Syntax>[],
  evidence: EvidenceMap,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
  env: Scope,
  binders: CaptureNames,
  resolveType: TypeResolver,
): void {
  if (pattern.length === 1 && values.length === 1) {
    const annotation = binary(pattern[0].value, "::");
    if (annotation)
      requireExpressionEvidence(
        values[0].value,
        annotation[1],
        evidence,
        bound,
        runtimeNames,
        env,
        binders,
        resolveType,
      );
  }
}

/** Native operators whose trailing operand requires isNonZero evidence. */
const NONZERO_DIVISOR_OPS = new Set(["/", "%", "div", "flDiv"]);
/** Native arithmetic that may demand a fit predicate on a NumericValue operand. */
const MIXED_FIT_OPS = new Set(["+", "-", "*", "/", "%", "div", "flDiv"]);

/** Walk a type (and its pattern) for a fixed or rational numeric kind. */
function numericKindFromType(
  type: TypeValue,
): FixedNumericKind | "rational" | undefined {
  const direct = type.numeric ?? type.baseType?.numeric;
  if (isFixedNumericKind(direct)) return direct;
  if (direct === "rational" || type.name === "NumericValue") return "rational";
  if (type.baseType) {
    const nested = numericKindFromType(type.baseType);
    if (nested) return nested;
  }
  if (type.unionMembers?.length) {
    const kinds = type.unionMembers
      .map((member) => numericKindFromType(member))
      .filter((k): k is FixedNumericKind | "rational" => k !== undefined);
    if (kinds.length && kinds.every((k) => k === kinds[0])) return kinds[0];
  }
  // Named `pattern Float .where …` declarations keep identity on a ref and
  // may omit numeric metadata; recover it from the pattern body.
  try {
    const pattern = type.pattern();
    const seen = new Set<unknown>();
    const walk = (
      p: Pattern<Value>,
    ): FixedNumericKind | "rational" | undefined => {
      const key = "key" in p ? p.key : p;
      if (seen.has(key)) return;
      seen.add(key);
      switch (p.kind) {
        case "map":
          return walk(p.pattern);
        case "ref":
          if (
            p.referent &&
            typeof p.referent === "object" &&
            "kind" in p.referent &&
            (p.referent as TypeValue).kind === "type"
          )
            return numericKindFromType(p.referent as TypeValue);
          return walk(p.resolve());
        case "union": {
          // Single-member abstract unions such as `pattern Float .where …`
          // still denote that member's numeric kind.
          if (p.choices.length === 1) return walk(p.choices[0]);
          const kinds = p.choices
            .map((choice) => walk(choice))
            .filter((k): k is FixedNumericKind | "rational" => k !== undefined);
          if (kinds.length && kinds.every((k) => k === kinds[0]))
            return kinds[0];
          return;
        }
        case "capture":
        case "label":
        case "row":
          return walk(p.pattern);
        case "test": {
          const identity = p.identity;
          if (Array.isArray(identity) && identity[0] === "primitive") {
            const kind = identity[1];
            if (isFixedNumericKind(kind) || kind === "rational") return kind;
          }
          return;
        }
        default:
          return;
      }
    };
    return walk(pattern);
  } catch {
    return;
  }
}

/**
 * True when the operand is positively a bare NumericValue (or refinement of
 * it). Literals and NumericValue-typed names qualify; fixed-format values do
 * not.
 */
function isBareNumericValueOperand(
  expression: Syntax,
  env: Scope,
  resolveType: TypeResolver,
): boolean {
  const annotation = binary(expression, "::");
  if (annotation) {
    try {
      const type = resolveType(annotation[1], env);
      return numericKindFromType(type) === "rational";
    } catch {
      return false;
    }
  }
  if (expression.kind === "literal") return true;
  const name = bareDesignator(expression);
  if (!name) return false;
  const binding = env.get(name.name);
  if (!(binding && "kind" in binding)) return false;
  if (binding.kind === "slot" && binding.type?.kind === "type")
    return numericKindFromType(binding.type) === "rational";
  const space = concreteSpace(binding as Value);
  if (isFixedNumericKind(space?.numeric)) return false;
  return space?.numeric === "rational" || !!asNumeric(binding as Value);
}

/**
 * Underlying mixed-fit operator for a head expression, including local
 * aliases and evaluated natives. Does not capture operands.
 */
function resolveArithmeticOpName(
  expression: Syntax,
  env: Scope,
  aliases?: ArithmeticAliases,
): string | undefined {
  const name = bareDesignator(expression);
  if (!name) return;
  if (MIXED_FIT_OPS.has(name.name)) return name.name;
  const alias = aliases?.get(name.name);
  if (alias) return alias.kind === "op" ? alias.name : alias.op;
  const binding = env.get(name.name);
  if (!(binding && "kind" in binding)) return;
  const value = unwrap(binding as Value);
  if (value.kind === "native" && MIXED_FIT_OPS.has(value.name)) return value.name;
}

/**
 * Applied-operand records already supplied to `headName`: local alias first,
 * otherwise evaluated `native.applied` Values. Same source as fit/nonzero
 * resolution so a global-scope partial is visible inside a function.
 */
function resolvedAppliedOperands(
  headName: string,
  env: Scope,
  aliases?: ArithmeticAliases,
): AppliedOperand[] {
  const alias = aliases?.get(headName);
  if (alias?.kind === "partial") return alias.applied;
  const binding = env.get(headName);
  if (!(binding && "kind" in binding)) return [];
  const value = unwrap(binding as Value);
  if (value.kind === "native" && value.applied?.length)
    return value.applied.map(appliedOperandFromValue);
  return [];
}

/** Static numeric kind of an operand expression, when known. */
function operandNumericKind(
  expression: Syntax,
  env: Scope,
  resolveType: TypeResolver,
  aliases?: ArithmeticAliases,
): FixedNumericKind | "rational" | undefined {
  const annotation = binary(expression, "::");
  if (annotation) {
    try {
      return numericKindFromType(resolveType(annotation[1], env));
    } catch {
      /* type errors surface elsewhere */
    }
  }
  const name = bareDesignator(expression);
  if (name) {
    const binding = env.get(name.name);
    if (binding && "kind" in binding) {
      if (binding.kind === "slot" && binding.type?.kind === "type")
        return numericKindFromType(binding.type);
      const space = concreteSpace(binding as Value);
      const kind = space?.numeric;
      if (isFixedNumericKind(kind)) return kind;
      if (kind === "rational") return "rational";
      if (asNumeric(binding as Value)) return "rational";
    }
  }
  if (expression.kind === "literal") return "rational";
  if (expression.kind === "apply") {
    let head: Syntax = expression.head;
    const packs: Field<Syntax>[][] = [expression.body];
    while (head.kind === "apply") {
      packs.unshift(head.body);
      head = head.head;
    }
    if (head.kind === "symbol" && !head.quoted) {
      const converter = FIXED_CONVERTER_KINDS[head.name];
      if (converter && packs.length === 1 && packs[0].length === 1)
        return converter;
      // Unary negation keeps the operand's concrete format.
      if (head.name === "-" && packs.length === 1 && packs[0].length === 1)
        return operandNumericKind(packs[0][0].value, env, resolveType, aliases);
      const op = resolveArithmeticOpName(head, env, aliases);
      if (op && MIXED_FIT_OPS.has(op)) {
        const prior = resolvedAppliedOperands(head.name, env, aliases);
        const operands: (FixedNumericKind | "rational" | undefined)[] =
          prior.map((capture) => capture.kind);
        for (const pack of packs) {
          if (pack.length === 1)
            operands.push(
              operandNumericKind(pack[0].value, env, resolveType, aliases),
            );
          else if (pack.length >= 2 && packs.length === 1 && !prior.length) {
            operands.push(
              operandNumericKind(pack[0].value, env, resolveType, aliases),
              operandNumericKind(pack[1].value, env, resolveType, aliases),
            );
            break;
          } else return;
        }
        if (operands.length === 2)
          return promoteArithmeticKinds(operands[0], operands[1]);
      }
    }
  }
  // Computed expressions without a recoverable fixed kind stay unknown.
  return undefined;
}

/** Numeric kind of an already-evaluated value (for saved native partials). */
function numericKindFromValue(
  value: Value,
): FixedNumericKind | "rational" | undefined {
  const space = concreteSpace(value);
  const kind = space?.numeric;
  if (isFixedNumericKind(kind)) return kind;
  if (kind === "rational") return "rational";
  if (asNumeric(value)) return "rational";
  return undefined;
}

/** Reconstruct a constant applied-operand record from an evaluated Value. */
function appliedOperandFromValue(value: Value): AppliedOperand {
  return {
    kind: numericKindFromValue(value),
    isConstant: true,
    provenance: [],
  };
}

/** Snapshot a call-site operand for a saved arithmetic partial. */
function captureAppliedOperand(
  expression: Syntax,
  env: Scope,
  evidence: EvidenceMap,
  binders: CaptureNames,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
  resolveType: TypeResolver,
  aliases?: ArithmeticAliases,
): AppliedOperand {
  const kind = operandNumericKind(expression, env, resolveType, aliases);
  const dependency = runtimeSubject(
    expression,
    env,
    binders,
    bound,
    runtimeNames,
  );
  const isConstant = !dependency;
  const name = bareDesignator(expression);
  if (name) {
    const binding = env.get(name.name);
    const hasBinding = !!(binding && "kind" in binding);
    return {
      expression,
      binding: hasBinding ? binding : undefined,
      evidenceAtCapture: hasBinding
        ? evidenceOf(evidence, name.name, env)
        : undefined,
      kind,
      isConstant,
      provenance: dependency
        ? [
            {
              name: dependency.name,
              binding: hasBinding ? binding : undefined,
            },
          ]
        : [],
    };
  }
  return {
    expression,
    kind,
    isConstant,
    provenance: dependency
      ? [
          {
            name: dependency.name,
            binding: (() => {
              const b = env.get(dependency.name);
              return b && "kind" in b ? b : undefined;
            })(),
          },
        ]
      : [],
  };
}

/**
 * Resolve `add = +`, `saved = add(n)`, or a bare `+` head to the underlying
 * mixed-fit operator and its operand expressions / applied kinds.
 */
function arithmeticAliasOf(
  expression: Syntax,
  env: Scope,
  aliases: ArithmeticAliases,
  evidence: EvidenceMap = emptyEvidence(),
  binders: CaptureNames = () => new Set(),
  bound: Set<string> = new Set(),
  runtimeNames: RuntimeNames = new Set(),
  resolveType: TypeResolver = () => {
    throw new Error("resolveType required to capture arithmetic aliases");
  },
): ArithmeticAlias | undefined {
  const name = bareDesignator(expression);
  if (name) {
    if (MIXED_FIT_OPS.has(name.name)) return { kind: "op", name: name.name };
    const alias = aliases.get(name.name);
    if (alias) return alias;
    const binding = env.get(name.name);
    if (binding && "kind" in binding) {
      const value = unwrap(binding as Value);
      if (value.kind === "native" && MIXED_FIT_OPS.has(value.name)) {
        if (value.applied?.length)
          return {
            kind: "partial",
            op: value.name,
            applied: value.applied.map(appliedOperandFromValue),
          };
        return { kind: "op", name: value.name };
      }
    }
    return;
  }
  if (expression.kind !== "apply") return;
  let head: Syntax = expression.head;
  const packs: Field<Syntax>[][] = [expression.body];
  while (head.kind === "apply") {
    packs.unshift(head.body);
    head = head.head;
  }
  if (head.kind !== "symbol" || head.quoted) return;
  const target = arithmeticAliasOf(
    head,
    env,
    aliases,
    evidence,
    binders,
    bound,
    runtimeNames,
    resolveType,
  );
  if (
    !target ||
    !MIXED_FIT_OPS.has(target.kind === "op" ? target.name : target.op)
  )
    return;
  const op = target.kind === "op" ? target.name : target.op;
  const applied: AppliedOperand[] =
    target.kind === "partial" ? [...target.applied] : [];
  for (const pack of packs) {
    if (pack.length === 1)
      applied.push(
        captureAppliedOperand(
          pack[0].value,
          env,
          evidence,
          binders,
          bound,
          runtimeNames,
          resolveType,
          aliases,
        ),
      );
    else if (pack.length >= 2) {
      // Flat two-arg pack is a complete call, not a savable partial alias.
      return;
    } else return;
  }
  if (!applied.length) return { kind: "op", name: op };
  return { kind: "partial", op, applied };
}

type MixedFitCall = {
  left?: Syntax;
  right?: Syntax;
  leftCapture?: AppliedOperand;
  rightCapture?: AppliedOperand;
};

/**
 * Recover left/right operands for a mixed-fit arithmetic call, including
 * operator aliases and saved partials from earlier packs. Captured applied
 * records keep kind/provenance; pack operands stay live in the completion scope.
 */
function resolveMixedFitCall(
  headName: string,
  packs: Field<Syntax>[][],
  env: Scope,
  aliases: ArithmeticAliases,
): MixedFitCall | undefined {
  let op = headName;
  let appliedOperands: AppliedOperand[] = [];

  if (MIXED_FIT_OPS.has(op)) {
    // Direct operator head.
  } else if (aliases.has(op)) {
    const alias = aliases.get(op)!;
    if (alias.kind === "op") op = alias.name;
    else {
      op = alias.op;
      appliedOperands = alias.applied.map((capture) => ({
        ...capture,
        provenance: [...capture.provenance],
        evidenceAtCapture: capture.evidenceAtCapture
          ? new Set(capture.evidenceAtCapture)
          : undefined,
      }));
    }
  } else {
    const binding = env.get(op);
    if (!(binding && "kind" in binding)) return;
    const value = unwrap(binding as Value);
    if (value.kind !== "native" || !MIXED_FIT_OPS.has(value.name)) return;
    op = value.name;
    if (value.applied?.length)
      appliedOperands = value.applied.map(appliedOperandFromValue);
  }
  if (!MIXED_FIT_OPS.has(op)) return;

  const packOperands: Syntax[] = [];
  for (const pack of packs) {
    if (pack.length === 1) packOperands.push(pack[0].value);
    else if (pack.length >= 2) {
      // Flat two-arg form: +(a, b) or a + b desugared.
      if (packs.length === 1 && appliedOperands.length === 0)
        return { left: pack[0].value, right: pack[1].value };
      return;
    }
  }

  const operands: AppliedOperand[] = [
    ...appliedOperands,
    ...packOperands.map((expression) => ({
      expression,
      isConstant: false,
      provenance: [] as AppliedOperand["provenance"],
    })),
  ];
  if (operands.length === 2)
    return {
      left: operands[0].expression,
      right: operands[1].expression,
      leftCapture: appliedOperands[0],
      rightCapture: appliedOperands[1],
    };
  // Incomplete partials wait until the second operand is known.
  return;
}

/**
 * True when a mixed fixed-format call must demand fit evidence for this
 * operand: a bare NumericValue, or a runtime-dependent computation whose
 * provenance is a NumericValue (aliases, `raw + 0`, `-raw`, …). Captured
 * records use capture-time kind/constant status instead of the live scope.
 */
function operandNeedsFitEvidence(
  expression: Syntax | undefined,
  knownKind: FixedNumericKind | "rational" | undefined,
  env: Scope,
  resolveType: TypeResolver,
  binders: CaptureNames,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
  capture?: AppliedOperand,
  aliases?: ArithmeticAliases,
): boolean {
  if (capture) {
    if (capture.isConstant) return false;
    if (isFixedNumericKind(capture.kind)) return false;
    return (
      capture.kind === "rational" ||
      capture.kind === undefined ||
      capture.provenance.length > 0
    );
  }
  if (!expression) return false;
  if (isFixedNumericKind(knownKind)) return false;
  if (
    knownKind === "rational" &&
    isBareNumericValueOperand(expression, env, resolveType)
  )
    return true;
  const dependency = runtimeSubject(
    expression,
    env,
    binders,
    bound,
    runtimeNames,
  );
  if (!dependency) return false;
  // A computation over a fixed-format runtime name is not a bare NumericValue.
  const depKind = operandNumericKind(dependency, env, resolveType, aliases);
  if (isFixedNumericKind(depKind)) return false;
  return (
    depKind === "rational" ||
    isBareNumericValueOperand(dependency, env, resolveType)
  );
}

/**
 * Whether a captured binding still satisfies `required`. Same binding uses
 * live evidence; a shadow of the same spelling may only use capture-time proof.
 */
function capturedBindingSatisfies(
  name: string,
  required: Set<PredicateId>,
  evidence: EvidenceMap,
  env: Scope,
  capture: AppliedOperand,
): boolean {
  const current = env.get(name);
  if (current === capture.binding)
    return hasEvidence(evidence, name, required, env);
  return [...required].every((id) => capture.evidenceAtCapture?.has(id));
}

function requireFitEvidenceOnOperand(
  operand: Syntax | undefined,
  fixedKind: FixedNumericKind,
  evidence: EvidenceMap,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
  env: Scope,
  binders: CaptureNames,
  capture?: AppliedOperand,
): void {
  const required = new Set<PredicateId>([fitPredicateFor(fixedKind)]);
  const notes = [
    "A runtime NumericValue needs " +
      fitPredicateFor(fixedKind) +
      " evidence for mixed fixed-format arithmetic.",
  ];
  // Captured records win over the completion scope (shadow-safe).
  if (capture) {
    if (capture.isConstant) return;
    if (isFixedNumericKind(capture.kind)) return;
    if (capture.binding) {
      const name =
        (operand && bareDesignator(operand)?.name) ??
        capture.provenance[0]?.name;
      if (!name) return;
      if (capturedBindingSatisfies(name, required, evidence, env, capture))
        return;
      throw new LanguageError(
        "missing refinement evidence for " + name,
        operand?.span,
        { code: "E_NO_METHOD", phase: "declaration", notes },
      );
    }
    // Computed capture: input evidence does not transfer.
    const depName = capture.provenance[0]?.name ?? "computed value";
    throw new LanguageError(
      "missing refinement evidence for computed value from " + depName,
      operand?.span ?? capture.expression?.span,
      { code: "E_NO_METHOD", phase: "declaration", notes },
    );
  }
  if (!operand) return;
  const dependency = runtimeSubject(
    operand,
    env,
    binders,
    bound,
    runtimeNames,
  );
  if (!dependency) return;
  const direct = isDirectRuntimeDesignator(operand, dependency.name);
  if (direct && hasEvidence(evidence, dependency.name, required, env)) return;
  throw new LanguageError(
    "missing refinement evidence for " +
      (direct ? dependency.name : "computed value from " + dependency.name),
    operand.span,
    { code: "E_NO_METHOD", phase: "declaration", notes },
  );
}

/**
 * Recover the divisor expression for `/`, `%`, `div`, or `flDiv`, including
 * operator aliases and saved partials.
 */
function resolveNonzeroDivisor(
  headName: string,
  packs: Field<Syntax>[][],
  env: Scope,
  aliases: ArithmeticAliases,
): { divisor?: Syntax; capture?: AppliedOperand } | undefined {
  let op = headName;
  let appliedOperands: AppliedOperand[] = [];

  if (NONZERO_DIVISOR_OPS.has(op)) {
    // Direct operator head.
  } else if (aliases.has(op)) {
    const alias = aliases.get(op)!;
    if (alias.kind === "op") op = alias.name;
    else {
      op = alias.op;
      appliedOperands = alias.applied.map((capture) => ({
        ...capture,
        provenance: [...capture.provenance],
        evidenceAtCapture: capture.evidenceAtCapture
          ? new Set(capture.evidenceAtCapture)
          : undefined,
      }));
    }
  } else {
    const binding = env.get(op);
    if (!(binding && "kind" in binding)) return;
    const value = unwrap(binding as Value);
    if (value.kind !== "native" || !NONZERO_DIVISOR_OPS.has(value.name)) return;
    op = value.name;
    if (value.applied?.length)
      appliedOperands = value.applied.map(appliedOperandFromValue);
  }
  if (!NONZERO_DIVISOR_OPS.has(op)) return;

  const packOperands: Syntax[] = [];
  for (const pack of packs) {
    if (pack.length === 1) packOperands.push(pack[0].value);
    else if (pack.length >= 2) {
      if (packs.length === 1 && appliedOperands.length === 0)
        return { divisor: pack[1].value };
      return;
    }
  }

  const operands: AppliedOperand[] = [
    ...appliedOperands,
    ...packOperands.map((expression) => ({
      expression,
      isConstant: false,
      provenance: [] as AppliedOperand["provenance"],
    })),
  ];
  if (operands.length === 2)
    return {
      divisor: operands[1].expression,
      capture: appliedOperands[1],
    };
  return;
}

function requireNonzeroEvidenceOnOperand(
  divisor: Syntax | undefined,
  evidence: EvidenceMap,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
  env: Scope,
  binders: CaptureNames,
  capture?: AppliedOperand,
): void {
  const required = new Set<PredicateId>(["isNonZero"]);
  const notes = [
    "A runtime divisor needs isNonZero evidence before /, %, div, or flDiv.",
  ];
  if (capture) {
    if (capture.isConstant) return;
    if (capture.binding) {
      const name =
        (divisor && bareDesignator(divisor)?.name) ??
        capture.provenance[0]?.name;
      if (!name) return;
      if (capturedBindingSatisfies(name, required, evidence, env, capture))
        return;
      throw new LanguageError(
        "missing refinement evidence for " + name,
        divisor?.span,
        { code: "E_NO_METHOD", phase: "declaration", notes },
      );
    }
    const depName = capture.provenance[0]?.name ?? "computed value";
    throw new LanguageError(
      "missing refinement evidence for computed value from " + depName,
      divisor?.span ?? capture.expression?.span,
      { code: "E_NO_METHOD", phase: "declaration", notes },
    );
  }
  if (!divisor) return;
  const dependency = runtimeSubject(
    divisor,
    env,
    binders,
    bound,
    runtimeNames,
  );
  if (!dependency) return;
  const direct = isDirectRuntimeDesignator(divisor, dependency.name);
  if (direct && hasEvidence(evidence, dependency.name, required, env)) return;
  throw new LanguageError(
    "missing refinement evidence for " +
      (direct ? dependency.name : "computed value from " + dependency.name),
    divisor.span,
    { code: "E_NO_METHOD", phase: "declaration", notes },
  );
}

function requireCallEvidence(
  call: Syntax,
  evidence: EvidenceMap,
  bound: Set<string>,
  runtimeNames: RuntimeNames,
  env: Scope,
  binders: CaptureNames,
  resolveType: TypeResolver,
  aliases: ArithmeticAliases,
): void {
  if (call.kind !== "apply") return;
  let head: Syntax = call.head;
  const packs: Field<Syntax>[][] = [call.body];
  while (head.kind === "apply") {
    packs.unshift(head.body);
    head = head.head;
  }
  if (head.kind !== "symbol" || head.quoted) return;
  const nonzero = resolveNonzeroDivisor(head.name, packs, env, aliases);
  if (nonzero)
    requireNonzeroEvidenceOnOperand(
      nonzero.divisor,
      evidence,
      bound,
      runtimeNames,
      env,
      binders,
      nonzero.capture,
    );
  const mixed = resolveMixedFitCall(head.name, packs, env, aliases);
  if (mixed) {
    const leftKind =
      mixed.leftCapture?.kind ??
      (mixed.left
        ? operandNumericKind(mixed.left, env, resolveType, aliases)
        : undefined);
    const rightKind =
      mixed.rightCapture?.kind ??
      (mixed.right
        ? operandNumericKind(mixed.right, env, resolveType, aliases)
        : undefined);
    const leftFixed = isFixedNumericKind(leftKind) ? leftKind : undefined;
    const rightFixed = isFixedNumericKind(rightKind) ? rightKind : undefined;
    // Fit evidence applies to bare NumericValue operands and to runtime
    // computations over them. Fixed-format refinements such as NonZeroFloat
    // are already concrete format values. Prefer capture-time kind over a
    // shadowed live binding of the same spelling.
    if (
      leftFixed &&
      operandNeedsFitEvidence(
        mixed.right,
        rightKind,
        env,
        resolveType,
        binders,
        bound,
        runtimeNames,
        mixed.rightCapture,
        aliases,
      )
    )
      requireFitEvidenceOnOperand(
        mixed.right,
        leftFixed,
        evidence,
        bound,
        runtimeNames,
        env,
        binders,
        mixed.rightCapture,
      );
    else if (
      rightFixed &&
      operandNeedsFitEvidence(
        mixed.left,
        leftKind,
        env,
        resolveType,
        binders,
        bound,
        runtimeNames,
        mixed.leftCapture,
        aliases,
      )
    )
      requireFitEvidenceOnOperand(
        mixed.left,
        rightFixed,
        evidence,
        bound,
        runtimeNames,
        env,
        binders,
        mixed.leftCapture,
      );
  }
  const closures = callableClosures(head.name, env);
  for (const candidate of closures) {
    if (candidate.parameters.length < packs.length) continue;
    const alignments: { param: Field<Syntax>; arg: Syntax }[][] = [];
    let applicable = true;
    for (let p = 0; p < packs.length; p++) {
      const patterns = candidate.parameters[p];
      const args = packs[p];
      if (!patterns || !args) {
        applicable = false;
        break;
      }
      const aligned = alignSuppliedPack(patterns, args);
      if (!aligned) {
        applicable = false;
        break;
      }
      alignments.push(aligned);
    }
    if (!applicable) continue;
    // The complete pack (including tags) decides which overload applies.
    if (
      alignments.some((aligned) =>
        aligned.some(({ param, arg }) => !staticParamCompatible(param, arg)),
      )
    )
      continue;
    for (const aligned of alignments) {
      for (const { param, arg } of aligned) {
        const { pattern } = fieldPattern(param.value);
        const annotation = binary(pattern, "::");
        if (!annotation) continue;
        let paramType: TypeValue;
        try {
          paramType = resolveType(annotation[1], candidate.env);
        } catch {
          continue;
        }
        // Skip refined obligations that the argument's static type cannot meet
        // when another overload covers that type (e.g. Float64 vs PositiveInt).
        if (!argumentMayMeet(arg, paramType, env, resolveType)) continue;
        try {
          requireExpressionEvidence(
            arg,
            annotation[1],
            evidence,
            bound,
            runtimeNames,
            env,
            binders,
            resolveType,
            candidate.env,
          );
        } catch (error) {
          if (
            error instanceof LanguageError &&
            error.diagnostic.code === "E_NO_METHOD"
          )
            throw error;
        }
      }
    }
  }
}

/** Closures reachable as `name` methods or as a callable binding value. */
function callableClosures(name: string, env: Scope): Closure[] {
  const found: Closure[] = [];
  const seen = new Set<number>();
  const add = (candidate: Candidate) => {
    if (candidate.kind === "closure" && !candidate.macro && !seen.has(candidate.id)) {
      seen.add(candidate.id);
      found.push(candidate);
    }
  };
  for (const candidate of env.visible(name)) add(candidate);
  const binding = env.get(name);
  if (binding && "kind" in binding) {
    if (binding.kind === "closure") add(binding);
    else if (binding.kind === "overload")
      for (const candidate of binding.candidates) add(candidate);
    else if (binding.kind === "slot") {
      const value = binding.value;
      if (value && "kind" in value) {
        if (value.kind === "closure") add(value as Closure);
        else if (value.kind === "overload")
          for (const candidate of (value as { candidates: Candidate[] }).candidates)
            add(candidate);
      }
    }
  }
  return found;
}

/**
 * Align supplied arguments with a parameter pack, allowing omitted defaults.
 * Returns the supplied pairs, or undefined when a required parameter is missing.
 */
function alignSuppliedPack(
  patterns: Field<Syntax>[],
  args: Field<Syntax>[],
): { param: Field<Syntax>; arg: Syntax }[] | undefined {
  const used = new Set<number>();
  const aligned: { param: Field<Syntax>; arg: Syntax }[] = [];
  for (const arg of args) {
    const index = !positional(arg.label)
      ? patterns.findIndex((field) => field.label === arg.label)
      : patterns.findIndex(
          (field, i) => !used.has(i) && positional(field.label),
        );
    if (index < 0) return;
    used.add(index);
    aligned.push({ param: patterns[index], arg: arg.value });
  }
  for (let i = 0; i < patterns.length; i++) {
    if (used.has(i)) continue;
    const { fallback } = fieldPattern(patterns[i].value);
    if (!fallback) return;
  }
  return aligned;
}

/**
 * Constant tag/literal parameters must agree with a statically known argument.
 * Type-only parameters do not exclude a candidate here.
 */
function staticParamCompatible(param: Field<Syntax>, arg: Syntax): boolean {
  const { pattern } = fieldPattern(param.value);
  const annotation = binary(pattern, "::");
  const core = annotation?.[0] ?? pattern;
  if (core.kind !== "symbol" || !core.quoted) return true;
  let subject = arg;
  while (true) {
    const ascribed = binary(subject, "::");
    if (ascribed) {
      subject = ascribed[0];
      continue;
    }
    if (subject.kind === "pack" && subject.body.length === 1) {
      subject = subject.body[0].value;
      continue;
    }
    break;
  }
  if (subject.kind !== "symbol") return true;
  return subject.name === core.name;
}

/**
 * Whether this argument's static type can inhabit `paramType` after predicate
 * erasure. Used to avoid demanding PositiveInt evidence when the argument is
 * already typed as Float64 and a Float64 overload exists.
 */
function argumentMayMeet(
  argument: Syntax,
  paramType: TypeValue,
  env: Scope,
  resolveType: TypeResolver,
): boolean {
  let argType: TypeValue | undefined;
  const annotation = binary(argument, "::");
  if (annotation) {
    try {
      argType = resolveType(annotation[1], env);
    } catch {
      return true;
    }
  } else if (argument.kind === "symbol" && !argument.quoted) {
    const binding = env.get(argument.name);
    if (
      binding &&
      "kind" in binding &&
      binding.kind === "slot" &&
      binding.type?.kind === "type"
    )
      argType = binding.type;
  }
  if (!argType) return true;
  const argBases = (argType.unionMembers?.length
    ? argType.unionMembers
    : [argType]
  ).map((member) => member.baseType ?? member);
  const paramBases = (paramType.unionMembers ?? [paramType]).map(
    (member) => member.baseType ?? member,
  );
  return argBases.some((argBase) =>
    paramBases.some(
      (base) =>
        base.key === argBase.key ||
        base.name === argBase.name ||
        base.name === "Any" ||
        argBase.name === "Any",
    ),
  );
}

/** Boolean tests for Predicate enum cases. */
export function predicateTest(name: PredicateCase, value: Value): boolean {
  const v = unwrap(value);
  if (name === "isSquare") {
    if (v.kind !== "term" || v.body.length < 2) return false;
    const w = v.body[0]?.value;
    const h = v.body[1]?.value;
    if (!w || !h) return false;
    return equal(w, h);
  }
  const n = asNumeric(value);
  if (!n) return false;
  if (name === "isNonZero") {
    if (isRational(n)) return n.n !== 0n;
    return n.real.n !== 0n || n.imaginary.n !== 0n;
  }
  if (
    name === "fitsInt32" ||
    name === "fitsInt64" ||
    name === "fitsUInt64" ||
    name === "fitsFloat32" ||
    name === "fitsFloat64"
  ) {
    const kind =
      name === "fitsInt32"
        ? "int32"
        : name === "fitsInt64"
          ? "int64"
          : name === "fitsUInt64"
            ? "uint64"
            : name === "fitsFloat32"
              ? "float32"
              : "float64";
    return fitsFixedNumeric(n, kind);
  }
  if (!isRational(n)) return false;
  if (name === "isNegative") return n.n < 0n;
  return n.n > 0n;
}

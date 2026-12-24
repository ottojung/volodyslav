/**
 * Tests for compiled_node module.
 */

const { compileNodeDef, extractVariables } = require("../src/generators/incremental_graph/compiled_node");
const { parseExpr } = require("../src/generators/incremental_graph/expr");

describe("compiled_node", () => {
    describe("extractVariables()", () => {
        test("extracts variables from call expression", () => {
            const expr = parseExpr("foo(x, y, z)");
            const vars = extractVariables(expr);
            expect(vars).toEqual(new Set(["x", "y", "z"]));
        });

        test("returns empty set for atom expression", () => {
            const expr = parseExpr("all_events");
            const vars = extractVariables(expr);
            expect(vars).toEqual(new Set());
        });

        test("extracts all identifiers as variables", () => {
            const expr = parseExpr("mix(x, y)");
            const vars = extractVariables(expr);
            expect(vars).toEqual(new Set(["x", "y"]));
        });
    });

    describe("compileNodeDef()", () => {
        test("allows a merge rule only on a node whose output takes no arguments", () => {
            const merge = { admit: () => undefined, valueOf: () => ({}), toward: () => undefined, apply: () => undefined };
            const nodeDef = (output) => ({
                output, inputs: [], computor: async () => ({}), isDeterministic: false, hasSideEffects: false, merge,
            });
            expect(compileNodeDef(nodeDef("tally")).source.merge).toBe(merge);
            expect(() => compileNodeDef(nodeDef("tally(x)"))).toThrow(/merge/);
            const { mergeOfNodeDefs } = require("../src/generators/incremental_graph");
            const mergeOf = mergeOfNodeDefs([nodeDef("tally")]);
            expect(mergeOf({ head: "tally", args: [] })).toBe(merge);
            expect(mergeOf({ head: "tally", args: ["a"] })).toBeUndefined();
        });

        test("compiles a simple pattern node", () => {
            const nodeDef = {
                output: "event_context(e)",
                inputs: ["all_events"],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            };

            const compiled = compileNodeDef(nodeDef);

            expect(compiled.canonicalOutput).toBe("event_context(e)");
            expect(compiled.head).toBe("event_context");
            expect(compiled.arity).toBe(1);
            expect(compiled.isPattern).toBe(true);
            expect(compiled.varsUsedInInputs).toEqual(new Set());
        });

        test("compiles an exact node (no variables)", () => {
            const nodeDef = {
                output: "all_events",
                inputs: [],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            };

            const compiled = compileNodeDef(nodeDef);

            expect(compiled.canonicalOutput).toBe("all_events");
            expect(compiled.isPattern).toBe(false);
        });

        test("rejects repeated variables", () => {
            const nodeDef = {
                output: "pair(x, x)",
                inputs: [],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            };

            expect(() => compileNodeDef(nodeDef)).toThrow(
                /Duplicate variable 'x'/
            );
        });

        test("compiles node with input variables", () => {
            const nodeDef = {
                output: "derived(e, p)",
                inputs: ["event(e)", "photo(p)"],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            };

            const compiled = compileNodeDef(nodeDef);

            expect(compiled.varsUsedInInputs).toEqual(new Set(["e", "p"]));
            expect(compiled.canonicalInputs).toEqual(["event(e)", "photo(p)"]);
        });

        test("throws if input variable not in output", () => {
            const nodeDef = {
                output: "derived(e)",
                inputs: ["photo(p)"],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            };

            expect(() => compileNodeDef(nodeDef)).toThrow(
                "Input variable 'p' is not present in output pattern"
            );
        });

        test("validates variable coverage with multiple inputs", () => {
            const nodeDef = {
                output: "result(x)",
                inputs: ["foo(x, y)"],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            };

            expect(() => compileNodeDef(nodeDef)).toThrow(
                "Input variable 'y' is not present in output pattern"
            );
        });
    });

    describe("patternsCanOverlap()", () => {
        const { patternsCanOverlap } = require("../src/generators/incremental_graph/compiled_node");

        test("detects overlap between identical patterns", () => {
            const node1 = compileNodeDef({
                output: "foo(x)",
                inputs: [],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            });
            const node2 = compileNodeDef({
                output: "foo(y)",
                inputs: [],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            });

            expect(patternsCanOverlap(node1, node2)).toBe(true);
        });

        test("detects no overlap for different heads", () => {
            const node1 = compileNodeDef({
                output: "foo(x)",
                inputs: [],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            });
            const node2 = compileNodeDef({
                output: "bar(x)",
                inputs: [],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            });

            expect(patternsCanOverlap(node1, node2)).toBe(false);
        });

        test("detects no overlap for different arities", () => {
            const node1 = compileNodeDef({
                output: "foo(x)",
                inputs: [],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            });
            const node2 = compileNodeDef({
                output: "foo(x, y)",
                inputs: [],
                computor: () => ({}),
                isDeterministic: true,
                hasSideEffects: false,
            });

            expect(patternsCanOverlap(node1, node2)).toBe(false);
        });
    });

    describe("validateNoOverlap()", () => {
        const { validateNoOverlap } = require("../src/generators/incremental_graph/compiled_node");

        test("accepts non-overlapping patterns with different heads", () => {
            const nodes = [
                compileNodeDef({
                    output: 'foo(x)',
                    inputs: [],
                    computor: () => ({}),
                    isDeterministic: true,
                    hasSideEffects: false,
                }),
                compileNodeDef({
                    output: 'bar(y)',
                    inputs: [],
                    computor: () => ({}),
                    isDeterministic: true,
                    hasSideEffects: false,
                }),
            ];

            expect(() => validateNoOverlap(nodes)).not.toThrow();
        });

        test("rejects overlapping patterns", () => {
            const nodes = [
                compileNodeDef({
                    output: "foo(x)",
                    inputs: [],
                    computor: () => ({}),
                    isDeterministic: true,
                    hasSideEffects: false,
                }),
                compileNodeDef({
                    output: "foo(y)",
                    inputs: [],
                    computor: () => ({}),
                    isDeterministic: true,
                    hasSideEffects: false,
                }),
            ];

            expect(() => validateNoOverlap(nodes)).toThrow("Schema patterns overlap");
        });

        test("accepts patterns with different heads", () => {
            const nodes = [
                compileNodeDef({
                    output: "foo(x)",
                    inputs: [],
                    computor: () => ({}),
                    isDeterministic: true,
                    hasSideEffects: false,
                }),
                compileNodeDef({
                    output: "bar(x)",
                    inputs: [],
                    computor: () => ({}),
                    isDeterministic: true,
                    hasSideEffects: false,
                }),
            ];

            expect(() => validateNoOverlap(nodes)).not.toThrow();
        });
    });
});

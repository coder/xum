import { describe, expect, test } from "bun:test";
import { stableStringify } from "./stableStringify";

describe("stableStringify", () => {
  test('a member named "__proto__" keeps two values apart', () => {
    const withProto: unknown = JSON.parse('{"__proto__":1,"a":1}');

    expect(stableStringify(withProto)).not.toBe(stableStringify({ a: 1 }));
    expect(JSON.parse(stableStringify(withProto))).toEqual(withProto);
  });

  test("a Date is written through its toJSON, as JSON.stringify writes it", () => {
    expect(stableStringify({ at: new Date(0) })).not.toBe(stableStringify({ at: new Date(1) }));
    expect(stableStringify({ at: new Date(0) })).toBe(JSON.stringify({ at: new Date(0) }));
  });
});

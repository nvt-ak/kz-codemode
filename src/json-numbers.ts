// Compare decimal values, not formatting: 1.0 and 1e0 can round-trip as 1.
function decimalParts(literal: string) {
  const [coefficient, exponent = "0"] = literal.toLowerCase().split("e");
  const negative = coefficient.startsWith("-");
  const [integer, fraction = ""] = (negative ? coefficient.slice(1) : coefficient).split(".");
  const digits = (integer + fraction).replace(/^0+/, "");
  if (!digits) return negative ? "-0" : "0";
  const significant = digits.replace(/0+$/, "");
  return `${negative ? "-" : ""}${significant}e${BigInt(exponent) + BigInt(digits.length - significant.length - fraction.length)}`;
}

/** Parse JSON and flag numbers whose decimal value would change on serialization. */
export function parseJsonWithNumberCheck(text: string): { value: unknown; unsafeJsonNumber: boolean } {
  let unsafeJsonNumber = false;
  const value: unknown = JSON.parse(text, (_key, item: unknown, context?: { source?: string }) => {
    if (typeof item === "number" && !unsafeJsonNumber) {
      const literal = context?.source;
      unsafeJsonNumber = !literal || !Number.isFinite(item) ||
        decimalParts(literal) !== decimalParts(JSON.stringify(item));
    }
    return item;
  });
  return { value, unsafeJsonNumber };
}

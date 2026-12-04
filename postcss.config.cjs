/**
 * Tailwind's `space-*` and `divide-*` are sibling selectors, and under the
 * preset's `important: "[data-5stack-plugin]"` they come out wrapped:
 *
 *   [data-5stack-plugin] :is(.space-y-1 > :not([hidden]) ~ :not([hidden]))
 *
 * Inside `:is()` a browser cannot rule the selector out from an element's
 * ancestors, so EVERY element in the plugin is tested against it, and testing a
 * `~` marks the element's parent as "my children depend on their siblings".
 * From then on Chrome answers any child being added to any element by
 * restyling that element's whole subtree. Measured on the inventory grid:
 * appending one empty <div> to a 300-card grid restyled 2,334 elements
 * (12 ms); with the selector unwrapped it restyles the one it added.
 *
 * So: unwrap it. The two selectors below match exactly what the wrapped one
 * did (the `.space-y-1` parent is inside the scope, or is the scope root
 * itself) at the same specificity, and now start with something an ancestor
 * check can reject.
 */
const unwrapSiblingIs = () => ({
  postcssPlugin: "unwrap-sibling-is",
  Rule(rule) {
    if (!rule.selector.includes(":is(")) return;
    let changed = false;
    const out = [];
    for (const sel of rule.selectors) {
      // "<scope> :is(<.class…> > a ~ b)" — one scope compound, one argument
      // (no top-level comma), a sibling combinator in it.
      const m = /^(\[[\w-]+\]) :is\((\.[^,]*\s[~+]\s[^,]*)\)$/.exec(sel);
      if (!m || /:is\(|:where\(|::/.test(m[2])) {
        out.push(sel);
        continue;
      }
      out.push(`${m[1]} ${m[2]}`, `${m[1]}${m[2]}`);
      changed = true;
    }
    if (changed) rule.selectors = out;
  },
});
unwrapSiblingIs.postcss = true;

module.exports = {
  plugins: [
    require("tailwindcss/nesting")(require("postcss-nesting")),
    require("tailwindcss"),
    unwrapSiblingIs(),
    require("autoprefixer"),
  ],
};

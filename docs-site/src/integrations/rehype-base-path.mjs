// @ts-check
/**
 * Prefix root-relative Markdown/HTML URLs with Astro's configured `base` path.
 *
 * Markdown sources keep site-root links such as `(/getting-started/api/)` and
 * `(/favicon.svg)` so locale fallback and source
 * link tests remain host/prefix independent; Astro/Starlight only applies `base`
 * to generated chrome, not Markdown links.
 *
 * @param {string} basePath
 */
export default function rehypeBasePath(basePath = "/") {
  const prefix = typeof basePath === "string" ? basePath.replace(/\/+$/, "") : "";
  if (prefix === "" || prefix === "/") {
    return () => {};
  }

  /** @param {string} value */
  const needsPrefix = (value) => {
    if (!value.startsWith("/") || value.startsWith("//")) return false;
    return (
      value !== prefix
      && !value.startsWith(prefix + "/")
      && !value.startsWith(prefix + "?")
      && !value.startsWith(prefix + "#")
    );
  };

  /** @param {string} value */
  const rewriteUrl = (value) => (needsPrefix(value) ? prefix + value : value);

  /** @param {string} value */
  const rewriteSrcSet = (value) =>
    value
      .split(",")
      .map((candidate) => {
        const trimmed = candidate.trim();
        if (!trimmed) return candidate;
        const spaceIndex = trimmed.search(/\s/);
        if (spaceIndex === -1) return rewriteUrl(trimmed);
        return rewriteUrl(trimmed.slice(0, spaceIndex)) + trimmed.slice(spaceIndex);
      })
      .join(", ");

  /** @param {unknown} tree */
  return (tree) => {
    const stack = [tree];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node || typeof node !== "object") continue;
      const record = /** @type {Record<string, unknown>} */ (node);
      if (record.type === "element" && record.properties && typeof record.properties === "object") {
        const props = /** @type {Record<string, unknown>} */ (record.properties);
        for (const attr of ["href", "src", "poster"]) {
          if (typeof props[attr] === "string") {
            props[attr] = rewriteUrl(props[attr]);
          }
        }
        for (const attr of ["srcSet", "srcset"]) {
          if (typeof props[attr] === "string") {
            props[attr] = rewriteSrcSet(props[attr]);
          }
        }
      }
      if (Array.isArray(record.children)) {
        for (let i = record.children.length - 1; i >= 0; i -= 1) {
          stack.push(record.children[i]);
        }
      }
    }
  };
}

// @ts-check
/**
 * Wrap Markdown `<table>` elements in a keyboard-focusable horizontal scroll
 * container (`<div class="ecv-table-wrap" tabindex="0" role="region">`) and
 * tag column density classes (`ecv-col-nowrap` / `ecv-col-prose`) on wide
 * tables from actual cell content length rather than hardcoded column indices.
 */

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
// WHY: Short scalar columns (flags, formats, status tags) should stay single-line on wide matrices,
// while multi-word note columns need breathing room to avoid 1-word wrapping.
const WIDE_COL_THRESHOLD = 6;
const SHORT_CELL_MAX_CHARS = 22;
const PROSE_CELL_MIN_CHARS = 48;
const MAX_AST_NODES = 100_000;

/** @param {unknown} node */
function isElement(node) {
  return Boolean(node && typeof node === "object" && /** @type {any} */ (node).type === "element");
}

/** @param {any} node */
function extractText(node) {
  let out = "";
  const stack = [node];
  let visited = 0;
  while (stack.length > 0 && visited < MAX_AST_NODES) {
    visited += 1;
    const cur = stack.pop();
    if (!cur || typeof cur !== "object") continue;
    if (cur.type === "text" && typeof cur.value === "string") {
      out += cur.value;
    } else if (Array.isArray(cur.children)) {
      for (let i = cur.children.length - 1; i >= 0; i -= 1) {
        stack.push(cur.children[i]);
      }
    }
  }
  return out.replace(/\s+/g, " ").trim();
}

/** @param {any} node @param {string} cls */
function addClass(node, cls) {
  if (!node.properties || typeof node.properties !== "object") {
    node.properties = {};
  }
  const existing = node.properties.className;
  if (Array.isArray(existing)) {
    if (!existing.includes(cls)) existing.push(cls);
  } else if (typeof existing === "string" && existing.trim()) {
    const parts = existing.trim().split(/\s+/);
    if (!parts.includes(cls)) node.properties.className = [...parts, cls];
  } else {
    node.properties.className = [cls];
  }
}

/** @param {any} table */
function annotateTable(table) {
  const sections = (table.children ?? []).filter(isElement);
  const thead = sections.find((el) => el.tagName === "thead");
  const tbody = sections.find((el) => el.tagName === "tbody");
  const headerRow = thead ? (thead.children ?? []).find((el) => isElement(el) && el.tagName === "tr") : null;
  const headerCells = headerRow
    ? (headerRow.children ?? []).filter((el) => isElement(el) && (el.tagName === "th" || el.tagName === "td"))
    : [];
  const colCount = headerCells.length;

  if (colCount >= WIDE_COL_THRESHOLD && tbody) {
    const rows = (tbody.children ?? []).filter((el) => isElement(el) && el.tagName === "tr");
    const maxLen = new Array(colCount).fill(0);
    for (const row of rows) {
      const cells = (row.children ?? []).filter((el) => isElement(el) && (el.tagName === "td" || el.tagName === "th"));
      for (let c = 0; c < Math.min(colCount, cells.length); c += 1) {
        const len = extractText(cells[c]).length;
        if (len > maxLen[c]) maxLen[c] = len;
      }
    }
    for (const row of rows) {
      const cells = (row.children ?? []).filter((el) => isElement(el) && (el.tagName === "td" || el.tagName === "th"));
      for (let c = 1; c < Math.min(colCount, cells.length); c += 1) {
        if (maxLen[c] > 0 && maxLen[c] <= SHORT_CELL_MAX_CHARS) {
          addClass(cells[c], "ecv-col-nowrap");
        } else if (maxLen[c] >= PROSE_CELL_MIN_CHARS) {
          addClass(cells[c], "ecv-col-prose");
        }
      }
    }
  }

  return colCount;
}

/** @param {any} node */
function hasClass(node, target) {
  const cls = node?.properties?.className;
  if (Array.isArray(cls)) return cls.includes(target);
  if (typeof cls === "string") return cls.split(/\s+/).includes(target);
  return false;
}

/** @param {any} file */
function isKoreanFile(file) {
  const candidates = [file?.path, ...(Array.isArray(file?.history) ? file.history : [])];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate) continue;
    const normalized = candidate.replaceAll("\\", "/");
    if (normalized.includes("/src/content/docs/ko/") || /^ko\//.test(normalized)) {
      return true;
    }
  }
  return false;
}

export default function rehypeTableWrap() {
  /** @param {any} tree @param {any} file */
  return (tree, file) => {
    const fallbackTableLabel = isKoreanFile(file) ? "데이터 표" : "Data table";
    /** @type {{ id: string; text: string }} */
    let lastHeading = { id: "", text: "" };
    /** @type {{ parent: any; index: number }[]} */
    const frames = [{ parent: tree, index: 0 }];
    let visited = 0;

    while (frames.length > 0 && visited < MAX_AST_NODES) {
      visited += 1;
      const frame = frames[frames.length - 1];
      const children = frame.parent?.children;
      if (!Array.isArray(children) || frame.index >= children.length) {
        frames.pop();
        continue;
      }

      const i = frame.index;
      frame.index += 1;
      const child = children[i];
      if (!isElement(child)) continue;

      if (HEADING_TAGS.has(child.tagName)) {
        const id = typeof child.properties?.id === "string" ? child.properties.id : "";
        const text = extractText(child);
        if (id || text) lastHeading = { id, text };
        continue;
      }

      if (child.tagName === "table" && !hasClass(frame.parent, "ecv-table-wrap")) {
        const colCount = annotateTable(child);
        /** @type {Record<string, unknown>} */
        const wrapProps = {
          className: ["ecv-table-wrap"],
          tabIndex: 0,
          role: "region",
        };
        if (lastHeading.id) {
          wrapProps.ariaLabelledBy = lastHeading.id;
        } else if (lastHeading.text) {
          wrapProps.ariaLabel = lastHeading.text;
        } else {
          wrapProps.ariaLabel = fallbackTableLabel;
        }
        if (colCount > 0) {
          wrapProps["data-cols"] = String(colCount);
        }
        if (colCount >= WIDE_COL_THRESHOLD) {
          wrapProps["data-wide"] = "";
        }
        children[i] = {
          type: "element",
          tagName: "div",
          properties: wrapProps,
          children: [child],
        };
        continue;
      }

      if (Array.isArray(child.children) && child.children.length > 0) {
        frames.push({ parent: child, index: 0 });
      }
    }
  };
}

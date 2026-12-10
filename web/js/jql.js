// Rewrites fixVersion clauses in a JQL query: replaces one version with one or more others.
//
// A small scanner instead of regexes, so that:
//  - `fixVersion = 2026Train1` never matches inside `2026Train10`;
//  - text inside string literals elsewhere (summary ~ "fixVersion = x") is left alone;
//  - `=`, `!=`, `in (…)` and `not in (…)` are all handled, with quoted or unquoted values,
//    including values that contain brackets or commas inside quotes.

const FIELD_NAMES = new Set(["fixversion", "fixversions"]);

export function quoteJql(value) {
  return `"${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function unquote(raw) {
  const t = raw.trim();
  if (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]) {
    return t.slice(1, -1).replace(/\\(.)/g, "$1");
  }
  return t;
}

// Index just past the string literal starting at i (jql[i] is the quote).
function skipString(jql, i) {
  const q = jql[i];
  let j = i + 1;
  while (j < jql.length) {
    if (jql[j] === "\\") j += 2;
    else if (jql[j] === q) return j + 1;
    else j++;
  }
  return jql.length;
}

const isWordChar = (c) => c !== undefined && /[^\s,()="'!<>~]/.test(c);

function skipWs(jql, i) {
  while (i < jql.length && /\s/.test(jql[i])) i++;
  return i;
}

// Parse an operator at i. Returns { op, end } or null.
function readOperator(jql, i) {
  const rest = jql.slice(i);
  let m;
  if (rest.startsWith("!=")) return { op: "!=", end: i + 2 };
  if (rest.startsWith("=")) return { op: "=", end: i + 1 };
  if ((m = /^not\s+in(?![\w])/i.exec(rest))) return { op: "not in", end: i + m[0].length };
  if ((m = /^in(?![\w])/i.exec(rest))) return { op: "in", end: i + m[0].length };
  return null;
}

// Parse a single value at i (quoted or unquoted). Returns { raw, end } or null.
// A function call such as releasedVersions() is returned as null (left alone).
function readValue(jql, i) {
  if (jql[i] === '"' || jql[i] === "'") {
    const end = skipString(jql, i);
    return { raw: jql.slice(i, end), end };
  }
  let j = i;
  while (j < jql.length && isWordChar(jql[j])) j++;
  if (j === i) return null;
  if (jql[skipWs(jql, j)] === "(") return null; // function call
  return { raw: jql.slice(i, j), end: j };
}

// Parse "( a, "b", c )" at i (jql[i] === "("). Returns { items: string[] (raw), end } or null.
function readList(jql, i) {
  const items = [];
  let j = i + 1;
  let current = "";
  while (j < jql.length) {
    const c = jql[j];
    if (c === '"' || c === "'") {
      const end = skipString(jql, j);
      current += jql.slice(j, end);
      j = end;
    } else if (c === ",") {
      items.push(current.trim());
      current = "";
      j++;
    } else if (c === ")") {
      if (current.trim() || items.length) items.push(current.trim());
      return { items, end: j + 1 };
    } else if (c === "(") {
      return null; // nested function call in a list: leave it alone
    } else {
      current += c;
      j++;
    }
  }
  return null;
}

/**
 * Replace `oldVersion` with `newVersions` in every fixVersion clause.
 * Returns the new JQL (unchanged if nothing matched).
 */
export function updateJqlVersion(jql, oldVersion, newVersions) {
  const news = [...new Set((newVersions || []).map((v) => String(v).trim()).filter(Boolean))];
  if (!jql || !oldVersion || !news.length) return jql;

  let out = "";
  let i = 0;
  while (i < jql.length) {
    const c = jql[i];
    let fieldEnd = -1;

    if (c === '"' || c === "'") {
      const end = skipString(jql, i);
      // A quoted field name ("fixVersion") is followed by an operator.
      if (FIELD_NAMES.has(unquote(jql.slice(i, end)).toLowerCase()) && readOperator(jql, skipWs(jql, end))) {
        fieldEnd = end;
      } else {
        out += jql.slice(i, end);
        i = end;
        continue;
      }
    } else if (isWordChar(c) && !isWordChar(jql[i - 1])) {
      let j = i;
      while (j < jql.length && isWordChar(jql[j])) j++;
      if (FIELD_NAMES.has(jql.slice(i, j).toLowerCase())) fieldEnd = j;
      else {
        out += jql.slice(i, j);
        i = j;
        continue;
      }
    }

    if (fieldEnd < 0) {
      out += c;
      i++;
      continue;
    }

    const opStart = skipWs(jql, fieldEnd);
    const op = readOperator(jql, opStart);
    if (!op) {
      out += jql.slice(i, fieldEnd);
      i = fieldEnd;
      continue;
    }
    const valStart = skipWs(jql, op.end);
    const field = jql.slice(i, fieldEnd);
    const gap1 = jql.slice(fieldEnd, opStart);
    const gap2 = jql.slice(op.end, valStart);

    if ((op.op === "in" || op.op === "not in") && jql[valStart] === "(") {
      const list = readList(jql, valStart);
      if (!list) {
        out += jql.slice(i, valStart);
        i = valStart;
        continue;
      }
      if (!list.items.some((raw) => unquote(raw) === oldVersion)) {
        out += jql.slice(i, list.end);
        i = list.end;
        continue;
      }
      const seen = new Set();
      const rebuilt = [];
      const push = (raw, value) => {
        if (!seen.has(value)) {
          seen.add(value);
          rebuilt.push(raw);
        }
      };
      for (const raw of list.items) {
        if (unquote(raw) === oldVersion) news.forEach((v) => push(quoteJql(v), v));
        else push(raw, unquote(raw));
      }
      out += `${field}${gap1}${jql.slice(opStart, op.end)}${gap2}(${rebuilt.join(", ")})`;
      i = list.end;
      continue;
    }

    if (op.op === "=" || op.op === "!=") {
      const val = readValue(jql, valStart);
      if (!val || unquote(val.raw) !== oldVersion) {
        const end = val ? val.end : valStart;
        out += jql.slice(i, end);
        i = end;
        continue;
      }
      if (news.length === 1) {
        out += `${field}${gap1}${op.op}${gap2}${quoteJql(news[0])}`;
      } else {
        const listOp = op.op === "=" ? "in" : "not in";
        out += `${field}${gap1}${listOp} (${news.map(quoteJql).join(", ")})`;
      }
      i = val.end;
      continue;
    }

    out += jql.slice(i, op.end);
    i = op.end;
  }
  return out;
}

/** Apply several old -> [new…] mappings in turn. */
export function applyMappings(jql, mappings) {
  let result = jql;
  for (const [oldV, news] of Object.entries(mappings)) result = updateJqlVersion(result, oldV, news);
  return result;
}

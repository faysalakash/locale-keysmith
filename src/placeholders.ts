// Interpolation that must reach a translation unchanged: i18next {{name}}, ICU {count} and
// {count, plural, ...} (any balanced braces), <0>/</0>/<br/>/<b> tags from <Trans>, i18next
// nesting $t(key), and printf-style %s / %1$s.
const patterns = [/^<\/?[A-Za-z0-9][^<>]*>/, /^\$t\([^)]*\)/, /^%(?:\d+\$)?[sdif@]/];

/** The placeholder that starts at `index` in `text`, if one does. */
export function placeholderAt(text: string, index: number): string | undefined {
  if (text[index] === "{") {
    return balancedBraces(text, index);
  }

  const rest = text.slice(index);

  for (const pattern of patterns) {
    const match = pattern.exec(rest);

    if (match) {
      return match[0];
    }
  }

  return undefined;
}

/** Every placeholder in `text`, in order. */
export function findPlaceholders(text: string): string[] {
  const found: string[] = [];

  for (let index = 0; index < text.length; index += 1) {
    const placeholder = placeholderAt(text, index);

    if (placeholder) {
      found.push(placeholder);
      index += placeholder.length - 1;
    }
  }

  return found;
}

/**
 * The form two placeholders are compared in. Spacing does not matter (`{{ name }}` is
 * `{{name}}`), and an ICU message is reduced to its argument and type, because the text inside
 * `{count, plural, one {# item} other {# items}}` is translated.
 */
export function normalizePlaceholder(placeholder: string): string {
  if (placeholder.startsWith("{{")) {
    return placeholder.replace(/\s+/g, "");
  }

  if (placeholder.startsWith("{")) {
    const [argument, type] = topLevelParts(placeholder.slice(1, -1));

    return `{${[argument, type].filter((part) => part !== undefined).join(",")}}`;
  }

  return placeholder.replace(/\s+/g, " ").replace(/\s*(\/?>)$/, "$1");
}

function topLevelParts(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;

  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === "{") {
      depth += 1;
    } else if (body[index] === "}") {
      depth -= 1;
    } else if (body[index] === "," && depth === 0) {
      parts.push(body.slice(start, index).trim());
      start = index + 1;
    }
  }

  parts.push(body.slice(start).trim());

  return parts;
}

function balancedBraces(text: string, start: number): string | undefined {
  let depth = 0;

  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "{") {
      depth += 1;
    } else if (text[index] === "}") {
      depth -= 1;

      if (depth === 0) {
        return text.slice(start, index + 1);
      }
    }
  }

  return undefined;
}

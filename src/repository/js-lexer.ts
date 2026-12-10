const IDENT_CHAR = String.raw`[\p{L}\p{N}_]`;
const identPattern = (source: string, flags = "u"): RegExp =>
  new RegExp(source.replaceAll("$IDENT", IDENT_CHAR), flags);

const JS_TOKEN_RE = new RegExp(
  [
    String.raw`'(?:\\[\s\S]|[^'\\])*(?:'|$)`,
    String.raw`"(?:\\[\s\S]|[^"\\])*(?:"|$)`,
    "`(?:\\\\[\\s\\S]|[^`\\\\])*(?:`|$)",
    String.raw`\/\/[^\n]*`,
    String.raw`\/\*[\s\S]*?(?:\*\/|$)`,
    String.raw`\/`,
  ].join("|"),
  "gu",
);
const REGEX_LIT_RE = /\/(?:\\[\s\S]|\[(?:\\[\s\S]|[^\]])*\]|[^/\\])*(?:\/|$)/yu;
const JSX_TAG_RE = identPattern(
  String.raw`<\/?(?:(?<name>[A-Za-z][A-Za-z0-9_.:-]*)(?:(?<=$IDENT)(?!$IDENT)|(?<!$IDENT)(?=$IDENT))[^>]*|)>`,
  "gu",
);
const IMPORT_RE = identPattern(
  [
    String.raw`(?:(?<!$IDENT)(?:import|export)(?!$IDENT)[^;]{0,2000}?(?<!$IDENT)from\s*`,
    String.raw`(?<!$IDENT)import\s*`,
    String.raw`(?<!$IDENT)require(?:\.resolve)?\s*\(\s*`,
    String.raw`(?<!$IDENT)import\s*\(\s*)`,
  ].join("|") + String.raw`(?<quote>['"])(?<path>[^'"\n]+)\k<quote>`,
  "gu",
);
const REGEX_BEFORE_RE = identPattern(
  String.raw`(?<!$IDENT)(?:(?:await|case|delete|in|instanceof|of|return|throw|typeof|void|yield)|` +
    String.raw`(?:catch|for|if|switch|while|with)\s*\([^;{}]*\))\s*$`,
);

export const stripJavascriptComments = (value: string): string =>
  value
    .replace(/^\ufeff?#![^\n]*/u, (match) => " ".repeat(match.length))
    .replace(JS_TOKEN_RE, (match) =>
      match.startsWith("//")
        ? " ".repeat(match.length)
        : match.startsWith("/*")
          ? match.replace(/[^\n]/g, " ")
          : match,
    );

export const jsonc = (value: string): unknown =>
  JSON.parse(
    stripJavascriptComments(value).replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/gu, (match, bracket?: string) => {
      return bracket ?? match;
    }),
  );

export function staticImports(value: string): string[] {
  const code = Array.from({ length: value.length }, () => true);
  JS_TOKEN_RE.lastIndex = 0;
  for (let match = JS_TOKEN_RE.exec(value); match !== null; match = JS_TOKEN_RE.exec(value)) {
    const start = match.index;
    const before = value.slice(0, start).trimEnd();
    if (match[0] !== "/") {
      code.fill(false, start, start + match[0].length);
      continue;
    }
    const isJsxClose = value[start - 1] === "<" && /^[\p{L}>]/u.test(value.slice(start + 1, start + 3));
    const regexAllowed =
      !isJsxClose &&
      (!before || "([{:;,=!?&|+-*%^~<>".includes(before.at(-1) ?? "") || REGEX_BEFORE_RE.test(before.slice(-200)));
    if (regexAllowed) {
      REGEX_LIT_RE.lastIndex = start;
      const end = start + (REGEX_LIT_RE.exec(value)?.[0].length ?? 1);
      code.fill(false, start, end);
      JS_TOKEN_RE.lastIndex = end;
    }
  }
  const stack: string[] = [];
  let cursor = 0;
  for (const match of value.matchAll(JSX_TAG_RE)) {
    const end = match.index + match[0].length;
    const name = (match.groups?.["name"] ?? "").toLowerCase();
    code.fill(false, stack.length > 0 ? cursor : match.index, end);
    if (match[0].startsWith("</") && stack.at(-1) === name) stack.pop();
    else if (!match[0].startsWith("</") && !match[0].endsWith("/>")) stack.push(name);
    cursor = end;
  }
  const imports = [...stripJavascriptComments(value).matchAll(IMPORT_RE)]
    .filter((match) => match.groups?.["path"] !== undefined && code[match.index])
    .map((match) => match.groups?.["path"] ?? "");
  return [...new Set(imports)];
}

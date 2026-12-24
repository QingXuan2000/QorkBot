const MARKDOWN_PATTERNS: RegExp[] = [
  /^ {0,3}(?:```|~~~)/m,
  /^ {0,3}#{1,6}(?:\s|$)/m,
  /^ {0,3}>/m,
  /^ {0,3}(?:[-*+]|\d{1,9}[.)])\s+\S/m,
  /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/m,
  /^ {0,3}=+\s*$/m,
  /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/m,
  /!?\[[^\]\n]*\]\([^)\s]+(?:\s+["'][^"']*["'])?\)/,
  /`[^`\n]+`/,
  /(\*\*|__)[^\n]+?\1/,
  /~~[^\n]+?~~/,
  /(?<![\w*])\*[^*\s][^*\n]*\*(?![\w*])/,
  /(?<![\w_])_[^_\s][^_\n]*_(?![\w_])/,
  /<\/?[a-z][^>\n]*>/i,
];

export function isMarkdownContent(content: string): boolean {
  if (!content.trim()) return false;
  if (!/[`#>*_[\]|~!<=-]/.test(content) && !/\d{1,9}[.)]\s+\S/.test(content)) return false;
  return MARKDOWN_PATTERNS.some((pattern) => pattern.test(content));
}

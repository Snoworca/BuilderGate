/** The only link targets that text from a user or an agent may make clickable. */
const WEB_LINK = /^https?:\/\//i;

// @req SEC-DEC-002 AC-2 FR-TODO-011 AC-2
export function isWebLink(href: string): boolean {
  return WEB_LINK.test(href);
}

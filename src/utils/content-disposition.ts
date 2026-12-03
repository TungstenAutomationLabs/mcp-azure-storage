/**
 * Content-Disposition header builder for RFC 6266 / RFC 8187.
 *
 * Used by SAS URL tools to embed a `Content-Disposition: attachment`
 * response-header override in the SAS query string (`rscd`). This
 * forces the browser to save the file instead of navigating to the
 * storage URL, which:
 *
 *  - Keeps the user inside the calling application (no tab navigation).
 *  - Prevents the signed URL from appearing in the address bar or
 *    browser history, reducing credential exposure.
 *
 * The header value follows two RFCs:
 *
 *  - **RFC 6266** -- defines `Content-Disposition` for HTTP, including
 *    the `attachment` disposition type and the `filename` parameter.
 *  - **RFC 8187** -- defines `filename*` with charset/language encoding
 *    so non-ASCII names (e.g. "Resume.pdf") survive the round-trip.
 *
 * @module utils/content-disposition
 */

/**
 * Build an RFC 6266 Content-Disposition header value.
 *
 * Returns a string like:
 * ```
 * attachment; filename="report.pdf"; filename*=UTF-8''report.pdf
 * ```
 *
 * For names with non-ASCII characters (e.g. accents, CJK):
 * ```
 * attachment; filename="Resume.pdf"; filename*=UTF-8''R%C3%A9sum%C3%A9.pdf
 * ```
 *
 * The `filename` parameter (ASCII fallback) replaces non-ASCII bytes
 * with underscores so older clients still get a usable name. The
 * `filename*` parameter carries the full UTF-8 name with percent-
 * encoding, which modern browsers prefer.
 *
 * @param blobName - Full blob name, possibly including virtual directory
 *   segments (e.g. "reports/2024/q1-summary.pdf"). Only the final
 *   segment is used as the filename.
 * @returns The complete header value string, or `undefined` if the
 *   blob name is empty or has no usable filename segment.
 */
export function buildContentDisposition(blobName: string): string | undefined {
  // Extract the final path segment as the filename
  const filename = extractFilename(blobName);
  if (!filename) return undefined;

  // ASCII-safe fallback: replace any byte outside printable ASCII with '_'
  const asciiFallback = filename.replace(/[^\x20-\x7E]/g, "_");

  // RFC 8187 encoded value: UTF-8''<percent-encoded-name>
  const encoded = encodeRfc8187(filename);

  // Quote the ASCII fallback per RFC 6266 section 4.1
  const quotedFallback = `"${asciiFallback.replace(/["\\]/g, "\\$&")}"`;

  return `attachment; filename=${quotedFallback}; filename*=UTF-8''${encoded}`;
}

/**
 * Extract the filename from a blob name (last path segment).
 *
 * Handles forward slashes (virtual directories) and strips any
 * leading/trailing whitespace.
 *
 * @param blobName - e.g. "reports/2024/q1-summary.pdf"
 * @returns The filename segment, or `undefined` if empty.
 */
function extractFilename(blobName: string): string | undefined {
  if (!blobName) return undefined;

  // Split on forward slashes and take the last non-empty segment
  const segments = blobName.split("/");
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i].trim();
    if (seg.length > 0) return seg;
  }
  return undefined;
}

/**
 * Percent-encode a filename per RFC 8187 (attr-char production).
 *
 * Characters that are safe to leave unencoded (subset of RFC 5987 attr-char):
 *   ALPHA / DIGIT / "!" / "#" / "$" / "&" / "+" / "-" / "." / "^" / "_" / "`" / "|" / "~"
 *
 * Everything else is percent-encoded as UTF-8 octets.
 *
 * @param filename - The raw UTF-8 filename string.
 * @returns Percent-encoded string suitable for `filename*=UTF-8''...`.
 */
function encodeRfc8187(filename: string): string {
  const bytes = Buffer.from(filename, "utf-8");
  let encoded = "";

  for (const byte of bytes) {
    if (isAttrChar(byte)) {
      encoded += String.fromCharCode(byte);
    } else {
      encoded += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }

  return encoded;
}

/**
 * Check whether a byte is an RFC 5987 attr-char (safe to leave unencoded).
 *
 * attr-char = ALPHA / DIGIT / "!" / "#" / "$" / "&" / "+" / "-" / "." /
 *             "^" / "_" / "`" / "|" / "~"
 */
function isAttrChar(byte: number): boolean {
  // A-Z
  if (byte >= 0x41 && byte <= 0x5A) return true;
  // a-z
  if (byte >= 0x61 && byte <= 0x7A) return true;
  // 0-9
  if (byte >= 0x30 && byte <= 0x39) return true;
  // Special characters allowed unencoded
  const specials = new Set([
    0x21, // !
    0x23, // #
    0x24, // $
    0x26, // &
    0x2B, // +
    0x2D, // -
    0x2E, // .
    0x5E, // ^
    0x5F, // _
    0x60, // `
    0x7C, // |
    0x7E, // ~
  ]);
  return specials.has(byte);
}

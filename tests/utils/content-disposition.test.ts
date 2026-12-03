/**
 * Unit tests for src/utils/content-disposition.ts
 *
 * Tests the RFC 6266 / RFC 8187 Content-Disposition header builder
 * used by SAS URL tools to force file downloads.
 */

import { buildContentDisposition } from "../../src/utils/content-disposition.js";

describe("buildContentDisposition", () => {
  // ── Basic ASCII filenames ─────────────────────────────────────────────

  it("builds attachment header for a simple filename", () => {
    const header = buildContentDisposition("report.pdf");
    expect(header).toBe(
      'attachment; filename="report.pdf"; filename*=UTF-8\'\'report.pdf'
    );
  });

  it("extracts filename from a virtual directory path", () => {
    const header = buildContentDisposition("reports/2024/q1-summary.pdf");
    expect(header).toContain("q1-summary.pdf");
    expect(header).not.toContain("reports");
    expect(header).not.toContain("2024");
    expect(header).toMatch(/^attachment;/);
  });

  it("handles deeply nested paths", () => {
    const header = buildContentDisposition("a/b/c/d/deep-file.xlsx");
    expect(header).toContain("deep-file.xlsx");
    expect(header).toMatch(/^attachment;/);
  });

  it("handles filename with no extension", () => {
    const header = buildContentDisposition("README");
    expect(header).toBe(
      'attachment; filename="README"; filename*=UTF-8\'\'README'
    );
  });

  it("handles filename with multiple dots", () => {
    const header = buildContentDisposition("archive.2024.01.tar.gz");
    expect(header).toContain("archive.2024.01.tar.gz");
  });

  // ── Non-ASCII filenames (RFC 8187) ────────────────────────────────────

  it("percent-encodes non-ASCII characters in filename*", () => {
    const header = buildContentDisposition("R\u00e9sum\u00e9.pdf");
    expect(header).toBeDefined();

    // ASCII fallback should replace non-ASCII with underscores
    expect(header).toContain('filename="R_sum_.pdf"');

    // filename* should have percent-encoded UTF-8 bytes
    // e is U+00E9 -> C3 A9 in UTF-8
    expect(header).toContain("filename*=UTF-8''R%C3%A9sum%C3%A9.pdf");
  });

  it("handles CJK characters", () => {
    // Japanese filename
    const header = buildContentDisposition("\u5831\u544a\u66f8.pdf");
    expect(header).toBeDefined();

    // ASCII fallback has underscores for non-ASCII
    expect(header).toContain('filename="___.pdf"');

    // filename* has the percent-encoded UTF-8 bytes
    expect(header).toContain("filename*=UTF-8''");
    expect(header).toContain(".pdf");
  });

  it("handles mixed ASCII and non-ASCII", () => {
    const header = buildContentDisposition("caf\u00e9-menu.pdf");
    expect(header).toBeDefined();
    expect(header).toContain('filename="caf_-menu.pdf"');
    expect(header).toContain("filename*=UTF-8''caf%C3%A9-menu.pdf");
  });

  // ── Special characters ────────────────────────────────────────────────

  it("escapes double quotes in the ASCII fallback", () => {
    const header = buildContentDisposition('file"name.txt');
    expect(header).toBeDefined();
    // The quote should be escaped in the filename parameter
    expect(header).toContain('filename="file\\"name.txt"');
  });

  it("escapes backslashes in the ASCII fallback", () => {
    const header = buildContentDisposition("file\\name.txt");
    expect(header).toBeDefined();
    expect(header).toContain('filename="file\\\\name.txt"');
  });

  it("percent-encodes spaces in filename*", () => {
    const header = buildContentDisposition("my report.pdf");
    expect(header).toBeDefined();
    // Space (0x20) should be percent-encoded in filename*
    expect(header).toContain("filename*=UTF-8''my%20report.pdf");
    // But the ASCII fallback keeps the space (it is printable ASCII)
    expect(header).toContain('filename="my report.pdf"');
  });

  // ── Edge cases ────────────────────────────────────────────────────────

  it("returns undefined for empty string", () => {
    expect(buildContentDisposition("")).toBeUndefined();
  });

  it("returns undefined for path with only slashes", () => {
    expect(buildContentDisposition("///")).toBeUndefined();
  });

  it("returns undefined for path with only whitespace segments", () => {
    expect(buildContentDisposition("/ / / ")).toBeUndefined();
  });

  it("handles trailing slash by using previous segment", () => {
    const header = buildContentDisposition("reports/summary.pdf/");
    // The trailing slash creates an empty last segment; should use "summary.pdf"
    expect(header).toContain("summary.pdf");
  });

  it("handles single-character filename", () => {
    const header = buildContentDisposition("x");
    expect(header).toBe(
      'attachment; filename="x"; filename*=UTF-8\'\'x'
    );
  });
});

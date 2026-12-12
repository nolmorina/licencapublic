/**
 * Which link clicks the certificate-link guard on the office's licence page stops and asks about:
 * `inAppLeaveTarget` in src/components/issuer/standing-section.tsx.
 */
import { describe, expect, it } from "vitest";
import { inAppLeaveTarget } from "@/components/issuer/standing-section";

const HERE = "http://localhost:3000/issuer/licences/urn%3Atar%3Aeip155.31337%3Aabc";
const plain = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false };
const link = (href: string, extra: Partial<{ target: string; download: boolean }> = {}) => ({ href, target: "", download: false, ...extra });

describe("in-app leave target", () => {
  it("asks for another page of the app opened in this tab", () => {
    expect(inAppLeaveTarget(link("http://localhost:3000/issuer"), plain, HERE)).toBe("/issuer");
    expect(inAppLeaveTarget(link("/issuer/approvals?x=1#top"), plain, HERE)).toBe("/issuer/approvals?x=1#top");
    expect(inAppLeaveTarget(link("/issuer", { target: "_self" }), plain, HERE)).toBe("/issuer");
  });

  it("lets a new tab or window through", () => {
    expect(inAppLeaveTarget(link("/c/abc#k=key", { target: "_blank" }), plain, HERE)).toBeNull();
    for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
      expect(inAppLeaveTarget(link("/issuer"), { ...plain, [key]: true }, HERE)).toBeNull();
    }
    expect(inAppLeaveTarget(link("/issuer"), { ...plain, button: 1 }, HERE)).toBeNull();
  });

  it("lets downloads, other origins and odd schemes through", () => {
    expect(inAppLeaveTarget(link("/file.json", { download: true }), plain, HERE)).toBeNull();
    expect(inAppLeaveTarget(link("https://example.org/"), plain, HERE)).toBeNull();
    expect(inAppLeaveTarget(link("mailto:office@example.org"), plain, HERE)).toBeNull();
    expect(inAppLeaveTarget(link("javascript:void(0)"), plain, HERE)).toBeNull();
  });

  it("ignores a link that only moves within this page", () => {
    expect(inAppLeaveTarget(link(`${HERE}#history-title`), plain, HERE)).toBeNull();
    expect(inAppLeaveTarget(link(HERE), plain, HERE)).toBeNull();
  });
});

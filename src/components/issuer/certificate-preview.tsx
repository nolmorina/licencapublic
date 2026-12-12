"use client";

import { useEffect, useRef, useState } from "react";
import { LicenceCertificate, type LicenceCertificateProps } from "@/components/certificate/licence-certificate";

/** The width the certificate is laid out at before it is scaled down: A4 at 96 dpi. */
const SHEET_WIDTH = 794;

/**
 * The certificate, laid out at sheet width and scaled to whatever room the page gives it. A picture
 * of what the form already says: inert and hidden from assistive technology, so its scaled-down
 * text and link are neither read twice nor reachable by Tab. The caller says in text that it is a
 * preview.
 */
export function CertificatePreview(props: LicenceCertificateProps) {
  const frame = useRef<HTMLDivElement>(null);
  const sheet = useRef<HTMLDivElement>(null);
  const [fit, setFit] = useState<{ scale: number; height: number | undefined }>({ scale: 1, height: undefined });

  useEffect(() => {
    const frameEl = frame.current;
    const sheetEl = sheet.current;
    if (!frameEl || !sheetEl) return;
    const measure = () => {
      const scale = Math.min(1, frameEl.clientWidth / SHEET_WIDTH);
      setFit({ scale, height: sheetEl.offsetHeight * scale });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(frameEl);
    observer.observe(sheetEl);
    return () => observer.disconnect();
  }, []);

  return (
    <div ref={frame} inert aria-hidden="true" className="w-full overflow-hidden select-none" style={{ height: fit.height }}>
      <div ref={sheet} style={{ width: SHEET_WIDTH, transform: `scale(${fit.scale})`, transformOrigin: "top left" }}>
        <LicenceCertificate {...props} />
      </div>
    </div>
  );
}

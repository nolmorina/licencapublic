"use client";

import { useI18n } from "@/i18n/provider";
import type { Tone } from "@/lib/ui/verdict";

/** The word in a notice's header strip when the notice has no title of its own. */
export function NoticeKind({ tone }: { tone: Tone }) {
  const { t } = useI18n();
  return <>{t(`common.notice.${tone}`)}</>;
}

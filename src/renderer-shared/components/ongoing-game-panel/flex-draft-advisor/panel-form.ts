import type { DraftAdviceSummary } from '@shared/shards/draft-journal'

/**
 * [lolps] 对局页里选人助手的两种样子（2026-12-29）。
 *
 * 整块面板有三百多像素高，压在队友战绩上面；而选人时来这一页多半是为了看队友战绩。所以默认只
 * 显示三行的精简条（禁 / 选 / 对位），想看全部时点「完整面板」，面板里点「精简显示」回来。选了
 * 哪一种记在这个窗口自己的存储里，下次还是那一种。
 */
export const DRAFT_PANEL_FORM_KEY = 'league-akari:draft-advisor-form'
export type DraftPanelForm = 'strip' | 'full'

/** What is stored may be anything: only the two known values count, and the strip is the default. */
export function readDraftPanelForm(stored: unknown): DraftPanelForm {
  return stored === 'full' ? 'full' : 'strip'
}

/**
 * Which of the two is on the page. The strip only reads; anything the user has to do is in the
 * whole panel. With no lane known there is nothing to advise until one is chosen there, so the
 * panel is shown whatever was stored.
 */
export function draftPanelForm(
  chosen: DraftPanelForm,
  summary: Pick<DraftAdviceSummary, 'role'> | null
): DraftPanelForm {
  if (!summary || summary.role === null) return 'full'
  return chosen
}

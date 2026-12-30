/**
 * [lolps] 英雄数据窗口顶部筛选一行收起时的摘要（2026-12-30）。
 *
 * 五个下拉框（模式、大区、段位、分路、版本）平时由程序按对局自动选好。收起时只显示一行文字，
 * 按下拉框的顺序写出每一项当前选中的名称，例如「排位 · 韩国 · 翡翠 + · 中单 · 16.24」。
 * 当前数据源没有的筛选项（下拉框本来就不显示）不写；选中的值不在选项里时写值本身，绝不写成
 * 别的选项，也不留空让人以为没有这一项。
 */
export const FILTERS_OPEN_KEY = 'league-akari:opgg-filters-open'

export interface FilterSummaryPart {
  /** False: this source has no such filter, the dropdown is not shown either. Default true. */
  shown?: boolean
  options: ReadonlyArray<{ label?: unknown; value?: unknown }>
  value: unknown
}

export function filterSummaryText(parts: FilterSummaryPart[], separator = ' · ') {
  const names: string[] = []
  for (const part of parts) {
    if (part.shown === false) continue
    if (part.value === null || part.value === undefined || part.value === '') continue
    const option = part.options.find((candidate) => candidate.value === part.value)
    const label = typeof option?.label === 'string' ? option.label.trim() : ''
    names.push(label || String(part.value))
  }
  return names.join(separator)
}

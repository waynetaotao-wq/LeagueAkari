import { MATCHUP_LOADOUT_SECTIONS, type MatchupPopulation } from '@shared/types/counter-intel'
import type { LaneName } from '@shared/utils/lane-assignment'
import { shallowRef } from 'vue'

import { type PositionSpellRules, spellsFitPositions } from './utils/position-spells'
import { restoreRecipe } from './utils/recipe-restore'

/**
 * [lolps] 对位覆盖状态（模块单例）
 *
 * OpggCounterIntel 识别对位并拉取官方形状 overlay 后写入这里；
 * OpggView 就近 provide 覆盖 champion（merge overlay），
 * 全部原版区块子组件与"应用"按钮自动吃对位版数据。
 */

/** 官方形状 data 子集（含技能与后续装备汇总；缺失对位区块会显式写成空数组） */
export const matchupOverlay = shallowRef<Record<string, unknown> | null>(null)

/** 状态描述（克制助手面板显示："已切换为对位版 vs XX" 等） */
export const matchupOverlayLabel = shallowRef<string>('')

/** 生成 overlay 时的完整对位身份，防止异步旧结果覆盖到新的英雄或分路。 */
export interface MatchupOverlayIdentity {
  /** LCU 对局 id；跨选人/加载/游戏保持一致，防止上一局单例 overlay 混入下一局。 */
  gameId: number
  myChampionId: number
  opponentChampionId: number
  lane: string
  region: string
  tier: string
  version: string | null
  mode: string
  source: string
}

/** 当前视图能确认的身份；未知字段不参与匹配，已知字段必须全部一致。 */
export interface MatchupOverlayViewIdentity {
  /** 显式传 null 表示当前没有活跃对局，此时必须拒绝任何旧 overlay。 */
  gameId?: number | null
  opponentChampionId?: number | null
  lane?: string | null
  region?: string | null
  tier?: string | number | null
  version?: string | null
  mode?: string | null
  source?: string | null
}

export const matchupOverlayIdentity = shallowRef<MatchupOverlayIdentity | null>(null)

export interface MatchupOverlayMeta {
  play: number
  win: number
  sourceVersion: string | null
}

export const matchupOverlayMeta = shallowRef<MatchupOverlayMeta | null>(null)

/**
 * 这份 overlay 的统计实际属于哪个人群。只在主进程改用了别的人群（所选人群样本不足，或数据
 * 不全）时有值；为 null 表示就是 identity 里所选的大区、段位和补丁。胜率、场次和各区块都属于
 * 这个人群。
 */
export const matchupOverlayPopulation = shallowRef<MatchupPopulation | null>(null)

/**
 * [lolps] 英雄卡片上（胜率、场次旁边）此刻是否真的写着「对位数据取自 …」那一条（2026-12-30）。
 * 由英雄页自己上报。对位面板折叠时据此决定要不要把同一句再写一遍：卡片上没有这一条时（英雄页
 * 还没出来、这份对位数据没套到页面上），面板必须自己写，这句话不能哪儿都不出现。
 */
export const matchupPopulationStatedOnCard = shallowRef(false)

export type MatchupLoadoutSource = 'OP.GG' | 'OP.GG+BZ' | 'BZ'

export interface MatchupLoadoutIdentity {
  opponentChampionId: number
  source: MatchupLoadoutSource
}

const MATCHUP_LOADOUT_IDENTITY_KEY = '__lolps_matchup_loadout'

/** 从真正已 merge 的 champion.data 读取；基础/被身份守卫拒绝的视图不会带此标记。 */
export function getMatchupLoadoutIdentity(data: unknown): MatchupLoadoutIdentity | null {
  if (!data || typeof data !== 'object') return null
  const value = (data as Record<string, unknown>)[MATCHUP_LOADOUT_IDENTITY_KEY]
  if (!value || typeof value !== 'object') return null
  const opponentChampionId = (value as Record<string, unknown>).opponentChampionId
  const source = (value as Record<string, unknown>).source
  return typeof opponentChampionId === 'number' &&
    Number.isInteger(opponentChampionId) &&
    opponentChampionId > 0 &&
    (source === 'OP.GG' || source === 'OP.GG+BZ' || source === 'BZ')
    ? { opponentChampionId, source }
    : null
}

/** 发布 overlay 时显式记录来源；BZ 置顶既有行/筛符文时也不会因缺少合成行而漏标。 */
export function resolveMatchupLoadoutSource(
  hasOpgg: boolean,
  hasBz: boolean
): MatchupLoadoutSource | null {
  if (hasOpgg) return hasBz ? 'OP.GG+BZ' : 'OP.GG'
  return hasBz ? 'BZ' : null
}

export function formatMatchupLoadoutSuffix(
  opponentName: string,
  source: MatchupLoadoutSource
): string {
  return ` - vs ${opponentName} · ${source}`
}

export function matchupLoadoutSourceSlug(source: MatchupLoadoutSource): string {
  if (source === 'OP.GG+BZ') return 'opgg-bz'
  return source === 'OP.GG' ? 'opgg' : 'bz'
}

/** 原版位置筛选 → 对位模块统一分路；all/none 不具备可安全合并的分路身份。 */
export function opggPositionToMatchupLane(position: string | null | undefined): LaneName | null {
  switch (position?.toLowerCase()) {
    case 'top':
      return 'top'
    case 'jungle':
      return 'jungle'
    case 'mid':
    case 'middle':
      return 'middle'
    case 'adc':
    case 'bottom':
      return 'bottom'
    case 'support':
    case 'utility':
      return 'utility'
    default:
      return null
  }
}

/** 原版顶部刷新成功后递增；对位部件据此绕过自己的缓存同步刷新。 */
export const matchupRefreshGeneration = shallowRef(0)

export function requestMatchupRefresh() {
  matchupRefreshGeneration.value += 1
}

/** 与主进程判断「六项齐全」用同一张表（主进程改看别的人群时只用齐全的那一档）。 */
const MATCHUP_LOADOUT_REQUIRED_SECTIONS = MATCHUP_LOADOUT_SECTIONS
const ITEM_SECTIONS = ['starter_items', 'boots', 'core_items', 'last_items'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isPositiveIdArray(value: unknown, expectedLength?: number): value is number[] {
  return (
    Array.isArray(value) &&
    (expectedLength === undefined ? value.length > 0 : value.length === expectedLength) &&
    value.every((id) => typeof id === 'number' && Number.isInteger(id) && id > 0)
  )
}

function hasValidPickStats(row: Record<string, unknown>): boolean {
  return (
    typeof row.play === 'number' &&
    Number.isFinite(row.play) &&
    row.play >= 0 &&
    typeof row.win === 'number' &&
    Number.isFinite(row.win) &&
    row.win >= 0 &&
    row.win <= row.play &&
    typeof row.pick_rate === 'number' &&
    Number.isFinite(row.pick_rate) &&
    row.pick_rate >= 0 &&
    row.pick_rate <= 1
  )
}

function hasValidRows(
  patch: Record<string, unknown>,
  section: string,
  validate: (row: Record<string, unknown>) => boolean
): boolean {
  const rows = patch[section]
  return (
    Array.isArray(rows) && rows.length > 0 && rows.every((row) => isRecord(row) && validate(row))
  )
}

/**
 * 自动写客户端时不做“半套对位 + 半套残留”。缺任一可写区块就整套使用当前通用构筑；
 * UI 仍可诚实展示已有的部分对位数据，手动按钮也只出现在有数据的区块。
 */
export function hasCompleteMatchupLoadout(patch: Record<string, unknown> | null): boolean {
  if (
    !patch ||
    patch.__bzReference === true ||
    patch.__matchupPreviewOnly === true ||
    patch.__matchupIdsUnverified === true ||
    !MATCHUP_LOADOUT_REQUIRED_SECTIONS.every((section) => section in patch)
  )
    return false

  const spellsValid = hasValidRows(
    patch,
    'summoner_spells',
    (row) => hasValidPickStats(row) && isPositiveIdArray(row.ids, 2) && row.ids[0] !== row.ids[1]
  )
  const runesValid = hasValidRows(
    patch,
    'runes',
    (row) =>
      hasValidPickStats(row) &&
      typeof row.primary_page_id === 'number' &&
      Number.isInteger(row.primary_page_id) &&
      row.primary_page_id > 0 &&
      typeof row.secondary_page_id === 'number' &&
      Number.isInteger(row.secondary_page_id) &&
      row.secondary_page_id > 0 &&
      isPositiveIdArray(row.primary_rune_ids, 4) &&
      isPositiveIdArray(row.secondary_rune_ids, 2) &&
      isPositiveIdArray(row.stat_mod_ids, 3)
  )
  const itemSectionsValid = ITEM_SECTIONS.every((section) =>
    hasValidRows(patch, section, (row) => hasValidPickStats(row) && isPositiveIdArray(row.ids))
  )

  return spellsValid && runesValid && itemSectionsValid
}

/** 复用窗口的 league-client store 已同步的四类资料，不额外查询客户端。 */
export interface LoadoutCatalogue {
  items: Record<number, unknown>
  perks: Record<number, unknown>
  perkstyles: { styles: Record<number, unknown> }
  summonerSpells: Record<number, unknown>
}

export interface MatchupClientRules {
  seat?: LaneName | ''
  summonerLevel?: number
  map?: PositionSpellRules
  runesDisabled?: boolean
}

/**
 * [lolps] 一份对位构筑里，当前客户端资料中查不到的符文、符文系、装备和召唤师技能编号（没有则为空）。
 * 用在取自上个补丁的构筑上：那时还在的东西现在可能已经删掉或换了编号，自动写进客户端会失败或留下
 * 空格子。没有通过核对的构筑带上 `__matchupIdsUnverified`，只展示、不交给自动配置（见
 * checkLoadoutIds）。装备按写入时的换算（restoreRecipe）查；属性碎片在符文系的 kStatMod 行里。
 */
export function findUnknownLoadoutIds(
  patch: Record<string, unknown>,
  catalogue: LoadoutCatalogue
): number[] {
  const unknown = new Set<number>()
  const check = (ids: unknown, isKnown: (id: number) => boolean) => {
    for (const id of Array.isArray(ids) ? ids : [ids]) {
      if (typeof id === 'number' && !isKnown(id)) unknown.add(id)
    }
  }
  const rows = (section: string) => {
    const value = patch[section]
    return Array.isArray(value) ? value.filter(isRecord) : []
  }

  const treePerks = new Set<number>()
  for (const style of Object.values(catalogue.perkstyles.styles)) {
    for (const slot of isRecord(style) && Array.isArray(style.slots) ? style.slots : []) {
      for (const id of isRecord(slot) && Array.isArray(slot.perks) ? slot.perks : []) {
        if (typeof id === 'number') treePerks.add(id)
      }
    }
  }
  const known = (table: Record<number, unknown>, id: number) => {
    const row = table[id]
    return isRecord(row) && (row.id === undefined || row.id === id)
  }
  const isKnownPerk = (id: number) => known(catalogue.perks, id) || treePerks.has(id)
  const isKnownItem = (id: number) => known(catalogue.items, restoreRecipe(id))

  for (const row of rows('summoner_spells'))
    check(row.ids, (id) => known(catalogue.summonerSpells, id))
  for (const row of rows('runes')) {
    check([row.primary_page_id, row.secondary_page_id], (id) =>
      known(catalogue.perkstyles.styles, id)
    )
    check(row.primary_rune_ids, isKnownPerk)
    check(row.secondary_rune_ids, isKnownPerk)
    check(row.stat_mod_ids, isKnownPerk)
  }
  for (const section of ITEM_SECTIONS) {
    for (const row of rows(section)) check(row.ids, isKnownItem)
  }
  return [...unknown]
}

/**
 * 上个补丁的构筑对客户端当前资料的核对结论：
 *   - `pending` 资料还没到齐（主进程连上客户端后分四份取：装备、符文、符文系、召唤师技能），
 *     现在什么都说不准——既不能交给自动配置，也不能说「客户端查不到」；
 *   - `known` 每个编号都查得到，且未发现明确的使用限制（不代表强度不变）；
 *   - `unknown` 资料到齐了，确实有查不到的编号；
 *   - 其余三种是编号仍在，但无法按原方案配置。
 */
export type LoadoutIdCheck =
  'pending' | 'known' | 'unknown' | 'runeUnavailable' | 'spellUnavailable' | 'itemUnavailable'

const hasEntries = (record: unknown) => isRecord(record) && Object.keys(record).length > 0

// 与 writeItemSets 一样按配方核对。active=false 仅代表没有主动效果，不能据此判断是否可买。
function itemOptionUnavailable(row: unknown, catalogue: LoadoutCatalogue) {
  return (
    isRecord(row) &&
    isPositiveIdArray(row.ids) &&
    row.ids.some((id) => {
      const item = catalogue.items[restoreRecipe(id)]
      return !isRecord(item) || item.inStore === false || item.displayInItemSets === false
    })
  )
}

/** 只按客户端明确给出的槽位判定；旧资料可能只有编号，或只附了部分碎片行。 */
function runeSlots(style: unknown, type: string): number[][] {
  if (!isRecord(style) || !Array.isArray(style.slots)) return []
  return style.slots
    .filter((slot) => isRecord(slot) && slot.type === type)
    .map((slot) => (isPositiveIdArray(slot.perks) ? slot.perks : []))
}

function canUseRunePage(row: Record<string, unknown>, styles: Record<number, unknown>) {
  const {
    primary_page_id: main,
    secondary_page_id: sub,
    primary_rune_ids: primary,
    secondary_rune_ids: secondary,
    stat_mod_ids: shards
  } = row
  if (
    typeof main !== 'number' ||
    typeof sub !== 'number' ||
    main === sub ||
    !isPositiveIdArray(primary, 4) ||
    (row.is_group_total === true && row.id !== primary[0]) ||
    !isPositiveIdArray(secondary, 2) ||
    !isPositiveIdArray(shards, 3) ||
    new Set([...primary, ...secondary]).size !== 6
  )
    return false
  const style = styles[main]
  if (
    isRecord(style) &&
    Array.isArray(style.allowedSubStyles) &&
    !style.allowedSubStyles.includes(sub)
  )
    return false
  const [keystone] = runeSlots(style, 'kKeyStone')
  const mainRows = runeSlots(style, 'kMixedRegularSplashable')
  const subRows = runeSlots(styles[sub], 'kMixedRegularSplashable')
  const statRows = runeSlots(style, 'kStatMod')
  if (keystone && !keystone.includes(primary[0])) return false
  if (mainRows.length === 3 && !mainRows.every((slot, index) => slot.includes(primary[index + 1])))
    return false
  // 副系两颗的返回顺序可以相反，但必须来自两个不同的普通行。
  if (subRows.length === 3) {
    const [a, b] = secondary.map((id) => subRows.findIndex((slot) => slot.includes(id)))
    if (a < 0 || b < 0 || a === b) return false
  }
  // 属性碎片按槽位校验，两个槽都可选同一种属性。
  return statRows.length !== 3 || statRows.every((slot, index) => slot.includes(shards[index]))
}

export function checkLoadoutIds(
  patch: Record<string, unknown>,
  catalogue: LoadoutCatalogue,
  lane?: string,
  rules: MatchupClientRules = {}
): LoadoutIdCheck {
  const arrived =
    hasEntries(catalogue.items) &&
    hasEntries(catalogue.perks) &&
    hasEntries(catalogue.perkstyles.styles) &&
    hasEntries(catalogue.summonerSpells)
  if (!arrived) return 'pending'
  if (findUnknownLoadoutIds(patch, catalogue).length > 0) return 'unknown'

  // 自动配置只应用第一套符文和召唤师技能。低频的备选组合不改变首选配置的适用性。
  const runes = Array.isArray(patch.runes) ? patch.runes[0] : null
  if (
    rules.runesDisabled ||
    (isRecord(runes) && !canUseRunePage(runes, catalogue.perkstyles.styles))
  )
    return 'runeUnavailable'
  const spells = Array.isArray(patch.summoner_spells) ? patch.summoner_spells[0]?.ids : null
  if (isPositiveIdArray(spells, 2)) {
    const position = opggPositionToMatchupLane(lane)
    const positions = position ? [position] : []
    if (rules.seat && rules.seat !== position) positions.push(rules.seat)
    if (!spellsFitPositions(spells, positions, rules.map)) return 'spellUnavailable'
    for (const id of spells) {
      const spell = catalogue.summonerSpells[id]
      if (!isRecord(spell)) return 'unknown'
      if (Array.isArray(spell.gameModes) && !spell.gameModes.includes('CLASSIC'))
        return 'spellUnavailable'
      if (
        rules.summonerLevel &&
        rules.summonerLevel > 0 &&
        typeof spell.summonerLevel === 'number' &&
        spell.summonerLevel > rules.summonerLevel
      )
        return 'spellUnavailable'
    }
  }
  for (const section of ITEM_SECTIONS) {
    const rows = patch[section]
    if (!Array.isArray(rows)) continue
    const limit = section === 'starter_items' ? 3 : section === 'core_items' ? 4 : rows.length
    if (rows.slice(0, limit).some((row) => itemOptionUnavailable(row, catalogue)))
      return 'itemUnavailable'
  }
  return 'known'
}

/** 始终从本次发布的完整快照复核，目录恢复时还原备选。不修改 OP.GG 的原始数组或统计。 */
let previousSource: Record<string, unknown> | null = null

function preparePreviousOverlay(
  source: Record<string, unknown>,
  catalogue: LoadoutCatalogue | undefined,
  lane: string,
  rules?: MatchupClientRules
): { check: LoadoutIdCheck; patch: Record<string, unknown> } {
  if (!catalogue) return { check: 'pending', patch: { ...source, __matchupIdsUnverified: true } }
  const candidate = { ...source }
  const omitted: string[] = []
  if (getMatchupLoadoutIdentity(source)?.source === 'OP.GG' && hasEntries(catalogue.items)) {
    for (const section of ITEM_SECTIONS) {
      const rows = source[section]
      if (!Array.isArray(rows) || rows.length < 2) continue
      candidate[section] = rows.filter((row, index) => {
        // 不抽掉组合中的单件，不把第二名升到第一名。首选不适用时整套仍只展示。
        if (!index || !itemOptionUnavailable(row, catalogue)) return true
        omitted.push(`${section}:${index}`)
        return false
      })
    }
  }
  const check = checkLoadoutIds(candidate, catalogue, lane, rules)
  if (check !== 'known') return { check, patch: { ...source, __matchupIdsUnverified: true } }
  delete candidate.__matchupIdsUnverified
  if (omitted.length) candidate.__matchupOmittedItems = omitted.join('|')
  return { check, patch: candidate }
}

export function setMatchupOverlay(
  patch: Record<string, unknown> | null,
  label = '',
  identity: MatchupOverlayIdentity | null = null,
  meta: MatchupOverlayMeta | null = null,
  loadoutSource: MatchupLoadoutSource = 'OP.GG',
  population: MatchupPopulation | null = null,
  client?: { catalogue: LoadoutCatalogue; rules: MatchupClientRules }
) {
  const nextPatch =
    patch && Object.keys(patch).length > 0
      ? {
          ...patch,
          ...(identity
            ? {
                [MATCHUP_LOADOUT_IDENTITY_KEY]: {
                  opponentChampionId: identity.opponentChampionId,
                  source: loadoutSource
                } satisfies MatchupLoadoutIdentity
              }
            : {})
        }
      : null

  // 多个 ref 不是原子对象：先撤下旧 patch，再切换身份并发布新 patch，避免任何同步
  // 观察者在切换瞬间把“旧 patch + 新 identity”或“新 patch + 旧 identity”拼在一起。
  matchupOverlay.value = null
  matchupOverlayIdentity.value = nextPatch && identity ? { ...identity } : null
  matchupOverlayMeta.value = nextPatch && identity && meta ? { ...meta } : null
  matchupOverlayPopulation.value = nextPatch && identity && population ? { ...population } : null
  previousSource =
    population && identity && population.version !== identity.version ? nextPatch : null
  const checked =
    previousSource && identity
      ? preparePreviousOverlay(previousSource, client?.catalogue, identity.lane, client?.rules)
      : null
  matchupOverlay.value = checked?.patch ?? nextPatch
  matchupOverlayLabel.value = nextPatch ? label : ''
  return checked?.check ?? null
}

/** 同一候选的倾向变化无需重取构筑；同步更新写入资格，保留正在阅读的数据。 */
export function setMatchupOverlayPreviewOnly(previewOnly: boolean) {
  const patch = matchupOverlay.value
  if (!patch || (patch.__matchupPreviewOnly === true) === previewOnly) return
  matchupOverlay.value = { ...patch, __matchupPreviewOnly: previewOnly }
}

/**
 * [lolps] 客户端资料变了（晚到，或重新同步）：对着屏幕上这份构筑再核对一次编号，不重新请求。
 * 只有取自别的补丁的构筑才需要核对，其余返回 null。写入资格（`__matchupIdsUnverified`）随结论
 * 更新；结论没变时不动 overlay，免得同一套构筑被当成新的再写一遍。
 */
export function recheckMatchupOverlayIds(
  catalogue: LoadoutCatalogue,
  rules?: MatchupClientRules
): LoadoutIdCheck | null {
  const patch = matchupOverlay.value
  const identity = matchupOverlayIdentity.value
  const population = matchupOverlayPopulation.value
  if (!patch || !identity || !population || population.version === identity.version) return null

  const { check, patch: next } = preparePreviousOverlay(
    previousSource ?? patch,
    catalogue,
    identity.lane,
    rules
  )
  if (
    (patch.__matchupIdsUnverified === true) !== (check !== 'known') ||
    patch.__matchupOmittedItems !== next.__matchupOmittedItems
  ) {
    matchupOverlay.value = { ...next, __matchupPreviewOnly: patch.__matchupPreviewOnly }
  }
  return check
}

export function matchesMatchupOverlayIdentity(
  championId: number,
  identity: MatchupOverlayIdentity | null,
  viewIdentity: MatchupOverlayViewIdentity = {}
): identity is MatchupOverlayIdentity {
  if (!identity || championId !== identity.myChampionId) return false

  const differs = <T>(known: T | null | undefined, actual: T) =>
    known !== undefined && known !== null && known !== actual

  if (viewIdentity.gameId !== undefined && viewIdentity.gameId !== identity.gameId) return false
  if (differs(viewIdentity.opponentChampionId, identity.opponentChampionId)) return false
  // lane=null 表示当前基础详情是 all/none，不是“未知”；此时也必须拒绝合并。
  if (viewIdentity.lane !== undefined && viewIdentity.lane !== identity.lane) return false
  if (differs(viewIdentity.region, identity.region)) return false
  if (
    viewIdentity.tier !== undefined &&
    viewIdentity.tier !== null &&
    String(viewIdentity.tier) !== identity.tier
  ) {
    return false
  }
  // version=null 是“最新补丁”这一明确口径，只有字段完全未提供时才跳过校验。
  if (viewIdentity.version !== undefined && viewIdentity.version !== identity.version) return false
  if (differs(viewIdentity.mode, identity.mode)) return false
  if (differs(viewIdentity.source, identity.source)) return false
  return true
}

export function applyMatchupOverlay<T extends { data: { summary: { id: number } } }>(
  base: T | null,
  patch: Record<string, unknown> | null,
  identity: MatchupOverlayIdentity | null,
  viewIdentity: MatchupOverlayViewIdentity = {}
): T | null {
  if (
    !base ||
    !patch ||
    !matchesMatchupOverlayIdentity(base.data.summary.id, identity, viewIdentity)
  ) {
    return base
  }

  return { ...base, data: { ...base.data, ...patch } } as T
}

export function useMatchupOverlay() {
  return {
    matchupOverlay,
    matchupOverlayLabel,
    matchupOverlayIdentity,
    matchupOverlayMeta,
    matchupOverlayPopulation,
    matchupRefreshGeneration,
    resolveMatchupLoadoutSource,
    setMatchupOverlay
  }
}

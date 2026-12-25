import { reviewClock } from '@renderer-shared/components/review-studio/review-display'

import type { PostGameBaselineSentence } from './post-game-baseline'

// [lolps] 赛后小结弹窗里几处数字的写法。句子本身在 i18n 里，这里只定用哪一句、数字怎么写。

/** A point change with its sign: +21, -19, ±0. */
export function postGameSigned(value: number) {
  return value > 0 ? `+${value}` : value < 0 ? `${value}` : '±0'
}

const trim = (value: number) => String(Number(value.toFixed(1)))

export type PostGameBaselineWording = 'more' | 'less' | 'higher' | 'lower' | 'later' | 'earlier'

/**
 * Which sentence a baseline difference is said with, and its amount without a sign.
 * Counts and rates are 「多 / 少」, shares and own-minus-opponent differences 「高 / 低」,
 * times 「晚 / 早」; `clearly…` is the same sentence with 「明显」.
 */
export function describePostGameBaseline(
  sentence: Pick<PostGameBaselineSentence, 'unit' | 'difference' | 'extreme'>
) {
  const size = Math.abs(sentence.difference)
  const isAbove = sentence.difference > 0
  let wording: PostGameBaselineWording
  let amount: string
  let isPercentagePoints = false
  switch (sentence.unit) {
    case 'time':
      // 毫秒差写成 分:秒。
      wording = isAbove ? 'later' : 'earlier'
      amount = reviewClock(size)
      break
    case 'share': {
      // 占比的差按百分点说；不到 1 个百分点时留一位小数。
      const points = size * 100
      wording = isAbove ? 'higher' : 'lower'
      amount = trim(points >= 1 ? Math.round(points) : points)
      isPercentagePoints = true
      break
    }
    case 'diff':
      wording = isAbove ? 'higher' : 'lower'
      amount = trim(size)
      break
    default:
      wording = isAbove ? 'more' : 'less'
      amount = trim(size)
  }
  return {
    key: sentence.extreme ? `clearly${wording[0].toUpperCase()}${wording.slice(1)}` : wording,
    amount,
    isPercentagePoints
  }
}

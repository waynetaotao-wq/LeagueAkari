import { describe, expect, it } from 'vitest'

import { describePostGameBaseline, postGameSigned } from './post-game-text'

describe('post-game wording', () => {
  it('writes a point change with its sign', () => {
    expect([21, -19, 0].map(postGameSigned)).toEqual(['+21', '-19', '±0'])
  })

  it.each([
    ['fewer minions', { unit: 'count', difference: -14 }, 'less', '14', false],
    ['more deaths', { unit: 'count', difference: 2.5 }, 'more', '2.5', false],
    ['a lower rate', { unit: 'rate', difference: -1.24 }, 'less', '1.2', false],
    ['more gold', { unit: 'gold', difference: 321.04 }, 'more', '321', false],
    ['a later item', { unit: 'time', difference: 80_000 }, 'later', '1:20', false],
    ['an earlier recall', { unit: 'time', difference: -45_500 }, 'earlier', '0:45', false],
    ['a higher share', { unit: 'share', difference: 0.19 }, 'higher', '19', true],
    ['a slightly lower share', { unit: 'share', difference: -0.004 }, 'lower', '0.4', true],
    ['a worse lane difference', { unit: 'diff', difference: -320 }, 'lower', '320', false],
    ['a better lane difference', { unit: 'diff', difference: 12.5 }, 'higher', '12.5', false]
  ] as const)('says %s the right way', (_, values, key, amount, isPercentagePoints) => {
    expect(describePostGameBaseline({ ...values, extreme: false })).toEqual({
      key,
      amount,
      isPercentagePoints
    })
  })

  it('uses the sentence with 「明显」 only for an extreme difference', () => {
    expect(describePostGameBaseline({ unit: 'count', difference: -14, extreme: true }).key).toBe(
      'clearlyLess'
    )
    expect(describePostGameBaseline({ unit: 'time', difference: 80_000, extreme: true }).key).toBe(
      'clearlyLater'
    )
  })
})

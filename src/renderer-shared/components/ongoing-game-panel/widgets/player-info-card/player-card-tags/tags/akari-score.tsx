import { AkariScorePopoverContent } from '@renderer-shared/components/akari-score'

import { playerCardTagClass } from '../tone'
import type { PlayerCardTagDefinition } from '../types'

const TAG_CLASS = playerCardTagClass('neutral')

export const AKARI_SCORE_TAG: PlayerCardTagDefinition = {
  id: 'akari-score',
  render: (ctx) => {
    const analysis = ctx.analysis

    if (!ctx.settings.showAkariScoreTag || !analysis) {
      return null
    }

    return {
      label: <div class={TAG_CLASS}>Akari {analysis.akariScore.total.toFixed(2)}</div>,
      popover: {
        content: (
          <div class="w-64">
            <AkariScorePopoverContent score={analysis.akariScore} totalPrecision={3} />
            <div class="mt-2 text-xs leading-4 text-black/55 dark:text-white/55">
              {ctx.t('ongoingGame.playerCard.akariScorePopoverDescription')}
            </div>
          </div>
        )
      }
    }
  }
}

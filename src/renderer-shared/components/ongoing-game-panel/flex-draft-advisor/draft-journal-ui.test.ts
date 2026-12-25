import { computeDraftScoreboard } from '@shared/shards/draft-journal/scoreboard'
import i18next from 'i18next'
import I18nextVue from 'i18next-vue'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { type Component, createSSRApp, h } from 'vue'
import { renderToString } from 'vue/server-renderer'

import DraftAdviceStripView from './DraftAdviceStripView.vue'
import DraftOwnAccounts from './DraftOwnAccounts.vue'
import DraftScoreboard from './DraftScoreboard.vue'
import { createOwnAccountsFixture, createRecordsFixture, createSummaryFixture } from './fixtures'

vi.mock('@renderer-shared/components/widgets/ChampionIcon.vue', () => ({
  default: { name: 'ChampionIcon', render: () => null }
}))

// The popover needs a real document; here its button and its content are simply both rendered.
vi.mock('naive-ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('naive-ui')>()),
  NPopover: {
    name: 'NPopover',
    setup: (_: unknown, { slots }: { slots: Record<string, (() => unknown) | undefined> }) => {
      return () => h('div', [slots.trigger?.(), slots.default?.()] as never)
    }
  }
}))

const NAMES = { 4: 'TF', 55: 'Katarina', 84: 'Akali', 103: 'Ahri', 238: 'Zed', 517: 'Sylas' }
const KEY = 'ongoingGame.flexDraft.'

/** No translations are loaded: every text renders as its key, which is what is checked. */
beforeAll(async () => {
  await i18next.init({ lng: 'zh-CN', resources: {} })
})

function render(component: Component, props: Record<string, unknown>) {
  const app = createSSRApp({ render: () => h(component, props) })
  app.use(I18nextVue, { i18next })
  return renderToString(app)
}

describe('the short strip for other windows', () => {
  it('shows bans, picks and the open lane in the ban phase', async () => {
    const html = await render(DraftAdviceStripView, {
      summary: createSummaryFixture('ban'),
      championNames: NAMES,
      collapsed: false
    })
    for (const text of ['strip.bans', 'TF', 'Akali', 'Katarina', 'strip.picks', 'Ahri', 'Zed'])
      expect(html).toContain(text)
    expect(html).toContain(`${KEY}strip.opponentOpen`)
    expect(html).not.toContain(`${KEY}strip.versus`)
  })

  it('shows the matchup numbers and the guessed lane opponent in the pick phase', async () => {
    const html = await render(DraftAdviceStripView, {
      summary: createSummaryFixture('pick'),
      championNames: NAMES,
      collapsed: false
    })
    // No ban row once the bans are over.
    expect(html).not.toContain(`${KEY}strip.bans`)
    expect(html.split(`${KEY}strip.versus`).length - 1).toBe(3)
    expect(html).toContain(`${KEY}strip.likelihood`)
    expect(html).not.toContain(`${KEY}strip.opponentOpen`)
  })

  it('folds into one line', async () => {
    const html = await render(DraftAdviceStripView, {
      summary: createSummaryFixture('ban'),
      championNames: NAMES,
      collapsed: true
    })
    expect(html).toContain('TF / Akali / Katarina')
    expect(html).toContain(`${KEY}strip.expand`)
    expect(html).not.toContain(`${KEY}strip.opponent`)
  })
})

describe('the scoreboard', () => {
  it('is one line, and says so while nothing has been recorded', async () => {
    const empty = await render(DraftScoreboard, {
      scoreboard: computeDraftScoreboard([]),
      championNames: NAMES
    })
    expect(empty).toContain(`${KEY}scoreboard.empty`)
    expect(empty).not.toContain('<table')
    const collapsed = await render(DraftScoreboard, {
      scoreboard: computeDraftScoreboard(createRecordsFixture(46)),
      championNames: NAMES
    })
    expect(collapsed).toContain(`${KEY}scoreboard.summary`)
    expect(collapsed).toContain(`${KEY}scoreboard.expand`)
    expect(collapsed).not.toContain('<table')
  })

  it('gives counts and "too few" instead of percentages below the sample sizes', async () => {
    const few = await render(DraftScoreboard, {
      scoreboard: computeDraftScoreboard(createRecordsFixture(6)),
      championNames: NAMES,
      initiallyOpen: true
    })
    expect(few).toContain(`${KEY}scoreboard.insufficient`)
    expect(few).not.toContain(`${KEY}scoreboard.rate`)
    expect(few).toContain(`${KEY}scoreboard.note`)
    expect(few).toContain('<table')

    const enough = await render(DraftScoreboard, {
      scoreboard: computeDraftScoreboard(createRecordsFixture(46)),
      championNames: NAMES,
      initiallyOpen: true
    })
    expect(enough).toContain(`${KEY}scoreboard.rate`)
    // The guess at my lock is the headline; the last guess of the select has a line of its own.
    expect(enough.indexOf(`${KEY}scoreboard.opponent`)).toBeLessThan(
      enough.indexOf(`${KEY}scoreboard.opponentFinal`)
    )
    expect(enough).toContain(`${KEY}scoreboard.opponentFinal`)
    // Win rates need thirty decided games on each side: with these records they stay counts.
    expect(enough).toContain(`${KEY}scoreboard.insufficient`)
  })
})

describe('the "these are mine too" control', () => {
  it('says how many accounts are ticked, and nothing of the kind before any is', async () => {
    const accounts = createOwnAccountsFixture()
    expect(await render(DraftOwnAccounts, { accounts })).toContain(`${KEY}accounts.buttonLinked`)
    const none = await render(DraftOwnAccounts, {
      accounts: accounts.map((account) => ({ ...account, linked: false }))
    })
    expect(none).toContain(`${KEY}accounts.button`)
    expect(none).not.toContain(`${KEY}accounts.buttonLinked`)
    // The list names the accounts as they were when they logged in here...
    expect(none).toContain(accounts[0].displayName)
    expect(none).toContain(`${KEY}accounts.hint`)
    // ...unless names are not to be shown on screen (streamer mode).
    const hidden = await render(DraftOwnAccounts, { accounts, hideNames: true })
    expect(hidden).not.toContain('NA1')
    expect(hidden).toContain(`${KEY}accounts.anonymous`)
  })
})

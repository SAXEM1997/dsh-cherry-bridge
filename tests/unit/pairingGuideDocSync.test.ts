/**
 * The pairing guide names Cherry Studio's current page (Phone Remote /
 * 手机遥控电脑), its Paired devices heading and its Pair a phone button, and
 * keeps the older labels so older desktops stay findable: Device Connections /
 * 设备互联 for pre-2.2.10 pages, Pair a device / 配对设备 for pre-2.2.7
 * buttons. The settings page's dictionary and the README pair are the two
 * surfaces the operator reads first, so both are pinned here.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL as NodeURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { dictionaries } from '../../ui/src/i18n'

const LABELS = {
  zh: {
    page: '手机遥控电脑',
    legacyPage: '设备互联',
    devices: '已配对设备',
    direction: '右侧',
    button: '配对手机',
    legacyButton: '配对设备',
    // The README's pairing prose quotes the legacy button; bare `配对设备` is
    // masked by `已配对设备` in the same step.
    legacyButtonInReadme: '「配对设备」',
    readme: 'README.md',
    heading: /^### 首次配对$/m,
    versions: ['2.2.10', '2.2.7'],
    conflatedOldBundle: /「设备互联」\s*→\s*「配对设备」/,
  },
  en: {
    page: 'Phone Remote',
    legacyPage: 'Device Connections',
    devices: 'Paired devices',
    direction: 'to the right of',
    button: 'Pair a phone',
    legacyButton: 'Pair a device',
    legacyButtonInReadme: '**Pair a device**',
    readme: 'README.en.md',
    heading: /^### First pairing$/m,
    versions: ['2.2.10', '2.2.7'],
    conflatedOldBundle: /“Device Connections”\s*→\s*“Pair a device”/,
  },
} as const

const readme = (name: string): string =>
  readFileSync(fileURLToPath(new NodeURL(`../../${name}`, import.meta.url)), 'utf8')

/** The prose under one README heading, up to the next `##`/`###` heading. */
function section(text: string, heading: RegExp): string {
  const at = text.search(heading)
  if (at < 0) return ''
  const rest = text.slice(at).split('\n').slice(1).join('\n')
  const next = rest.search(/^#{2,3} /m)
  return next < 0 ? rest : rest.slice(0, next)
}

describe('the pairing guide names the current page and its legacy labels', () => {
  it('①a both dictionaries carry the current page, Paired devices, the current button and the legacy labels', () => {
    for (const locale of ['zh', 'en'] as const) {
      const labels = LABELS[locale]
      const t = dictionaries[locale]
      const hint = t['wizard.hint.before']
      const step = t['wizard.step.open']
      expect(hint, `${locale} hint must name the current page`).toContain(labels.page)
      expect(hint, `${locale} hint must name the old page`).toContain(labels.legacyPage)
      expect(hint, `${locale} hint must name Paired devices`).toContain(labels.devices)
      expect(hint, `${locale} hint must place the button to the right of Paired devices`).toContain(
        labels.direction,
      )
      expect(hint, `${locale} hint must name the current button`).toContain(labels.button)
      expect(step, `${locale} step must name the current page`).toContain(labels.page)
      expect(step, `${locale} step must name the old page`).toContain(labels.legacyPage)
      expect(step, `${locale} step must name the legacy button`).toContain(labels.legacyButton)
      // The old page and the even older button are two different generations
      // (2.2.7–2.2.9 is Device Connections + Pair a phone); the step must not
      // fold them into one "old path" arrow.
      expect(step, `${locale} step must not pair the old page with the legacy button`).not.toMatch(
        labels.conflatedOldBundle,
      )
    }
  })

  it('①b both READMEs carry every label and both version boundaries in their pairing step', () => {
    for (const locale of ['zh', 'en'] as const) {
      const labels = LABELS[locale]
      const text = readme(labels.readme).replace(/```[\s\S]*?```/g, '')
      const step = section(text, labels.heading)
      expect(step, `${labels.readme} must have a pairing section`).not.toBe('')
      expect(step, `${labels.readme} must name the current page`).toContain(labels.page)
      expect(step, `${labels.readme} must name the old page`).toContain(labels.legacyPage)
      expect(step, `${labels.readme} must name Paired devices`).toContain(labels.devices)
      expect(step, `${labels.readme} must place the button to the right of Paired devices`).toContain(
        labels.direction,
      )
      expect(step, `${labels.readme} must name the current button`).toContain(labels.button)
      expect(step, `${labels.readme} must quote the legacy button`).toContain(labels.legacyButtonInReadme)
      expect(step, `${labels.readme} must not pair the old page with the legacy button`).not.toMatch(
        labels.conflatedOldBundle,
      )
      // Each boundary must belong to its own label, in order — not just appear
      // somewhere in the section: page 2.2.10, then button 2.2.7.
      const [pageVersion, buttonVersion] = labels.versions
      const pageAt = step.indexOf(labels.page)
      const pageVersionAt = step.indexOf(pageVersion)
      const buttonAt = step.indexOf(labels.button)
      const buttonVersionAt = step.indexOf(buttonVersion)
      expect(pageVersionAt, `${labels.readme} must date the page rename`).toBeGreaterThan(pageAt)
      expect(buttonAt, `${labels.readme} must state the button after the page rename`).toBeGreaterThan(
        pageVersionAt,
      )
      expect(buttonVersionAt, `${labels.readme} must date the button rename`).toBeGreaterThan(buttonAt)
    }
  })
})

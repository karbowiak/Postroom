// @vitest-environment happy-dom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import ReaderSkeleton from '../app/components/ReaderSkeleton.vue'
import RowSkeleton from '../app/components/RowSkeleton.vue'

const USkeleton = defineComponent({
  setup:
    (_, { attrs }) =>
    () =>
      h('div', { ...attrs, 'data-skeleton': '' }),
})
const global = { stubs: { USkeleton } }

describe('RowSkeleton', () => {
  it('draws rows in the shape of the list they stand in for', () => {
    const rows = mount(RowSkeleton, { props: { rows: 3, lead: 'tile', lines: 2, card: true }, global })
    expect(rows.get('[role="status"]').attributes('aria-label')).toBe('Loading')
    expect(rows.classes()).toContain('is-card')
    expect(rows.findAll('.row-skeleton-row')).toHaveLength(3)
    expect(rows.findAll('.row-skeleton-lead.is-tile')).toHaveLength(3)
    expect(rows.findAll('.row-skeleton-line')).toHaveLength(6)
    const widths = rows
      .findAll('.row-skeleton-row')[0]!
      .findAll('.row-skeleton-line')
      .map(line => line.attributes('style'))
    expect(new Set(widths).size).toBe(2)
  })

  it('leaves out the lead for settings rows', () => {
    const rows = mount(RowSkeleton, { props: { rows: 2, lead: 'none' }, global })
    expect(rows.find('.row-skeleton-lead').exists()).toBe(false)
  })
})

describe('ReaderSkeleton', () => {
  it('outlines the sender, the subject and the body', () => {
    const reader = mount(ReaderSkeleton, { global })
    expect(reader.get('[role="status"]').attributes('aria-label')).toBe('Loading message')
    expect(reader.find('.reader-skeleton-avatar').exists()).toBe(true)
    expect(reader.find('.reader-skeleton-line.is-title').exists()).toBe(true)
  })
})

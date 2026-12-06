import { globSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { isInterfaceTest } from './test-environment'

const directive = ['@vitest', 'environment happy-dom'].join('-')

it.each([
  [`// ${directive}\nimport x from "x"`, true],
  [`\uFEFF \n // ${directive}\r\n`, true],
  [`/** ${directive} */\n`, true],
  [`/* ${directive} */\n`, true],
  [`// This mentions ${directive}\n`, false],
  [`const directive = "${directive}"`, false],
  [`// An ordinary comment\n// ${directive}\n`, false],
  [`// ${directive}-other\n`, false],
  [`// ${directive} extra text\n`, false],
  ['import x from "x"', false],
])('classifies only a leading environment directive: %j', (source, expected) => {
  expect(isInterfaceTest(source)).toBe(expected)
})

it('preserves the current interface test set', () => {
  const paths = globSync('tests/**/*.test.ts')
  const previous = paths.filter(path => readFileSync(path, 'utf8').includes(directive))
  const current = paths.filter(path => isInterfaceTest(readFileSync(path, 'utf8')))
  // This suite contains examples of directives, but runs as a server test.
  expect(current.sort()).toEqual(previous.filter(path => path !== 'tests/vitest-config.test.ts').sort())
})

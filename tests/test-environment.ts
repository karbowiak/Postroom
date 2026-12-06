export function isInterfaceTest(source: string) {
  return /^\s*(?:\/\/[^\S\r\n]*@vitest-environment happy-dom[^\S\r\n]*(?:\r?\n|$)|\/\*\*?\s*@vitest-environment happy-dom\s*\*\/)/u.test(
    source,
  )
}

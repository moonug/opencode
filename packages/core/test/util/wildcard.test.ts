import { expect, test } from "bun:test"
import { Wildcard } from "@opencode/core/util/wildcard"

test.each([
  ["", "", true],
  ["shell", "shell", true],
  ["skill", "shell", false],
  ["shell", "s*", true],
  ["shell", "s?ell", true],
  ["shell", "s?ll", false],
  ["shell", "SHELL", process.platform === "win32"],
  ["anything\nelse", "*", true],
  ["a\nb", "a?b", true],
  ["shell\n", "shell", false],
  ["ls", "ls *", true],
  ["ls -la", "ls *", true],
  ["lsof", "ls *", false],
  ["src\\nested\\file.ts", "src/*", true],
  ["src/nested/file.ts", "src\\*", true],
  ["a.+^${}()|[]", "a.+^${}()|[]", true],
  ["abc", "[abc]", false],
  ["file.ts", "*.ts", true],
  ["file.tsx", "*.ts", false],
  ["路径/файл", "路径/*", true],
])("matches %j against %j as %j on repeated calls", (input, pattern, expected) => {
  expect(Wildcard.match(input, pattern)).toBe(expected)
  expect(Wildcard.match(input, pattern)).toBe(expected)
})

test("does not cache the result for a different input", () => {
  expect(Wildcard.match("src/first.ts", "src/*.ts")).toBe(true)
  expect(Wildcard.match("src/first.js", "src/*.ts")).toBe(false)
  expect(Wildcard.match("src/next.ts", "src/*.ts")).toBe(true)
})

test("preserves matching after more than 1024 distinct patterns", () => {
  expect(Wildcard.match("before", "before*")).toBe(true)
  Array.from({ length: 1025 }, (_, index) => {
    expect(Wildcard.match(`fixture-${index}`, `fixture-${index}*`)).toBe(true)
  })
  expect(Wildcard.match("before", "before*")).toBe(true)
  expect(Wildcard.match("after", "before*")).toBe(false)
})

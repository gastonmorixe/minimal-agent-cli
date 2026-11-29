import { describe, expect, test } from "bun:test"
import fixture from "./corpus.fixture.json"
import { lex } from "./lex"

const join = (s: string): string =>
  lex(s)
    .map((t) => t.raw)
    .join("")

describe("lex", () => {
  test("splits operators", () => {
    expect(lex("a && b").map((t) => t.raw)).toEqual(["a", " ", "&&", " ", "b"])
  })

  test("keeps quotes and substitutions in one word", () => {
    const toks = lex(`echo "a b $(c "d e")" 'x y'`).filter((t) => t.kind === "word")
    expect(toks.map((t) => t.raw)).toEqual(["echo", `"a b $(c "d e")"`, "'x y'"])
  })

  test("reads a heredoc body as one token", () => {
    const toks = lex("cat <<'EOF' > f\nline 1\nEOF\necho done")
    expect(toks.find((t) => t.kind === "body")?.raw).toBe("line 1\nEOF")
    expect(toks.find((t) => t.kind === "heredoc")?.raw).toBe("<<'EOF'")
  })

  test("is lossless on unbalanced input", () => {
    for (const s of ["echo 'abc", 'a "b $(c', "x ${y", "((", "cat <<EOF\nno end", "a\\", ")))"]) {
      expect(join(s)).toBe(s)
    }
  })

  test("is lossless on the fixture", () => {
    for (const s of fixture as string[]) expect(join(s)).toBe(s)
  })
})

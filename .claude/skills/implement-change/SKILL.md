---
name: implement-change
description: How to build or fix something in this repo, test first. Use it for any new feature, endpoint, bug fix or behaviour change in apps/ or packages/, even a small one, before writing any code.
---

# Implement a change

The risk in this project is the edge case nobody tried, not the main path. So decide what "right" means before writing code, then try to break the result.

1. **Write down what done means.** List the behaviour, then the edge cases: missing, zero, `null`, very large, twice at once, cancelled halfway, and a dependency that is down. Ask if the requirement can be read two ways.
2. **Write the tests and watch them fail.** Check that each fails for the reason you expect. A test that passes before the code exists proves nothing.
   - Behaviour a caller sees: `tests/contract`, over HTTP only.
   - Logic such as limits, money or redaction: a `*.test.ts` file beside the code.
   - Fixing a bug: a test that reproduces it comes first.
3. **Write the smallest code that passes.** Check it against "Rules that are easy to break" in `CLAUDE.md`.
4. **Break it on purpose.** Run the edge cases from step 1 for real and read the output. Also undo the key line of your change and confirm that a test fails. If none does, a test is missing.
5. **Run `pnpm check`,** then update the README, the guide or `docs/decisions.md` if the change affects them.

When reporting, separate what you ran and saw from what you expect to be true.

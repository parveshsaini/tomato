import { expect, test } from "vitest";
import { ask, createTeam, expectOk, http, post } from "./client.ts";

test("the page about the API opens, with everything that it loads", async () => {
  const page = await http("/playground");
  await expectOk(page);
  const files = [...(await page.text()).matchAll(/(?:src|href)="(\/.+?)"/g)];
  expect(files.length).toBeGreaterThan(3);
  for (const [, path = ""] of files) await expectOk(await http(path));
});

test("every example of a chat request gets an answer", { timeout: 60_000 }, async () => {
  const { paths } = await (await http("/openapi.json")).json();
  const bodyOf = (path: string) => paths[path].post.requestBody.content["application/json"];
  const key = await createTeam();
  // One example uses the prompt from the examples about prompts.
  for (const step of ["versions", "promotions"]) {
    const { example } = bodyOf(`/api/prompts/{name}/${step}`);
    const path = `/api/prompts/support/${step}`;
    await expectOk(await post(path, example, { authorization: `Bearer ${key}` }));
  }

  const examples: { value: object }[] = Object.values(bodyOf("/v1/chat/completions").examples);
  expect(examples.length).toBeGreaterThan(3);
  const answers = await Promise.all(examples.map(({ value }) => ask(key, { ...value })));
  for (const { text, toolCalls } of answers) expect(text || toolCalls.length).toBeTruthy();
});

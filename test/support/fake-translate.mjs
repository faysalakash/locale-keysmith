// Preloaded into the CLI by test/cli.test.ts: answers Google Translate requests offline.
/* global process, Response */
import { appendFileSync, writeFileSync } from "node:fs";

globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(init.body);

  if (process.env.FAKE_TRANSLATE_LOG) {
    appendFileSync(process.env.FAKE_TRANSLATE_LOG, `${JSON.stringify(body.q)}\n`);
  }

  // Simulates someone saving a locale file while the request is outstanding.
  if (process.env.FAKE_TRANSLATE_EDIT) {
    const { path, content } = JSON.parse(process.env.FAKE_TRANSLATE_EDIT);
    writeFileSync(path, content);
  }

  const translations = body.q.map((text) => ({ translatedText: `${body.target}: ${text}` }));

  return new Response(JSON.stringify({ data: { translations } }), { status: 200 });
};

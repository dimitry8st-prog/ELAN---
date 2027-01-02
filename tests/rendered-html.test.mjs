import assert from "node:assert/strict";
import test from "node:test";

const developmentPreviewMeta =
  /<meta(?=[^>]*\bname=["']codex-preview["'])(?=[^>]*\bcontent=["']development["'])[^>]*>/i;

test("checks build metadata and safe pre-hydration form", async () => {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);

  const response = await worker.fetch(
    new Request("http://localhost/", {
      headers: { accept: "text/html" },
    }),
    {
      ASSETS: {
        fetch: async () => new Response("Not found", { status: 404 }),
      },
    },
    {
      waitUntil() {},
      passThroughOnException() {},
    },
  );

  assert.equal(response.status, 200);
  assert.match(
    response.headers.get("content-type") ?? "",
    /^text\/html\b/i,
  );
  const html = await response.text();
  if (process.env.SITE_PREVIEW === "1") assert.match(html, developmentPreviewMeta);
  else assert.doesNotMatch(html, developmentPreviewMeta);
  const form = html.match(/<form\b[^>]*>[\s\S]*?<\/form>/i)?.[0];
  assert.ok(form);
  assert.match(form, /method="post"/i);
  assert.match(form, /action="\/api\/requests"/);
  const controls = form.match(/<(?:input|textarea|button)\b[^>]*>/gi);
  assert.ok(controls.length >= 6);
  for (const control of controls) assert.match(control, /\bdisabled\b/);
});

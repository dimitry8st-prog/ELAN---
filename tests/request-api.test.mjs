import assert from "node:assert/strict";
import test from "node:test";

test("stores a valid consultation request", async () => {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: worker } = await import(workerUrl.href);
  let inserted;

  const response = await worker.fetch(
    new Request("http://localhost/api/requests", {
      method: "POST",
      headers: { origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({
        consent: true,
        name: "Тест MVP",
        contact: "test@example.invalid",
        question: "Проверка формы",
      }),
    }),
    {
      DB: {
        prepare(sql) {
          return {
            bind(...values) {
              inserted = { sql, values };
              return { run: async () => ({ success: true }) };
            },
          };
        },
      },
    },
    { waitUntil() {}, passThroughOnException() {} },
  );

  assert.equal(response.status, 201);
  assert.equal(inserted.values[0], "Тест MVP");
  assert.equal(inserted.values[1], "test@example.invalid");
  assert.match(inserted.sql, /INSERT INTO consultation_requests/);
});

test("rejects an incomplete consultation request", async () => {
  const workerUrl = new URL("../dist/server/index.js", import.meta.url);
  workerUrl.searchParams.set("test", `${process.pid}-${Date.now()}-invalid`);
  const { default: worker } = await import(workerUrl.href);

  const response = await worker.fetch(
    new Request("http://localhost/api/requests", {
      method: "POST",
      headers: { origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ consent: true, name: "А", contact: "" }),
    }),
    { DB: { prepare() { throw new Error("Database should not be called"); } } },
    { waitUntil() {}, passThroughOnException() {} },
  );

  assert.equal(response.status, 400);
});

test("rejects foreign origin, malformed JSON and missing or false consent before D1", async () => {
  const { default: worker } = await import("../dist/server/index.js");
  let calls = 0;
  const env = { DB: { prepare() { calls++; throw Error("unexpected DB call"); } } };
  const origin = "https://demo.invalid";
  const valid = { name: "Demo", contact: "demo@example.invalid" };
  for (const [site, body, status] of [
    ["https://other.invalid", JSON.stringify({ ...valid, consent: true }), 403],
    [origin, "{", 400],
    [origin, "null", 400],
    ...[undefined, false, "true", 1].map(consent => [origin, JSON.stringify({ ...valid, consent }), 400]),
  ]) {
    const result = await worker.fetch(new Request(origin + "/api/requests", {
      method: "POST", headers: { origin: site, "content-type": "application/json" }, body,
    }), env, {});
    assert.equal(result.status, status);
  }
  assert.equal(calls, 0);
});

test("no saved confirmation for honeypot or unsuccessful D1 write", async () => {
  const { default: worker } = await import("../dist/server/index.js");
  let writes = 0;
  const env = { DB: { prepare() { return { bind() { return {
    async run() { writes++; return { success: false }; },
  }; } }; } } };
  for (const [website, expected] of [["ignored", 200], ["", 503]]) {
    const response = await worker.fetch(new Request("https://demo.invalid/api/requests", {
      method: "POST", headers: { origin: "https://demo.invalid", "content-type": "application/json" },
      body: JSON.stringify({ website, name: "Synthetic", contact: "test@example.invalid", consent: true }),
    }), env, {});
    assert.equal(response.status, expected);
  }
  assert.equal(writes, 1);
});

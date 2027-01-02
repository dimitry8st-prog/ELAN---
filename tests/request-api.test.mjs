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
              return { run: async () => ({ success: true, meta: { changes: 1 } }) };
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

test("migration and atomic repeat guard on an isolated SQLite database", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const { readFileSync } = await import("node:fs");
  const { default: worker } = await import("../dist/server/index.js");
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(readFileSync(new URL("../drizzle/0000_sleepy_blade.sql", import.meta.url), "utf8"));
  db.exec(readFileSync(new URL("../drizzle/0001_request_window.sql", import.meta.url), "utf8"));
  const DB = { prepare(sql) {
    return { bind(...args) {
      const plan = db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args);
      assert.ok(plan.some(row => row.detail.includes("requests_created_at_idx")));
      return {
        run: () => ({ success: true, meta: db.prepare(sql).run(...args) }),
        first: () => db.prepare(sql).get(...args) ?? null,
      };
    } };
  } };
  const submit = (values = {}) => worker.fetch(new Request("https://demo.invalid/api/requests", {
    method: "POST", headers: { origin: "https://demo.invalid", "content-type": "application/json" },
    body: JSON.stringify({ consent: true, name: "Synthetic", contact: "demo@example.invalid", ...values }),
  }), { DB }, {});
  assert.equal((await submit({ name: "S".repeat(81) })).status, 400);
  assert.equal((await submit({ contact: "a".repeat(121) })).status, 400);
  assert.equal((await submit({ question: "b".repeat(1001) })).status, 400);
  assert.deepEqual((await Promise.all([submit(), submit()])).map(r => r.status).sort(), [201, 409]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM consultation_requests").get().n, 1);
  assert.equal((await submit({ question: "Different" })).status, 201);
  db.exec("UPDATE consultation_requests SET created_at = datetime('now', '-61 seconds')");
  assert.equal((await submit()).status, 201);
  assert.equal(db.prepare("SELECT count(*) AS n FROM consultation_requests").get().n, 3);

  const burst = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    submit({ contact: i % 2 ? "DEMO@example.invalid" : "demo@example.invalid", question: "Test " + i })));
  assert.equal(burst.filter(r => r.status === 201).length, 4);
  assert.equal(burst.filter(r => r.status === 429).length, 4);
  for (const r of burst.filter(r => r.status === 429)) assert.equal(r.headers.get("retry-after"), "60");
  assert.equal((await submit()).status, 409);
  assert.equal(db.prepare("SELECT count(*) AS n FROM consultation_requests").get().n, 7);
  assert.equal((await submit({ contact: "other@example.invalid" })).status, 201);
  db.exec("UPDATE consultation_requests SET created_at = datetime('now', '-61 seconds')");
  assert.equal((await submit({ question: "Test 7" })).status, 201);
});

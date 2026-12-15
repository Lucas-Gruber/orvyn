import { chromium, expect } from "./browser-tools.mjs";
import { accountSettings } from "./ui-helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { request, sessionCookie, base, Pool } from "./helpers.mjs";
const require = createRequire(
  new URL("../apps/api/package.json", import.meta.url),
);
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const {
  StreamableHTTPClientTransport,
} = require("@modelcontextprotocol/sdk/client/streamableHttp.js");

test("Streamable HTTP MCP checks scope, page permissions, stale versions and revocation", async (t) => {
  const account = async () =>
    sessionCookie(
      (
        await request("auth/register", {
          method: "POST",
          body: {
            email: randomUUID() + "@example.test",
            password: randomUUID(),
          },
        })
      ).response,
    );
  const owner = await account(),
    outsider = await account();
  const post = async (path, body, cookie = owner) =>
    (await request(path, { method: "POST", cookie, body })).data;
  const space = await post("spaces", { name: "MCP" });
  const endpoint = new URL("/api/v1/mcp", base);
  assert.equal(
    (await request("mcp", { method: "POST", cookie: owner, body: {} })).response
      .status,
    401,
  );
  async function connect(cookie, writable) {
    const grant = await post(
      "mcp/tokens",
      { name: "SDK test", writable },
      cookie,
    );
    assert.ok(grant.token);
    const client = new Client({ name: "test", version: "1" });
    t.after(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(endpoint, {
        requestInit: { headers: { Authorization: "Bearer " + grant.token } },
      }),
    );
    const call = (name, args = {}) =>
      client.callTool({ name, arguments: args });
    const run = async (name, args) => {
      const result = await call(name, args);
      assert.ok(!result.isError, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    return { client, call, run, grant };
  }
  const { run, grant, client, call } = await connect(owner, true);
  const spaceId = space.id;
  assert.ok((await run("list_spaces")).some((s) => s.id === spaceId));
  const page = await run("create_page", { spaceId, title: "Example" });
  const pageId = page.id;
  const change = {
    pageId,
    title: "Example",
    version: page.version,
    document: {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "Clipboard" }] },
      ],
    },
  };
  await run("update_page", change);
  assert.ok((await call("update_page", change)).isError);
  assert.ok(
    (await run("search_pages", { q: "Clipboard" })).results.some(
      (p) => p.id === pageId,
    ),
  );
  const database = await run("create_database", { spaceId, name: "Projects" });
  const databaseId = database.id;
  await run("update_database", {
    databaseId,
    title: "Items",
    titleVersion: database.titleVersion,
  });
  const record = await run("create_record", { databaseId, title: "Item" });
  const recordId = record.pageId;
  const { record: current } = await run("read_record", {
    databaseId,
    recordId,
  });
  const date = database.properties.find((p) => p.type === "Date");
  const changed = await run("update_record", {
    databaseId,
    recordId,
    version: current.version,
    values: { [date.id]: "2026-12-01" },
  });
  assert.equal(changed.values[date.id], "2026-12-01");
  const reader = await connect(owner, false);
  assert.equal((await reader.run("read_page", { pageId })).id, pageId);
  assert.ok(
    !(await reader.client.listTools()).tools.some(
      (tool) => tool.name === "create_page",
    ),
  );
  assert.ok(
    (await reader.call("create_page", { spaceId, title: "Denied" })).isError,
  );
  const other = await connect(outsider, true);
  assert.ok((await other.call("read_page", { pageId })).isError);
  assert.equal(
    (await other.run("search_pages", { q: "Clipboard" })).results.length,
    0,
  );
  const revoke = (cookie) =>
    request("mcp/tokens/" + grant.id, { method: "DELETE", cookie, body: {} });
  assert.equal((await revoke(outsider)).response.status, 404);
  assert.equal((await revoke(owner)).response.status, 200);
  await assert.rejects(client.listTools(), /Valid MCP token required/);
  const db = new Pool({ connectionString: process.env.DATABASE_URL });
  t.after(() => db.end());
  assert.equal(
    (
      await db.query("SELECT 1 FROM audit_events WHERE event=$1", [
        "mcp.call.create_page." + grant.id,
      ])
    ).rowCount,
    1,
  );
});

test("Chromium: manage read-only MCP tokens from account settings", async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const { response } = await request("auth/register", {
    method: "POST",
    body: { email: randomUUID() + "@example.test", password: randomUUID() },
  });
  await context.addCookies([
    {
      name: "orvyn_session",
      value: sessionCookie(response).split("=")[1],
      url: base,
      httpOnly: true,
    },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  await page.goto(base);
  await accountSettings(page);
  await page.getByLabel("Client name", { exact: true }).fill("My client");
  await page.getByRole("button", { name: "Create token" }).click();
  const secret = page.getByLabel(/Copy this bearer token/);
  await expect(secret).toBeVisible();
  assert.ok((await secret.inputValue()).startsWith("orvyn_"));
  await expect(page.getByText(/My client · Read only/)).toBeVisible();
  await page.getByRole("button", { name: "Revoke token" }).click();
  await expect(secret).toHaveCount(0);
  await expect(page.getByText(/My client · Read only/)).toHaveCount(0);
});

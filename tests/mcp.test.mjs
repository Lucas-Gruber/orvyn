import { chromium, expect } from "./browser-tools.mjs";
import { accountSettings } from "./ui-helpers.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID, createHash, randomBytes } from "node:crypto";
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
  await expect(
    page.getByRole("heading", { name: "Connect ChatGPT with OAuth" }),
  ).toBeVisible();
  await expect(page.getByLabel("MCP server URL")).toHaveValue(
    base + "/api/v1/mcp",
  );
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

test("ChatGPT OAuth discovery, sign-in, explicit scopes, PKCE, refresh rotation and revocation", async (t) => {
  const resource = base + "/api/v1/mcp";
  const challenge = await fetch(resource, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(challenge.status, 401);
  const metadataURL = challenge.headers
    .get("www-authenticate")
    .match(/resource_metadata="([^"]+)"/)[1];
  const protectedResource = await (await fetch(metadataURL)).json();
  assert.equal(protectedResource.resource, resource);
  assert.deepEqual(protectedResource.authorization_servers, [base]);
  const metadata = await (
    await fetch(base + "/.well-known/oauth-authorization-server")
  ).json();
  assert.equal(metadata.issuer, base);
  assert.deepEqual(metadata.code_challenge_methods_supported, ["S256"]);
  const redirect_uri = "https://chatgpt.com/connector_platform_oauth_redirect";
  const register = (redirect) =>
    fetch(metadata.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [redirect],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
      }),
    });
  assert.equal(
    (await register("https://chatgpt.com.example.org/callback")).status,
    400,
  );
  const { client_id } = await (await register(redirect_uri)).json();
  assert.ok(client_id);
  const verifier = randomBytes(32).toString("base64url");
  const params = {
    client_id,
    redirect_uri,
    resource,
    response_type: "code",
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    scope: "mcp:read mcp:write",
    state: randomUUID(),
  };
  const authorization = (changes = {}) =>
    metadata.authorization_endpoint +
    "?" +
    new URLSearchParams({ ...params, ...changes });
  for (const change of [
    { resource: base },
    { code_challenge_method: "plain" },
    { redirect_uri: "https://chatgpt.com/connector/oauth/other" },
  ]) {
    assert.equal(
      (await fetch(authorization(change), { redirect: "manual" })).status,
      400,
    );
  }
  const email = randomUUID() + "@example.test",
    password = randomUUID();
  const { response } = await request("auth/register", {
    method: "POST",
    body: { email, password },
  });
  const cookie = sessionCookie(response);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  await page.route("https://chatgpt.com/**", (route) =>
    route.fulfill({
      body: "Callback captured locally",
      contentType: "text/plain",
    }),
  );
  const begin = async (decision, login = false) => {
    await page.goto(authorization());
    if (login) {
      await page.getByLabel("Email", { exact: true }).fill(email);
      await page
        .getByLabel("Password · at least 12 characters", { exact: true })
        .fill(password);
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
    }
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(email);
    if (decision === "Allow read and write")
      await dialog.getByRole("checkbox").check();
    await dialog.getByRole("button", { name: decision, exact: true }).click();
    await page.waitForURL(redirect_uri + "?**");
    const query = new URL(page.url()).searchParams;
    assert.equal(query.get("state"), params.state);
    assert.equal(query.get("iss"), base);
    if (decision === "Deny") {
      assert.equal(query.get("error"), "access_denied");
      assert.ok(!query.has("code"));
      return;
    }
    assert.ok(query.get("code"));
    return {
      code: query.get("code"),
      client_id,
      redirect_uri,
      resource,
      code_verifier: verifier,
      grant_type: "authorization_code",
    };
  };
  const exchange = async (input) =>
    (
      await fetch(metadata.token_endpoint, {
        method: "POST",
        body: new URLSearchParams(input),
      })
    ).json();
  const refresh = (grant) =>
    exchange({
      grant_type: "refresh_token",
      client_id,
      resource,
      refresh_token: grant.refresh_token,
    });
  const tools = async (grant) => {
    const client = new Client({ name: "OAuth test", version: "1" });
    t.after(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL(resource), {
        requestInit: {
          headers: { Authorization: "Bearer " + grant.access_token },
        },
      }),
    );
    return (await client.listTools()).tools.map((tool) => tool.name);
  };
  const rejected = async (grant) => {
    const r = await fetch(resource, {
      method: "POST",
      headers: {
        authorization: "Bearer " + grant.access_token,
        "content-type": "application/json",
      },
      body: "{}",
    });
    assert.equal(r.status, 401);
  };
  await begin("Deny", true);
  const code = await begin("Allow read only");
  assert.equal(
    (await exchange({ ...code, code_verifier: "x".repeat(43) })).error,
    "invalid_grant",
  );
  assert.equal(
    (await exchange({ ...code, resource: base })).error,
    "invalid_target",
  );
  const read = await exchange(code);
  assert.equal(read.scope, "mcp:read");
  assert.equal((await exchange(code)).error, "invalid_grant");
  assert.ok(!(await tools(read)).includes("create_page"));
  const next = await refresh(read);
  assert.ok(next.refresh_token && next.refresh_token !== read.refresh_token);
  await rejected(read);
  assert.ok((await tools(next)).includes("read_page"));
  assert.equal((await refresh(read)).error, "invalid_grant");
  await rejected(next);
  const write = await exchange(await begin("Allow read and write"));
  assert.ok((await tools(write)).includes("create_page"));
  const list = await request("mcp/tokens", { cookie });
  assert.equal(list.data.tokens.length, 1);
  assert.equal(list.data.tokens[0].oauth, true);
  await request("mcp/tokens/" + list.data.tokens[0].id, {
    method: "DELETE",
    cookie,
    body: {},
  });
  await rejected(write);
  assert.equal((await refresh(write)).error, "invalid_grant");
  const last = await exchange(await begin("Allow read only"));
  assert.equal(
    (
      await fetch(metadata.revocation_endpoint, {
        method: "POST",
        body: new URLSearchParams({ client_id, token: last.refresh_token }),
      })
    ).status,
    200,
  );
  await rejected(last);
});

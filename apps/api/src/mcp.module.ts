import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  Module,
  Param,
  Post,
  Req,
  Res,
} from "@nestjs/common";
import { randomBytes } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { runtimeOrigin } from "@orvyn/shared/server";
import { audit, transaction, rateLimit } from "./auth/security.js";
import { db, fail, hash, mutation, text, user } from "./runtime.js";
import { pageAccess } from "./permissions/access.js";
import { workspaceSearch } from "./search.js";
import { PagesController as Pages } from "./pages.module.js";
import { DatabasesController as Databases } from "./databases.module.js";
import { SpacesController as Spaces } from "./spaces.module.js";

import { enabled, resource, McpOAuthController } from "./mcp-oauth.js";
const id = z.uuid(),
  version = z.number().int().positive(),
  title = z.string().min(1).max(300);
const values = z
  .record(z.string(), z.unknown())
  .describe(
    "Property UUIDs mapped to typed values. Use read_database for the schema.",
  );

function createServer(uid: string, tokenId: string, writable: boolean) {
  const server = new McpServer({ name: "orvyn", version: "1.0.0" });
  function tool<T extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: T,
    run: (args: z.infer<z.ZodObject<T>>) => Promise<unknown>,
    write = false,
  ) {
    if (write && !writable) return;
    server.registerTool(
      name,
      {
        description,
        inputSchema: z.strictObject(shape) as z.ZodObject,
        annotations: { readOnlyHint: !write },
      },
      async (args) => {
        try {
          await db.query(
            "INSERT INTO audit_events(actor_id,event) VALUES($1,$2)",
            [uid, `mcp.call.${name}.${tokenId}`],
          );
          const result = await run(args as z.infer<z.ZodObject<T>>);
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        } catch (error) {
          const message =
            error instanceof HttpException && error.getStatus() < 500
              ? error.message
              : "Operation failed";
          return { isError: true, content: [{ type: "text", text: message }] };
        }
      },
    );
  }
  tool("list_spaces", "List accessible spaces", {}, () =>
    Spaces.listSpaces(uid),
  );
  tool(
    "search_pages",
    "Search readable pages, databases and records. Pass cursor as after for the next page.",
    {
      q: z.string().max(200).optional(),
      spaceId: id.optional(),
      after: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    (args) => workspaceSearch(uid, args),
  );
  tool("read_page", "Read page content and version", { pageId: id }, (a) =>
    pageAccess(db, uid, a.pageId),
  );
  tool(
    "read_database",
    "Read database properties, views and titleVersion",
    { databaseId: id },
    (a) => Databases.metadata(uid, a.databaseId),
  );
  tool(
    "read_record",
    "Read record values and version",
    { databaseId: id, recordId: id },
    (a) => Databases.readRecord(uid, a.databaseId, a.recordId),
  );
  tool(
    "create_page",
    "Create an empty page",
    { spaceId: id, parentId: id.optional(), title },
    (a) => Pages.createPage(uid, a.spaceId, a),
    true,
  );
  tool(
    "update_page",
    "Replace a non-collaborative page with a complete Tiptap document using its current version",
    {
      pageId: id,
      version,
      title,
      document: z.object({
        type: z.literal("doc"),
        content: z.array(z.unknown()),
      }),
    },
    (a) => Pages.savePage(uid, a.pageId, a),
    true,
  );
  tool(
    "rename_page",
    "Rename any editable page or record with its title_version",
    { pageId: id, titleVersion: version, title },
    (a) => Pages.renamePage(uid, a.pageId, a),
    true,
  );
  tool(
    "create_database",
    "Create a database",
    {
      spaceId: id,
      parentId: id.optional(),
      name: z.string().min(1).max(120),
      includeDefaults: z.boolean().optional(),
    },
    (a) => Databases.createDatabase(uid, a.spaceId, a),
    true,
  );
  tool(
    "update_database",
    "Rename a database with its current titleVersion",
    { databaseId: id, titleVersion: version, title },
    async (a) => {
      await Databases.metadata(uid, a.databaseId);
      return Pages.renamePage(uid, a.databaseId, a);
    },
    true,
  );
  tool(
    "create_record",
    "Create a database record",
    {
      databaseId: id,
      title,
      values: values.optional(),
      visibility: z.enum(["space", "restricted"]).optional(),
    },
    ({ databaseId, ...body }) => Databases.createRecord(uid, databaseId, body),
    true,
  );
  tool(
    "update_record",
    "Patch properties using the record version from read_record",
    { databaseId: id, recordId: id, version, values },
    ({ databaseId, recordId, ...body }) =>
      Databases.updateRecord(uid, databaseId, recordId, body),
    true,
  );
  return server;
}

@Controller("api/v1/mcp")
class McpController {
  @Get("tokens")
  async list(@Req() req: any) {
    const uid = await user(req);
    const tokens = (
      await db.query(
        "SELECT id,name,writable,expires_at,client_id IS NOT NULL AS oauth FROM mcp_tokens WHERE user_id=$1 AND expires_at>now() ORDER BY expires_at DESC",
        [uid],
      )
    ).rows;
    return {
      enabled: enabled(),
      endpoint: resource(),
      tokens,
    };
  }
  @Post("tokens")
  async issue(@Req() req: any, @Body() body: any) {
    mutation(req);
    if (!enabled()) fail(404, "MCP disabled");
    const uid = await user(req),
      name = text(body?.name, 80),
      token = "orvyn_" + randomBytes(32).toString("hex");
    await rateLimit("mcp-issue:" + uid);
    return transaction(async (c) => {
      const {
        rows: [row],
      } = await c.query(
        "INSERT INTO mcp_tokens(user_id,name,writable,token_hash) VALUES($1,$2,$3,$4) RETURNING id,expires_at",
        [uid, name, body.writable === true, hash(token)],
      );
      await audit(c, uid, "mcp.issued." + row.id);
      return { ...row, token };
    });
  }
  @Delete("tokens/:id")
  async revoke(@Req() req: any, @Param("id") tokenId: string) {
    mutation(req);
    const uid = await user(req);
    return transaction(async (c) => {
      const removed = await c.query(
        "DELETE FROM mcp_tokens WHERE id::text=$1 AND user_id=$2",
        [tokenId, uid],
      );
      if (!removed.rowCount) fail(404, "Token not found");
      await audit(c, uid, "mcp.revoked." + tokenId);
      return { revoked: true };
    });
  }
  @Get()
  stream(@Res() res: any) {
    res.setHeader("Allow", "POST");
    res.status(405).end();
  }
  @Post()
  async handle(@Req() req: any, @Res() res: any) {
    if (!enabled()) fail(404, "MCP disabled");
    if (
      req.headers.origin !== undefined &&
      req.headers.origin !== runtimeOrigin(process.env)
    )
      fail(403, "Invalid origin");
    const token = /^Bearer (orvyn_[a-f0-9]{64})$/.exec(
      req.headers.authorization || "",
    )?.[1];
    const grant =
      token &&
      (
        await db.query(
          "SELECT id,user_id,writable FROM mcp_tokens WHERE token_hash=$1 AND expires_at>now() AND (client_id IS NULL OR (resource=$2 AND access_expires_at>now()))",
          [hash(token), resource()],
        )
      ).rows[0];
    if (!grant) {
      res.setHeader(
        "WWW-Authenticate",
        `Bearer resource_metadata="${runtimeOrigin(process.env)}/.well-known/oauth-protected-resource/api/v1/mcp", scope="mcp:read mcp:write"`,
      );
      return fail(401, "Valid MCP token required");
    }
    const server = createServer(grant.user_id, grant.id, grant.writable);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.once("close", () => void server.close());
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }
}
@Module({ controllers: [McpController, McpOAuthController] })
export class McpModule {}

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Post,
  Query,
  Req,
  Res,
} from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { db, fail, hash, mutation, user } from "./runtime.js";
import {
  audit,
  cookie,
  origin,
  rateLimit,
  transaction,
} from "./auth/security.js";

export const enabled = () => process.env.ORVYN_MCP_ENABLED === "true";
export const resource = () => origin() + "/api/v1/mcp";
const scopes = ["mcp:read", "mcp:write"];
const prefix = "api/v1/mcp/oauth";
const secret = () => randomBytes(32).toString("base64url");
const methods = ["none"];
function checkEnabled() {
  if (!enabled()) fail(404, "MCP disabled");
}
function oauthError(error: string, status = 400): never {
  throw new HttpException({ error }, status);
}
const callback = z
  .string()
  .regex(
    /^https:\/\/chatgpt\.com\/(?:connector_platform_oauth_redirect|connector\/oauth\/[a-zA-Z0-9_-]{1,256})$/,
  );
const registration = z.object({
  redirect_uris: z.array(callback).min(1).max(5),
  token_endpoint_auth_method: z.literal("none").default("none"),
  grant_types: z
    .array(z.enum(["authorization_code", "refresh_token"]))
    .optional(),
  response_types: z.array(z.literal("code")).optional(),
});
const authorization = z.object({
  response_type: z.literal("code"),
  client_id: z.uuid(),
  redirect_uri: callback,
  state: z.string().min(1).max(2048),
  code_challenge_method: z.literal("S256"),
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  resource: z.string(),
  scope: z.string().max(128).default("mcp:read"),
});
function browserHash(req: any) {
  const value = /(?:^|;\s*)orvyn_mcp_flow=([\w-]{43})(?:;|$)/.exec(
    req.headers.cookie || "",
  )?.[1];
  return hash(value || fail(400, "Restart the connection from ChatGPT."));
}
function form(req: any, body: unknown) {
  if (
    !req.is("application/x-www-form-urlencoded") ||
    !body ||
    typeof body !== "object" ||
    Object.values(body).some((v) => typeof v !== "string")
  )
    oauthError("invalid_request");
  const input = body as Record<string, string>;
  if (
    !z.uuid().safeParse(input.client_id).success ||
    req.headers.authorization ||
    input.client_secret
  )
    oauthError("invalid_client", 401);
  return input;
}
@Controller()
export class McpOAuthController {
  @Get([
    ".well-known/oauth-protected-resource/api/v1/mcp",
    ".well-known/oauth-protected-resource",
  ])
  protectedMetadata() {
    checkEnabled();
    return {
      resource: resource(),
      authorization_servers: [origin()],
      scopes_supported: scopes,
      bearer_methods_supported: ["header"],
    };
  }
  @Get(".well-known/oauth-authorization-server")
  metadata() {
    checkEnabled();
    const base = origin() + "/" + prefix;
    return {
      issuer: origin(),
      authorization_endpoint: base + "/authorize",
      token_endpoint: base + "/token",
      registration_endpoint: base + "/register",
      revocation_endpoint: base + "/revoke",
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: scopes,
      token_endpoint_auth_methods_supported: methods,
      revocation_endpoint_auth_methods_supported: methods,
      authorization_response_iss_parameter_supported: true,
    };
  }
  @Post(prefix + "/register")
  async register(@Req() req: any, @Body() body: unknown) {
    checkEnabled();
    await rateLimit("mcp-register:" + req.ip, 120);
    const data = registration.safeParse(body);
    if (!data.success || !req.is("application/json"))
      oauthError("invalid_client_metadata");
    const client = (
      await db.query(
        "INSERT INTO mcp_clients(redirects) VALUES($1) RETURNING id",
        [data.data.redirect_uris],
      )
    ).rows[0];
    return {
      client_id: client.id,
      client_name: "ChatGPT",
      redirect_uris: data.data.redirect_uris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: scopes.join(" "),
    };
  }
  @Get(prefix + "/authorize")
  async authorize(@Req() req: any, @Query() query: unknown, @Res() res: any) {
    checkEnabled();
    await rateLimit("mcp-authorize:" + req.ip, 300);
    const data = authorization.safeParse(query);
    if (!data.success || data.data.state.includes("\0"))
      oauthError("invalid_request");
    const a = data.data;
    if (a.resource !== resource()) oauthError("invalid_target");
    const requested = a.scope.split(" ").filter(Boolean);
    if (
      !requested.includes("mcp:read") ||
      requested.some((s) => !scopes.includes(s))
    )
      oauthError("invalid_scope");
    const nonce = secret();
    const flow = (
      await db.query(
        `INSERT INTO mcp_authorizations(browser_hash,client_id,redirect_uri,state,challenge,writable,resource)
 SELECT $1,id,$3,$4,$5,$6,$7 FROM mcp_clients WHERE id=$2 AND $3=ANY(redirects) RETURNING id`,
        [
          hash(nonce),
          a.client_id,
          a.redirect_uri,
          a.state,
          a.code_challenge,
          requested.includes("mcp:write"),
          a.resource,
        ],
      )
    ).rows[0];
    if (!flow) oauthError("invalid_request");
    res.setHeader("Set-Cookie", cookie("orvyn_mcp_flow", nonce, 600));
    res.setHeader("Referrer-Policy", "no-referrer");
    res.redirect(303, origin() + "/?mcp=" + flow.id);
  }
  @Post(prefix + "/consent")
  @HttpCode(200)
  async consent(@Req() req: any, @Body() body: any) {
    checkEnabled();
    mutation(req);
    const uid = await user(req);
    if (!z.uuid().safeParse(body?.id).success) oauthError("invalid_request");
    return transaction(async (c) => {
      const a = (
        await c.query(
          "SELECT * FROM mcp_authorizations WHERE id=$1 AND browser_hash=$2 AND user_id IS NULL AND expires_at>now() FOR UPDATE",
          [body.id, browserHash(req)],
        )
      ).rows[0];
      if (!a || body.userId !== uid)
        fail(400, "Restart the connection from ChatGPT.");
      if (body.decision === undefined) return { writable: a.writable };
      const url = new URL(a.redirect_uri);
      url.searchParams.set("state", a.state);
      url.searchParams.set("iss", origin());
      if (body.decision === "deny") {
        await c.query("DELETE FROM mcp_authorizations WHERE id=$1", [a.id]);
        url.searchParams.set("error", "access_denied");
      } else {
        if (body.decision !== "allow" || (body.writable && !a.writable))
          oauthError("invalid_scope");
        const code = secret();
        await c.query(
          "UPDATE mcp_authorizations SET code_hash=$1,user_id=$2,writable=$3,expires_at=now()+interval '90 seconds' WHERE id=$4",
          [hash(code), uid, body.writable === true, a.id],
        );
        url.searchParams.set("code", code);
      }
      return { redirect: url.href };
    });
  }
  @Post(prefix + "/token")
  @HttpCode(200)
  async exchange(@Req() req: any, @Body() body: unknown) {
    checkEnabled();
    const input = form(req, body);
    if (input.resource !== undefined && input.resource !== resource())
      oauthError("invalid_target");
    const access = "orvyn_" + randomBytes(32).toString("hex"),
      refresh = "orvyn_refresh_" + secret();
    const grant = await transaction(async (c) => {
      if (input.grant_type === "authorization_code") {
        if (
          !input.code ||
          !/^[A-Za-z0-9._~-]{43,128}$/.test(input.code_verifier || "")
        )
          oauthError("invalid_grant");
        const challenge = createHash("sha256")
          .update(input.code_verifier)
          .digest("base64url");
        const a = (
          await c.query(
            `DELETE FROM mcp_authorizations WHERE code_hash=$1 AND client_id=$2 AND redirect_uri=$3 AND challenge=$4 AND resource=$5 AND expires_at>now() RETURNING *`,
            [
              hash(input.code),
              input.client_id,
              input.redirect_uri,
              challenge,
              resource(),
            ],
          )
        ).rows[0];
        if (!a) oauthError("invalid_grant");
        const row = (
          await c.query(
            `INSERT INTO mcp_tokens(user_id,name,writable,token_hash,client_id,resource,access_expires_at,refresh_hash)
 VALUES($1,'ChatGPT (OAuth)',$2,$3,$4,$5,now()+interval '1 hour',$6) RETURNING id,writable`,
            [
              a.user_id,
              a.writable,
              hash(access),
              a.client_id,
              resource(),
              hash(refresh),
            ],
          )
        ).rows[0];
        await audit(c, a.user_id, "mcp.oauth.issued." + row.id);
        return row;
      }
      if (input.grant_type !== "refresh_token")
        oauthError("unsupported_grant_type");
      if (!input.refresh_token) oauthError("invalid_grant");
      const digest = hash(input.refresh_token);
      const row = (
        await c.query(
          `SELECT * FROM mcp_tokens WHERE client_id=$1 AND refresh_hash=$2 AND resource=$3 AND expires_at>now() FOR UPDATE`,
          [input.client_id, digest, resource()],
        )
      ).rows[0];
      if (!row) {
        // Commit revocation before returning invalid_grant on refresh token reuse.
        const lost = (
          await c.query(
            "DELETE FROM mcp_tokens WHERE client_id=$1 AND id=(SELECT token_id FROM mcp_used_refresh WHERE digest=$2) RETURNING id,user_id",
            [input.client_id, digest],
          )
        ).rows[0];
        if (lost) await audit(c, lost.user_id, "mcp.oauth.replay." + lost.id);
        return null;
      }
      if (
        input.scope &&
        input.scope !== (row.writable ? scopes.join(" ") : scopes[0])
      )
        oauthError("invalid_scope");
      await c.query("INSERT INTO mcp_used_refresh VALUES($1,$2)", [
        digest,
        row.id,
      ]);
      await c.query(
        "UPDATE mcp_tokens SET token_hash=$1,access_expires_at=LEAST(expires_at,now()+interval '1 hour'),refresh_hash=$2 WHERE id=$3",
        [hash(access), hash(refresh), row.id],
      );
      return row;
    });
    if (!grant) oauthError("invalid_grant");
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: grant.expires_at
        ? Math.min(
            3600,
            Math.max(
              0,
              Math.floor((grant.expires_at.getTime() - Date.now()) / 1000),
            ),
          )
        : 3600,
      refresh_token: refresh,
      scope: grant.writable ? scopes.join(" ") : scopes[0],
    };
  }
  @Post(prefix + "/revoke")
  @HttpCode(200)
  async revoke(@Req() req: any, @Body() body: unknown) {
    const input = form(req, body);
    if (!input.token) oauthError("invalid_request");
    await transaction(async (c) => {
      const row = (
        await c.query(
          "DELETE FROM mcp_tokens WHERE client_id=$1 AND (refresh_hash=$2 OR token_hash=$2) RETURNING user_id,id",
          [input.client_id, hash(input.token)],
        )
      ).rows[0];
      if (row) await audit(c, row.user_id, "mcp.revoked." + row.id);
    });
    return {};
  }
}

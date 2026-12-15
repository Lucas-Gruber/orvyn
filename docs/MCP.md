# Connect an MCP client to Orvyn

Enable the API with `ORVYN_MCP_ENABLED=true` and restart the API replicas. In Helm set `api.mcpEnabled=true` or select **Enable MCP integrations** in Rancher. The default is off. Apply migrations through 51. Set ORVYN_ORIGIN to the exact public HTTPS origin. Forward Authorization, Accept and WWW-Authenticate headers, the /api routes and both /.well-known endpoints through the web service.

## ChatGPT with OAuth

1. Open **Account & security → MCP integrations** in Orvyn and copy the server URL.
2. In ChatGPT settings, open **Apps**, enable developer mode if required and add a custom MCP server. Choose **OAuth** and dynamic client registration (DCR). Leave the client ID and secret empty.
3. Start the connection in ChatGPT, sign in to Orvyn, verify the displayed account and choose read-only or explicitly enable requested write access. Deny unexpected requests.
4. Ask ChatGPT to list your spaces. To disconnect, choose **Revoke connection** in Orvyn. Refresh tokens rotate on use. Reusing an old refresh token revokes the grant. Access tokens last up to one hour and the connection expires after 30 days.

The API advertises RFC 9728 metadata at `/.well-known/oauth-protected-resource/api/v1/mcp` and RFC 8414 metadata at `/.well-known/oauth-authorization-server`. The client uses public authorization code flow with S256 PKCE, an exact MCP resource URI, issuer identification and scopes `mcp:read` and optionally `mcp:write`. Registration accepts only the [documented ChatGPT callbacks](https://developers.openai.com/apps-sdk/build/auth/) on chatgpt.com. Both successful and denied callbacks include the issuer and original state. A browser-bound authorization request expires after ten minutes and a code after 90 seconds.

## Manual bearer tokens

1. Open **Account & security → MCP integrations**, name your client and create a token. Leave write access unchecked for search and reading. Copy the token once into the client's secret store.
2. Choose **Streamable HTTP** and enter the URL shown in settings, for example `https://orvyn.example.org/api/v1/mcp`. Configure HTTP bearer authentication. Use HTTPS outside local development. The client must support a manually supplied token. The endpoint accepts stateless JSON responses over POST. Pass through Authorization and Accept headers at the proxy. If the client sends Origin it must match ORVYN_ORIGIN.
3. Connect and try `list_spaces` followed by `search_pages`. Use the returned IDs with `read_page`, `read_database` or `read_record`.

For Codex, store the token in the environment variable `ORVYN_MCP_TOKEN` and add this entry to your config.toml, substituting your host.

```toml
[mcp_servers.orvyn]
url = "https://orvyn.example.org/api/v1/mcp"
bearer_token_env_var = "ORVYN_MCP_TOKEN"
```

## Editing

- Create an empty page with `create_page`. For `update_page`, supply its current version, title and full Tiptap document. Once collaboration owns the document, body replacement is rejected to protect live edits. Use `rename_page` with the current title_version to change its title.
- Use `create_database` and `update_database` to create and rename databases. Read the database for titleVersion and property UUIDs.
- Use `create_record` and `update_record` for record creation and typed property patches. Read the latest record version first. After a conflict, read again and reconcile before retrying.

## Access and revocation

A token covers all resources accessible to its owner. Each operation checks current user permissions. Write access allows creation and editing where the owner already has those rights. Browser sessions manage tokens via GET and POST on `/api/v1/mcp/tokens` and DELETE on `/api/v1/mcp/tokens/:id`. Bearer tokens work only at the MCP endpoint.

Tokens expire after 30 days. Revoke a token in account settings to stop subsequent requests. A password reset revokes all MCP tokens. Disabling the feature suspends access and creation while leaving revocation available. Re-enabling it restores unexpired grants that have not been revoked. Only a token hash is stored. Audit events record issuance, revocation and tool attempts by user and token ID without arguments or results.

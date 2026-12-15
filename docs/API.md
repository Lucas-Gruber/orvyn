# API v1

API routes use /api/v1 except for OAuth discovery under /.well-known/. The [MCP endpoint](MCP.md) accepts manual and OAuth bearer tokens. OAuth registration uses JSON, authorization redirects to Orvyn, and token exchange and revocation accept form-encoded requests. Browser authentication uses the orvyn_session cookie. Mutating browser routes require Origin equal to ORVYN_ORIGIN and JSON unless a multipart upload is documented. Errors include a message and HTTP status. OpenAPI generation is not implemented yet.

| Method | Route             | Body / result                                                    |
| ------ | ----------------- | ---------------------------------------------------------------- |
| GET    | /health           | Database-backed health                                           |
| POST   | /auth/register    | email, password (12–256 characters); creates account and session |
| POST   | /auth/login       | email, password; new session                                     |
| POST   | /auth/logout      | {}; invalidates current session                                  |
| GET    | /spaces           | Owner's id/name list                                             |
| POST   | /spaces           | name; private owner-only space                                   |
| GET    | /spaces/:id/pages | Owner-authorized page list                                       |
| POST   | /spaces/:id/pages | title; creates paragraph document                                |
| PUT    | /pages/:id        | title, document, version; updates and increments version         |

Inaccessible resources return 404; stale writes return 409. Team permissions and explicit public snapshot links are documented below and in PERMISSIONS.md/PUBLICATIONS.md.

Additional authenticated routes:

| Method     | Route                        | Operation                                                                       |
| ---------- | ---------------------------- | ------------------------------------------------------------------------------- |
| GET        | /auth/me                     | Current account, email verification and admin flag                              |
| GET        | /auth/options                | Public, uncached local registration policy; no credentials or internal settings |
| GET        | /auth/sessions               | Current user's active session metadata                                          |
| DELETE     | /auth/sessions/:id           | Revoke an owned session                                                         |
| POST       | /auth/logout-all             | Revoke every owned session                                                      |
| POST       | /auth/request-verification   | Queue verification email                                                        |
| POST       | /auth/verify-email           | Consume token                                                                   |
| POST       | /auth/request-password-reset | Queue reset email, generic response                                             |
| POST       | /auth/reset-password         | Consume token and new password; revoke sessions                                 |
| GET        | /oidc/providers              | Enabled provider display names                                                  |
| POST       | /oidc/:id/start              | Browser-bound PKCE authorization URL                                            |
| GET        | /oidc/:id/callback           | Verify authorization response and issue session                                 |
| GET/POST   | /admin/oidc/providers        | Administrator configuration                                                     |
| PUT        | /admin/oidc/providers/:id    | Update settings/secret/enablement                                               |
| GET        | /spaces/:id/team-preview     | Owner-only privacy preview                                                      |
| POST       | /spaces/:id/convert-to-team  | Confirm current preview version                                                 |
| GET        | /spaces/:id/members          | Owner/admin member management                                                   |
| POST       | /spaces/:id/invitations      | Email a role-scoped invitation                                                  |
| POST       | /spaces/invitations/accept   | Accept with matching verified identity                                          |
| PUT/DELETE | /spaces/:id/members/:member  | Change role or revoke membership                                                |
| GET        | /pages/:id                   | Authorized page                                                                 |
| GET/PUT    | /pages/:id/permissions       | Inherited restrictions and explicit grants                                      |
| POST       | /pages/:id/move              | Move within a space, preserving previous audience                               |
| DELETE     | /pages/:id                   | Soft delete; confirm=true for a hierarchy                                       |
| GET        | /spaces/:id/trash            | Authorized deleted roots                                                        |
| POST       | /pages/:id/restore           | Restore an accessible deleted page                                              |
| GET        | /pages/:id/history           | Authorized content revision metadata                                            |
| GET        | /pages/:id/history/:version  | Authorized saved revision                                                       |

Page creation accepts parentId. Page listing accepts q, after and limit (1–200) and exposes X-Next-Cursor when more records exist. Direct inaccessible resources return 404; stale versions return 409. See docs/PERMISSIONS.md for inheritance and conversion semantics.

Markdown import: `POST /spaces/:space/imports/markdown/preview` accepts `{filename,markdown,title?,titleFromHeading?,parentId?}` and returns a signed review. `POST /spaces/:space/imports/markdown` accepts `{requestId,previewToken,input}` and atomically creates one page with recoverable retries. Both require current editor access and exact Origin. Multipart requests carry a bounded UTF-8 file and JSON settings (preview metadata, or confirmation request/token/input metadata); the browser uses this transport for files/pasted text up to 96 KB. Authorization precedes file parsing. Small JSON requests remain compatible. See MARKDOWN_IMPORT.md for limits, conversion rules and destination policy binding.

Markdown export: authenticated `GET /pages/:id/export/markdown?includePeopleNames=false` returns reviewed file contents, filename, conversion notes and a digest. `GET /pages/:id/export.md` returns the current protected Markdown attachment; an optional `review=<digest>` requires exact reviewed output after current source/reference checks. Names are opt-in. See MARKDOWN_EXPORT.md for scope, limits and conversion rules.

Hierarchy ZIP export: `GET /pages/:id/export/tree` lists readable document/folder candidates. JSON `POST /pages/:id/export/bundle/preview` reviews explicit `{pageIds,includeAttachments?,includePeopleNames?}`. `POST /pages/:id/export/bundle` adds required `review:<digest>` and returns a checked ZIP with relative page/heading links and optional embedded attachment copies. Names/copies default to false for API clients. Limits: 100 pages, 100 files, 32 MiB uncompressed; source and independent attachment access are checked again after storage reads. See MARKDOWN_BUNDLES.md.

PATCH /pages/:id/title accepts title and titleVersion. REST content updates normalize legacy paragraph input but reject replacements once editor_documents contains a CRDT for the page. Use the authenticated collaboration service for subsequent content changes.

File routes: GET /files/limits; GET/POST /pages/:id/files (POST is authenticated multipart/form-data with one file field, Origin required); GET /files/:id/download; GET /files/:id/preview for detected raster images; DELETE /files/:id with JSON body. All file resources inherit page permissions.

Database routes: GET/POST /spaces/:id/databases; GET /databases/:id; POST /databases/:id/properties; PATCH /databases/:id/properties/:property (name, schemaVersion); POST /databases/:id/views; PATCH /databases/:id/views/:view (version plus view settings); POST /databases/:id/query (200, typed filters/sorts/search/pagination); POST /databases/:id/records (title, values, optional visibility); PATCH /databases/:id/records/:record (version, partial values). Opening/editing record documents uses the ordinary page APIs. GET /spaces/:id/directory provides a member-scoped identity directory for account selectors.

Scalar type history (current space owner): `GET /databases/:id/properties/:property/type-history/page?after=<change UUID>` returns `{changes,nextCursor,propertyType}` in batches of 20. The cursor must belong to this field and uses PostgreSQL's exact timestamp/ID order. The legacy `/type-history` route retains its latest-20 array response. See PROPERTY_CONVERSION.md for signed conversion/restore previews and current-data confirmation.

Database transfer routes (all authenticated):

- `POST /api/v1/databases/:id/import/csv/preview`: exact Origin, write access, multipart `file` and optional JSON `settings` (`mapping`, `allowNewOptions`). Returns headers, first 20 raw rows, mapping, proposed properties/options, validation errors and an actor-bound token if valid.
- `POST /api/v1/databases/:id/import/csv/confirm`: same multipart file and JSON `settings: {token}`; atomic creation, schema conflict 409, idempotent retry 200.
- `GET /api/v1/databases/:id/export.csv`: authorized attachment download; optional `viewId`, `spreadsheetSafe=true` default.
- `GET /api/v1/databases/:id/export.json`: exact typed values, schema/views/documents and attachment metadata; optional `viewId`.

Person values are UUID arrays (up to 50); new references require current space membership. Files values are UUID arrays (up to 50) of ready attachments on the same record. Empty arrays clear a field. Neither assignment grants access. Queries and exports return sanitized file references and file choices only for projected Files properties. Person/Files support exact sets, contains and empty filters; list sorting is rejected. CSV Person cells accept member email/UUID lists; CSV Files columns must be skipped.

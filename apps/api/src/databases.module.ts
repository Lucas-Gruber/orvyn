import {
  databaseFingerprint,
  relationWatchProperties,
  formulaType,
  FormulaError,
  rollupInput,
} from "@orvyn/shared";
import { formulaConfig } from "./databases/formula.js";
import { rollupConfig } from "./databases/rollup.js";
import {
  optionChanges,
  updateOptions,
  validatePropertySet,
  cleanViews,
} from "./databases/properties.js";
import { checkRelationTarget, checkRelations } from "./databases/relations.js";
import {
  Module,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Req,
  Body,
  Param,
  HttpCode,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import {
  reciprocalContexts,
  createReciprocalProperty,
  prepareReciprocalLinks,
  applyReciprocalLinks,
  disconnectReciprocalProperty,
} from "./databases/reciprocal.js";
import {
  z,
  propertyInput,
  viewInput,
  queryInput,
  type QueryInput,
  type Property,
  type ViewConfig,
  orderedViewProperties,
  rollupDependencyState,
} from "@orvyn/shared";
import { db, fail, text, mutation, user } from "./runtime.js";
import { transaction, audit, readSnapshot } from "./auth/security.js";
import {
  spaceAccess,
  pageAccess,
  newPageParent,
} from "./permissions/access.js";
import {
  database,
  parse,
  propertyConfig,
  propertyOptions,
  valuesFor,
  checkPeople,
  checkFiles,
  checkedView,
  querySql,
  recordDTO,
  recordSnapshot,
  recordSnapshotRow,
} from "./databases/model.js";
const recordInput = z
  .object({
    title: z.string().trim().min(1).max(300),
    values: z.record(z.string(), z.json()).default({}),
    visibility: z.enum(["space", "restricted"]).default("space"),
  })
  .strict();
const patchInput = z
  .object({
    version: z.number().int().positive(),
    values: z.record(z.string(), z.json()),
  })
  .strict();
const emptyConfig: ViewConfig = {
  filters: [],
  sorts: [],
  visibleProperties: [],
  groupBy: null,
  dateProperty: null,
};
@Controller("api/v1")
export class DatabasesController {
  @Get("spaces/:id/databases") async list(
    @Req() req: any,
    @Param("id") id: string,
  ) {
    const uid = await user(req);
    return (
      await db.query(
        "SELECT p.id,p.title FROM databases d JOIN pages p ON p.id=d.page_id WHERE p.space_id::text=$1 AND orvyn_page_role(p.id,$2)>=10 ORDER BY p.title LIMIT 200",
        [id, uid],
      )
    ).rows;
  }
  @Post("spaces/:id/databases") async create(
    @Req() req: any,
    @Param("id") id: string,
    @Body() body: any,
  ) {
    mutation(req);
    return DatabasesController.createDatabase(await user(req), id, body);
  }
  static async createDatabase(uid: string, id: string, body: any) {
    const name = text(body?.name, 120);
    return transaction(async (c) => {
      const s = await spaceAccess(c, uid, id, 30, true),
        parent = await newPageParent(
          c,
          uid,
          s.id,
          body.parentId,
          1,
          "database",
        );
      const p = (
        await c.query(
          "INSERT INTO pages(space_id,title,parent_id,kind,created_by,last_edited_by) VALUES($1,$2,$3,'database',$4,$4) RETURNING *",
          [s.id, name, parent, uid],
        )
      ).rows[0];
      await c.query("INSERT INTO databases(page_id) VALUES($1)", [p.id]);
      const titleId = randomUUID(),
        statusId = randomUUID(),
        dateId = randomUUID();
      await c.query(
        "INSERT INTO database_properties(id,database_id,name,type,position) VALUES($1,$2,'Name','Title',0)",
        [titleId, p.id],
      );
      const defaults = body?.includeDefaults !== false;
      if (defaults) {
        await c.query(
          "INSERT INTO database_properties(id,database_id,name,type,config,position) VALUES($1,$2,'Status','Status',$3,1),($4,$2,'Date','Date','{}',2)",
          [
            statusId,
            p.id,
            propertyOptions(["To do", "In progress", "Done"]),
            dateId,
          ],
        );
      }
      const types = defaults
        ? ["Table", "Board", "List", "Calendar", "Gallery"]
        : ["Table", "List", "Gallery"];
      for (const [position, type] of types.entries())
        await c.query(
          "INSERT INTO database_views(database_id,name,type,config,position) VALUES($1,$2,$2,$3,$4)",
          [
            p.id,
            type,
            {
              ...emptyConfig,
              groupBy: type === "Board" ? statusId : null,
              dateProperty: type === "Calendar" ? dateId : null,
            },
            position,
          ],
        );
      await c.query(
        "INSERT INTO page_revisions(page_id,version,title,document,author_id) VALUES($1,$2,$3,$4,$5)",
        [p.id, p.version, p.title, p.document, uid],
      );
      await audit(c, uid, "database.created", { pageId: p.id });
      return { page: p, ...(await this.metadata(uid, p.id, c)) };
    });
  }
  static async metadata(uid: string, id: string, c: any = db) {
    const context = await database(c, uid, id);
    return {
      id: context.page.id,
      title: context.page.title,
      titleVersion: context.page.title_version,
      appearance: {
        icon: context.page.icon,
        cover_preset: context.page.cover_preset,
        cover_file_id: context.page.cover_file_id,
        appearance_version: context.page.appearance_version,
      },
      spaceId: context.page.space_id,
      pageVersion: context.page.version,
      accessRank: context.page.access_rank,
      schemaVersion: context.schemaVersion,
      properties: context.properties,
      views: context.views,
    };
  }
  @Get("databases/:id") async get(@Req() req: any, @Param("id") id: string) {
    return DatabasesController.metadata(await user(req), id);
  }
  @Post("databases/:id/properties") async addProperty(
    @Req() req: any,
    @Param("id") id: string,
    @Body() body: any,
  ) {
    mutation(req);
    const uid = await user(req),
      input = parse<z.infer<typeof propertyInput>>(propertyInput, body);
    return transaction(async (c) => {
      const paired =
        input.type === "Relation" && input.reciprocalName !== undefined;
      if (paired && !input.relationDatabaseId)
        fail(400, "Choose a database for the relation property");
      const contexts = paired
        ? await reciprocalContexts(c, uid, id, input.relationDatabaseId!)
        : null;
      const context =
        contexts?.source || (await database(c, uid, id, 30, true));
      const config = propertyConfig(input, context.properties);
      if (contexts)
        return createReciprocalProperty(
          c,
          uid,
          contexts.source,
          contexts.target,
          input.name,
          input.reciprocalName!,
        );
      if (input.type === "Rollup")
        await rollupConfig(c, uid, context.properties, input.rollup!);
      if (input.type === "Relation")
        await checkRelationTarget(c, uid, input.relationDatabaseId!);
      if (context.properties.length >= 50)
        fail(400, "A database supports up to 50 active properties");
      const position =
        Math.max(...context.properties.map((p) => p.position), -1) + 1;
      const r = await c.query(
        "INSERT INTO database_properties(database_id,name,type,config,position) VALUES($1,$2,$3,$4,$5) RETURNING id,name,type,config,position",
        [context.page.id, input.name, input.type, config, position],
      );
      await audit(c, uid, "database.property_created", {
        pageId: context.page.id,
      });
      return r.rows[0];
    });
  }
  @Patch("databases/:id/properties/:property") async renameProperty(
    @Req() req: any,
    @Param("id") id: string,
    @Param("property") property: string,
    @Body() body: any,
  ) {
    mutation(req);
    const uid = await user(req),
      schema = z
        .object({
          name: z.string().trim().min(1).max(80),
          schemaVersion: z.number().int().positive(),
          formula: z.string().trim().min(1).max(2000).optional(),
          rollup: rollupInput.optional(),
          options: optionChanges.optional(),
          confirmOptionRemoval: z.boolean().optional(),
        })
        .strict(),
      input = parse<z.infer<typeof schema>>(schema, body);
    return transaction(async (c) => {
      const context = await database(c, uid, id, 30, true);
      if (context.schemaVersion !== input.schemaVersion)
        fail(409, "Database schema changed; reload first");
      const existing =
        context.properties.find((p) => p.id === property) ||
        fail(404, "Property not found");
      if (input.formula !== undefined && existing.type !== "Formula")
        fail(400, "Only Formula properties accept an expression.");
      if (input.rollup !== undefined && existing.type !== "Rollup")
        fail(400, "Only Rollup properties accept a calculation.");
      const config: Property["config"] =
          input.options !== undefined
            ? await updateOptions(
                c,
                context.page.id,
                existing,
                input.options,
                input.confirmOptionRemoval === true,
                context.views,
              )
            : input.rollup !== undefined
              ? await rollupConfig(
                  c,
                  uid,
                  context.properties,
                  input.rollup,
                  existing.id,
                )
              : input.formula === undefined
                ? existing.config
                : formulaConfig(input.formula, context.properties),
        next = context.properties.map((p) =>
          p.id === property ? { ...p, name: input.name, config } : p,
        );
      try {
        for (const p of next.filter((p) => p.type === "Formula")) {
          const result = formulaType(p.config.expression!, next);
          if (p.id !== property && result !== p.config.resultType)
            fail(
              400,
              "Other formulas depend on this result type. Keep the same result type.",
            );
        }
      } catch (e) {
        if (e instanceof FormulaError) fail(400, e.message);
        throw e;
      }
      const r = await c.query(
        "UPDATE database_properties SET name=$1,config=CASE WHEN type='Relation' THEN config ELSE $4 END WHERE database_id=$2 AND id::text=$3 AND deleted_at IS NULL RETURNING id,name,type,config,position",
        [input.name, context.page.id, property, config],
      );
      if (!r.rowCount) fail(404, "Property not found");
      await audit(
        c,
        uid,
        input.formula === undefined &&
          input.rollup === undefined &&
          input.options === undefined
          ? "database.property_renamed"
          : "database.property_updated",
        {
          pageId: context.page.id,
        },
      );
      return r.rows[0];
    });
  }
  @Get("databases/:id/deleted-properties") async deletedProperties(
    @Req() req: any,
    @Param("id") id: string,
  ) {
    const uid = await user(req),
      context = await database(db, uid, id, 30);
    return (
      await db.query(
        "SELECT id,name,type,position,deleted_at FROM database_properties WHERE database_id=$1 AND deleted_at IS NOT NULL AND orvyn_page_role(database_id,$2)>=30 ORDER BY deleted_at DESC,id",
        [context.page.id, uid],
      )
    ).rows;
  }
  @Get("databases/:id/properties/:property/deleted-options")
  async deletedOptions(
    @Req() req: any,
    @Param("id") id: string,
    @Param("property") property: string,
  ) {
    const uid = await user(req),
      context = await database(db, uid, id, 30);
    if (!context.properties.some((item) => item.id === property))
      fail(404, "Property not found");
    return (
      await db.query(
        "SELECT option_id AS id,label,color,o.position FROM database_deleted_options o JOIN database_properties p ON p.id=o.property_id WHERE property_id=$1 AND p.deleted_at IS NULL AND orvyn_page_role(p.database_id,$2)>=30 ORDER BY o.position,option_id",
        [property, uid],
      )
    ).rows;
  }
  @Delete("databases/:id/properties/:property")
  @HttpCode(200)
  async deleteProperty(
    @Req() req: any,
    @Param("id") id: string,
    @Param("property") property: string,
    @Body() body: any,
  ) {
    mutation(req);
    const uid = await user(req),
      input = parse<{ schemaVersion: number }>(
        z.object({ schemaVersion: z.number().int().positive() }).strict(),
        body,
      );
    return transaction(async (c) => {
      const context = await database(c, uid, id, 30, true);
      if (context.schemaVersion !== input.schemaVersion)
        fail(409, "Database schema changed; reload first");
      const existing =
        context.properties.find((item) => item.id === property) ||
        fail(404, "Property not found");
      if (existing.type === "Title")
        fail(400, "The title property cannot be deleted.");
      const next = context.properties.filter((item) => item.id !== property);
      validatePropertySet(next);
      if (
        next.some(
          (item) =>
            item.type === "Rollup" &&
            item.config.rollup?.targetPropertyId === property &&
            context.properties.find(
              (relation) => relation.id === item.config.rollup?.relationId,
            )?.config.databaseId === context.page.id,
        )
      )
        fail(409, "Update the rollups that depend on this property first.");
      await cleanViews(c, context.page.id, context.views, property);
      await disconnectReciprocalProperty(c, property);
      await c.query(
        "UPDATE database_properties SET deleted_at=now() WHERE database_id=$1 AND id=$2",
        [context.page.id, property],
      );
      if (existing.type === "Relation")
        await c.query("DELETE FROM record_relations WHERE property_id=$1", [
          property,
        ]);
      await audit(c, uid, "database.property_deleted", {
        pageId: context.page.id,
      });
      return { deleted: true };
    });
  }
  @Post("databases/:id/properties/:property/restore")
  @HttpCode(200)
  async restoreProperty(
    @Req() req: any,
    @Param("id") id: string,
    @Param("property") property: string,
    @Body() body: any,
  ) {
    mutation(req);
    const uid = await user(req),
      input = parse<{ schemaVersion: number }>(
        z.object({ schemaVersion: z.number().int().positive() }).strict(),
        body,
      );
    return transaction(async (c) => {
      const context = await database(c, uid, id, 30, true);
      if (context.schemaVersion !== input.schemaVersion)
        fail(409, "Database schema changed; reload first");
      if (context.properties.length >= 50)
        fail(400, "A database supports up to 50 active properties");
      const propertyRow = (
        await c.query(
          "SELECT id,name,type,config,position FROM database_properties WHERE database_id=$1 AND id::text=$2 AND deleted_at IS NOT NULL",
          [context.page.id, property],
        )
      ).rows[0] as Property | undefined;
      if (!propertyRow) fail(404, "Deleted property not found");
      validatePropertySet([...context.properties, propertyRow!]);
      await c.query(
        "UPDATE database_properties SET deleted_at=NULL WHERE database_id=$1 AND id::text=$2",
        [context.page.id, property],
      );
      if (propertyRow!.type === "Relation")
        await c.query(
          "SELECT orvyn_replace_record_relations(page_id) FROM database_records WHERE database_id=$1",
          [context.page.id],
        );
      await audit(c, uid, "database.property_restored", {
        pageId: context.page.id,
      });
      return propertyRow;
    });
  }
  @Post("databases/:id/views") async addView(
    @Req() req: any,
    @Param("id") id: string,
    @Body() body: any,
  ) {
    mutation(req);
    const uid = await user(req),
      input = parse<z.infer<typeof viewInput>>(viewInput, body);
    return transaction(async (c) => {
      const context = await database(c, uid, id, 30, true);
      if (context.views.length >= 20)
        fail(400, "A database supports up to 20 views");
      checkedView(context.properties, input.type, input.config);
      querySql(
        context.properties,
        input.config,
        queryInput.parse({}),
        uid,
        context.page.id,
      );
      const r = await c.query(
        "INSERT INTO database_views(database_id,name,type,config,position) VALUES($1,$2,$3,$4,$5) RETURNING id,name,type,config,version",
        [
          context.page.id,
          input.name,
          input.type,
          input.config,
          context.views.length,
        ],
      );
      await audit(c, uid, "database.view_created", { pageId: context.page.id });
      return r.rows[0];
    });
  }
  @Patch("databases/:id/default-view") async setDefaultView(
    @Req() req: any,
    @Param("id") id: string,
    @Body() body: any,
  ) {
    mutation(req);
    const uid = await user(req),
      schema = z
        .object({ viewId: z.string().uuid(), previousId: z.string().uuid() })
        .strict(),
      input = parse<z.infer<typeof schema>>(schema, body);
    return transaction(async (c) => {
      const context = await database(c, uid, id, 30, true);
      const ids = context.views.map((v) => v.id);
      if (!ids.includes(input.viewId)) return fail(404, "View not found");
      if (ids[0] === input.viewId) return input;
      if (ids[0] !== input.previousId)
        return fail(
          409,
          "Default view changed. Reopen this dialog and try again.",
        );
      // Both the workspace and unqualified queries open the first saved view.
      const order = [input.viewId, ...ids.filter((v) => v !== input.viewId)];
      await c.query(
        "UPDATE database_views SET position=array_position($2::uuid[],id)-1 WHERE database_id=$1 AND id=ANY($2::uuid[])",
        [context.page.id, order],
      );
      await audit(c, uid, "database.default_view_changed", {
        pageId: context.page.id,
      });
      return input;
    });
  }
  @Patch("databases/:id/views/:view") async updateView(
    @Req() req: any,
    @Param("id") id: string,
    @Param("view") view: string,
    @Body() body: any,
  ) {
    mutation(req);
    const uid = await user(req),
      schema = viewInput.extend({ version: z.number().int().positive() }),
      input = parse<z.infer<typeof schema>>(schema, body);
    return transaction(async (c) => {
      const context = await database(c, uid, id, 30, true);
      checkedView(context.properties, input.type, input.config);
      querySql(
        context.properties,
        input.config,
        queryInput.parse({}),
        uid,
        context.page.id,
      );
      const r = await c.query(
        "UPDATE database_views SET name=$1,type=$2,config=$3,version=version+1 WHERE database_id=$4 AND id::text=$5 AND version=$6 RETURNING id,name,type,config,version",
        [
          input.name,
          input.type,
          input.config,
          context.page.id,
          view,
          input.version,
        ],
      );
      if (!r.rowCount) fail(409, "View changed or unavailable; reload first");
      await audit(c, uid, "database.view_updated", { pageId: context.page.id });
      return r.rows[0];
    });
  }
  @Post("databases/:id/query") @HttpCode(200) async query(
    @Req() req: any,
    @Param("id") id: string,
    @Body() body: any,
  ) {
    mutation(req);
    const uid = await user(req),
      input = parse<QueryInput>(queryInput, body);
    return readSnapshot(async (c) => {
      await c.query(
        "SELECT s.id FROM spaces s JOIN pages p ON p.space_id=s.id WHERE p.id::text=$1 FOR SHARE OF s",
        [id],
      );
      const context = await database(c, uid, id);
      const view = input.viewId
        ? context.views.find((v) => v.id === input.viewId)
        : context.views[0];
      if (!view) return fail(404, "View not found");
      const config = checkedView(context.properties, view.type, view.config);
      const properties = orderedViewProperties(context.properties, config);
      const relationProperties = relationWatchProperties(
        [
          ...properties,
          ...context.properties.filter((p) =>
            [
              ...(input.filters || config.filters),
              ...(input.sorts || config.sorts),
            ].some((item) => item.propertyId === p.id),
          ),
        ],
        context.properties,
      );
      const query = querySql(
        context.properties,
        config,
        input,
        uid,
        context.page.id,
        relationProperties,
      );
      const rows = (await c.query(query.sql, query.params)).rows;
      const more = rows.length > input.limit;
      if (more) rows.pop();
      const records = rows.map((row) => recordDTO(row, properties));
      const dependencies = rollupDependencyState(
        rows.map((row) => ({ pageId: row.id, ...row.rollup_dependencies })),
      );
      const targets = rows.flatMap((row) => {
        const ids = new Set(
          relationProperties.flatMap((id) => row.relation_values?.[id] || []),
        );
        return (row.relation_choices || []).filter((r: any) => ids.has(r.id));
      });
      return {
        records,
        relationProperties,
        requiresPolling: dependencies.polling,
        fingerprint: databaseFingerprint(
          context.schemaVersion,
          records,
          targets,
          relationProperties,
          dependencies.token,
        ),
        schemaVersion: context.schemaVersion,
        nextOffset: more ? input.offset + input.limit : null,
        view,
        properties,
      };
    });
  }
  @Get("databases/:id/records/:record") async getRecord(
    @Req() req: any,
    @Param("id") id: string,
    @Param("record") recordId: string,
  ) {
    return DatabasesController.readRecord(await user(req), id, recordId);
  }
  static async readRecord(uid: string, id: string, recordId: string) {
    return readSnapshot(async (c) => {
      await c.query(
        "SELECT s.id FROM spaces s JOIN pages p ON p.space_id=s.id WHERE p.id::text=$1 FOR SHARE OF s",
        [id],
      );
      const context = await database(c, uid, id);
      const relationProperties = relationWatchProperties(
        context.properties,
        context.properties,
      );
      const row = await recordSnapshotRow(
        c,
        uid,
        context.page.id,
        recordId,
        context.properties,
        relationProperties,
      );
      const record = recordDTO(row, context.properties);
      const dependencies = rollupDependencyState([
        { pageId: record.pageId, ...row.rollup_dependencies },
      ]);
      return {
        record,
        properties: context.properties,
        schemaVersion: context.schemaVersion,
        relationProperties,
        requiresPolling: dependencies.polling,
        fingerprint: databaseFingerprint(
          context.schemaVersion,
          [record],
          record.relations || [],
          relationProperties,
          dependencies.token,
        ),
        database: {
          id: context.page.id,
          title: context.page.title,
          spaceId: context.page.space_id,
          accessRank: context.page.access_rank,
        },
      };
    });
  }
  @Post("databases/:id/records") async addRecord(
    @Req() req: any,
    @Param("id") id: string,
    @Body() body: any,
  ) {
    mutation(req);
    return DatabasesController.createRecord(await user(req), id, body);
  }
  static async createRecord(uid: string, id: string, body: any) {
    const input = parse<z.infer<typeof recordInput>>(recordInput, body);
    return transaction(async (c) => {
      const context = await database(c, uid, id, 30, true),
        values = valuesFor(context.properties, input.values);
      await checkPeople(c, context.page.space_id, context.properties, values);
      await checkFiles(c, null, context.properties, values);
      await newPageParent(
        c,
        uid,
        context.page.space_id,
        context.page.id,
        0,
        "record",
      );
      await checkRelations(c, uid, context.properties, values);
      const p = (
        await c.query(
          "INSERT INTO pages(space_id,parent_id,title,kind,created_by,last_edited_by,visibility) VALUES($1,$2,$3,'record',$4,$4,$5) RETURNING *",
          [
            context.page.space_id,
            context.page.id,
            input.title,
            uid,
            input.visibility,
          ],
        )
      ).rows[0];
      if (input.visibility === "restricted") {
        const space = (
          await c.query("SELECT owner_id FROM spaces WHERE id=$1", [
            context.page.space_id,
          ])
        ).rows[0];
        if (space.owner_id !== uid)
          await c.query("INSERT INTO page_permissions VALUES($1,$2,$3)", [
            p.id,
            uid,
            context.page.access_rank >= 40 ? "Admin" : "Editor",
          ]);
      }
      await c.query(
        "INSERT INTO database_records(page_id,database_id,values) VALUES($1,$2,$3)",
        [p.id, context.page.id, values],
      );
      await applyReciprocalLinks(
        c,
        await prepareReciprocalLinks(c, p.id, context.properties, values),
      );
      await c.query("SELECT orvyn_replace_record_relations($1)", [p.id]);
      await c.query(
        "INSERT INTO page_revisions(page_id,version,title,document,author_id) VALUES($1,$2,$3,$4,$5)",
        [p.id, p.version, p.title, p.document, uid],
      );
      await audit(c, uid, "database.record_created", { pageId: p.id });
      return recordSnapshot(c, uid, context.page.id, p.id, context.properties);
    });
  }
  @Patch("databases/:id/records/:record") async patchRecord(
    @Req() req: any,
    @Param("id") id: string,
    @Param("record") record: string,
    @Body() body: any,
  ) {
    mutation(req);
    return DatabasesController.updateRecord(await user(req), id, record, body);
  }
  static async updateRecord(
    uid: string,
    id: string,
    record: string,
    body: any,
  ) {
    const input = parse<z.infer<typeof patchInput>>(patchInput, body);
    return transaction(async (c) => {
      const context = await database(c, uid, id, 30, true),
        page = await pageAccess(c, uid, record, 30),
        values = valuesFor(context.properties, input.values);
      const previous = (
        await c.query(
          "SELECT values FROM database_records WHERE page_id=$1 AND database_id=$2",
          [page.id, context.page.id],
        )
      ).rows[0];
      if (!previous) fail(404, "Record not found");
      await checkPeople(
        c,
        context.page.space_id,
        context.properties,
        values,
        previous.values,
      );
      await checkFiles(c, page.id, context.properties, values);
      await checkRelations(c, uid, context.properties, values, previous.values);
      const reciprocal = await prepareReciprocalLinks(
        c,
        page.id,
        context.properties,
        values,
        input.version,
      );
      const r = await c.query(
        "UPDATE database_records SET values=values||$1::jsonb,version=version+1 WHERE page_id=$2 AND database_id=$3 AND version=$4 RETURNING page_id",
        [values, page.id, context.page.id, input.version],
      );
      if (!r.rowCount) fail(409, "Record changed or unavailable; reload first");
      await applyReciprocalLinks(c, reciprocal);
      await c.query("SELECT orvyn_replace_record_relations($1)", [page.id]);
      await c.query("UPDATE pages SET last_edited_by=$1 WHERE id=$2", [
        uid,
        page.id,
      ]);
      await audit(c, uid, "database.record_updated", { pageId: page.id });
      return recordSnapshot(
        c,
        uid,
        context.page.id,
        page.id,
        context.properties,
      );
    });
  }
}
@Module({ controllers: [DatabasesController] })
export class DatabasesModule {}

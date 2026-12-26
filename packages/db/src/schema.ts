import type { Attempt, Trace } from "@tomato/shared/trace-queue";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

// For every limit, 0 means nothing is allowed and null means there is no limit.

export const teams = pgTable(
  "teams",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** Millionths of a rupee, so that money is always a whole number. */
    budgetMicroInr: bigint("budget_micro_inr", { mode: "number" }),
    /** Like the one in money, for a month. */
    budgetTokens: bigint("budget_tokens", { mode: "number" }),
    blockedTopics: text("blocked_topics").array().notNull().default([]),
    /** How similar a question must be to a saved one before we even look closer, from 0 to 1. */
    cacheThreshold: doublePrecision("cache_threshold").notNull().default(0.8),
    /** How long an answer is served again. With 0, none is ever saved. */
    cacheTtlSeconds: integer("cache_ttl_seconds").notNull().default(3600),
    /** Made through the public test endpoint, by someone we don't know. */
    isTest: boolean("is_test").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check("teams_budget_not_negative", sql`${table.budgetMicroInr} >= 0`),
    check("teams_budget_tokens_not_negative", sql`${table.budgetTokens} >= 0`),
    check("teams_cache_threshold_in_range", sql`${table.cacheThreshold} BETWEEN 0 AND 1`),
    check("teams_cache_ttl_not_negative", sql`${table.cacheTtlSeconds} >= 0`),
  ],
);

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid().primaryKey().defaultRandom(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    /** The key itself is never stored. */
    keyHash: text("key_hash").notNull().unique(),
    requestsPerMinute: integer("requests_per_minute"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [check("api_keys_rpm_not_negative", sql`${table.requestsPerMinute} >= 0`)],
);

/** What a route can prefer when it chooses a provider. */
export const policies = ["cheapest", "fastest", "best-quality"] as const;

export type Policy = (typeof policies)[number];

/** A team's own names for its use cases. Callers send one of them as the model. */
export const routes = pgTable(
  "routes",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    /** `default` is for every model name that we don't know. */
    name: text().notNull(),
    policy: text({ enum: policies }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.teamId, table.name] }),
    check(
      "routes_policy_known",
      sql`${table.policy} IN (${sql.raw(policies.map((policy) => `'${policy}'`).join(", "))})`,
    ),
  ],
);

/**
 * What a team tells its models, in versions. Rows are added and never changed, or a score for version
 * 2 would mean nothing. A trigger in the migration makes Postgres refuse it.
 */
export const promptVersions = pgTable(
  "prompt_versions",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    name: text().notNull(),
    /** Counts from 1 for each prompt. */
    version: integer().notNull(),
    /** With places for variables, such as `{{customer_name}}`. */
    text: text().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.teamId, table.name, table.version] })],
);

/** Who made which version live. The newest row of a prompt counts, and none is ever changed. */
export const promptPromotions = pgTable(
  "prompt_promotions",
  {
    id: bigint({ mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    teamId: uuid("team_id").notNull(),
    name: text().notNull(),
    version: integer().notNull(),
    promotedBy: text("promoted_by").notNull(),
    promotedAt: timestamp("promoted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    foreignKey({
      name: "prompt_promotions_version_fk",
      columns: [table.teamId, table.name, table.version],
      foreignColumns: [promptVersions.teamId, promptVersions.name, promptVersions.version],
    }),
    index("prompt_promotions_newest").on(table.teamId, table.name, table.id),
  ],
);

/** One row per request, written by the trace worker. Names and numbers, never what was said. */
export const traces = pgTable(
  "traces",
  {
    /** The request's own ID, so an event that arrives twice makes one row. */
    id: uuid().primaryKey(),
    /** Null if the key was wrong. */
    teamId: uuid("team_id").references(() => teams.id),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    session: uuid(),
    requestedModel: text("requested_model"),
    route: text(),
    prompt: text(),
    promptVersion: integer("prompt_version"),
    attempts: jsonb().$type<Attempt[]>(),
    provider: text(),
    model: text(),
    stream: boolean(),
    status: integer().notNull(),
    error: text(),
    durationMs: integer("duration_ms").notNull(),
    firstTokenMs: integer("first_token_ms"),
    promptTokens: integer("prompt_tokens"),
    completionTokens: integer("completion_tokens"),
    /** Of all attempts together. For looking at. What counts is in the ledger. */
    costMicroInr: bigint("cost_micro_inr", { mode: "number" }),
    cache: text().$type<Trace["cache"]>(),
  },
  (table) => [
    index("traces_team_started_at").on(table.teamId, table.startedAt),
    index("traces_session").on(table.session),
  ],
);

/**
 * One row for every call to a provider that cost money. Rows are added and never changed, so this is
 * the truth about spend, and the totals in Redis can be added up again from it.
 */
export const usageLedger = pgTable(
  "usage_ledger",
  {
    requestId: uuid("request_id").notNull(),
    attempt: integer().notNull(),
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    provider: text().notNull(),
    model: text().notNull(),
    inputTokens: integer("input_tokens").notNull(),
    cachedTokens: integer("cached_tokens").notNull(),
    cacheWriteTokens: integer("cache_write_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    estimated: boolean().notNull(),
    usdToInr: doublePrecision("usd_to_inr").notNull(),
    costMicroInr: bigint("cost_micro_inr", { mode: "number" }).notNull(),
  },
  (table) => [
    // So that nothing is billed twice.
    primaryKey({ columns: [table.requestId, table.attempt] }),
    index("usage_ledger_team_started_at").on(table.teamId, table.startedAt),
  ],
);

/** Answers that can be served again. Only for the same team in the same context. */
export const cacheEntries = pgTable(
  "cache_entries",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    /** A hash of all that must be the same word for word: instructions, history and settings. */
    context: text().notNull(),
    questionHash: text("question_hash").notNull(),
    /** Null if it can only match word for word, because it is long or not a question. */
    question: text(),
    vector: vector({ dimensions: 384 }),
    model: text().notNull(),
    answer: jsonb().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  // Also finds a team's entries in one context. Those are few, so we compare the vectors of them all.
  // An index over vectors is quicker for millions, but it can miss the ones we want.
  (table) => [primaryKey({ columns: [table.teamId, table.context, table.questionHash] })],
);

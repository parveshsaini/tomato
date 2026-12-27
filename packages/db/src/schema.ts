import type { Dataset } from "@tomato/shared/dataset";
import type { Attempt, Trace } from "@tomato/shared/trace-queue";
import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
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
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";

// For every limit, 0 means nothing is allowed and null means there is no limit.

export const teams = pgTable(
  "teams",
  {
    id: uuid().primaryKey().defaultRandom(),
    /** For people. Null for teams that the test endpoint made. */
    name: text(),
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
    /** What it is for, so that people know which one to take back. */
    name: text(),
    /** The key itself is never stored. */
    keyHash: text("key_hash").notNull().unique(),
    requestsPerMinute: integer("requests_per_minute"),
    /** Set for a key that the eval runner made for one run. It is deleted when the run is over. */
    evalRunId: uuid("eval_run_id").references((): AnyPgColumn => evalRuns.id),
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

/** Two models that share the requests of a route, to see which one does better. */
export const abTests = pgTable(
  "ab_tests",
  {
    id: uuid().primaryKey().defaultRandom(),
    teamId: uuid("team_id").notNull(),
    route: text().notNull(),
    modelA: text("model_a").notNull(),
    modelB: text("model_b").notNull(),
    /** How many of a hundred users get model B. */
    percentB: integer("percent_b").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    /** Null while it runs. */
    endedAt: timestamp("ended_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "ab_tests_route_fk",
      columns: [table.teamId, table.route],
      foreignColumns: [routes.teamId, routes.name],
    }),
    // One at a time for each route.
    uniqueIndex("ab_tests_running").on(table.teamId, table.route).where(sql`ended_at IS NULL`),
    index("ab_tests_team_started_at").on(table.teamId, table.startedAt),
    check("ab_tests_percent_in_range", sql`${table.percentB} BETWEEN 1 AND 99`),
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

/**
 * Questions with the answers we accept, to test prompts and models with. In versions that are never
 * changed, for the same reason as those of a prompt.
 */
export const datasets = pgTable(
  "datasets",
  {
    teamId: uuid("team_id")
      .notNull()
      .references(() => teams.id),
    name: text().notNull(),
    /** Counts from 1 for each dataset. */
    version: integer().notNull(),
    content: jsonb().$type<Dataset>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.teamId, table.name, table.version] })],
);

/** Each case of a dataset, asked with each version of a prompt and each model. */
export const evalRuns = pgTable(
  "eval_runs",
  {
    id: uuid().primaryKey().defaultRandom(),
    teamId: uuid("team_id").notNull(),
    dataset: text().notNull(),
    datasetVersion: integer("dataset_version").notNull(),
    prompt: text().notNull(),
    promptVersions: integer("prompt_versions").array().notNull(),
    models: text().array().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Until then, a runner works on it. If the runner dies, another one takes over after that. */
    claimedUntil: timestamp("claimed_until", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    foreignKey({
      name: "eval_runs_dataset_fk",
      columns: [table.teamId, table.dataset, table.datasetVersion],
      foreignColumns: [datasets.teamId, datasets.name, datasets.version],
    }),
    index("eval_runs_team_created_at").on(table.teamId, table.createdAt),
  ],
);

/** What came of one question in a run. Tokens, time and money are in the trace of its request. */
export const evalResults = pgTable(
  "eval_results",
  {
    runId: uuid("run_id")
      .notNull()
      .references(() => evalRuns.id),
    caseName: text("case_name").notNull(),
    promptVersion: integer("prompt_version").notNull(),
    model: text().notNull(),
    requestId: uuid("request_id"),
    /** Null if there was no answer to judge. Then `error` says why. */
    passed: boolean(),
    /** What the model said or did, without personal data. */
    output: text(),
    error: text(),
  },
  // So that a run which goes on after a restart has each answer once.
  (table) => [
    primaryKey({ columns: [table.runId, table.caseName, table.promptVersion, table.model] }),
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
    abTest: uuid("ab_test"),
    abOption: text("ab_option").$type<Trace["abOption"]>(),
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
    // For the dashboard, which looks at all teams together.
    index("traces_started_at").on(table.startedAt),
    index("traces_session").on(table.session),
    index("traces_ab_test").on(table.abTest).where(sql`ab_test IS NOT NULL`),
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
    index("usage_ledger_started_at").on(table.startedAt),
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

import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const RECAP_HELPER_LABEL = "paseo-smem.purpose";
export const RECAP_HELPER_PURPOSE = "recap-generation";
export const RECAP_REQUEST_PREFIX = "paseo-smem-recap:";

export const recapRetentionDaysSchema = z.union([z.literal(30), z.literal(60), z.literal(90)]);
export type RecapRetentionDays = z.infer<typeof recapRetentionDaysSchema>;

export const recapSettingsSchema = z.object({
  enabled: z.boolean(),
  autoOnArchive: z.boolean(),
  startupIndex: z.boolean(),
  retentionDays: recapRetentionDaysSchema,
  customModel: z.boolean(),
  provider: z.string().max(120),
  model: z.string().max(200),
  disableThinking: z.boolean(),
  thinkingOptionId: z.string().max(120),
}).strict();
export type RecapSettings = z.output<typeof recapSettingsSchema>;

// Everything that decides how the chosen CLI model runs.
export const recapModelKeys = ["customModel", "provider", "model", "disableThinking", "thinkingOptionId"] as const;

export const defaultRecapSettings: RecapSettings = {
  enabled: false,
  autoOnArchive: false,
  startupIndex: false,
  retentionDays: 60,
  customModel: false,
  provider: "",
  model: "",
  disableThinking: true,
  thinkingOptionId: "",
};

export const recapSettings = defineRpc({
  name: "memory.recap-settings",
  input: recapSettingsSchema.partial().strict(),
  output: recapSettingsSchema,
});

export const recapSettingsChanged = defineSubscription({
  name: "memory.recap-settings.changed",
  input: z.object({}).strict(),
  event: recapSettingsSchema,
});

export const recapModelOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  thinkingOptions: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) })),
  defaultThinkingOptionId: z.string().nullable(),
});

export const recapModels = defineRpc({
  name: "memory.recap.models",
  input: z.object({ provider: z.string().max(120) }).strict(),
  output: z.object({
    providers: z.array(z.string()),
    providerLabels: z.record(z.string(), z.string()),
    unsupportedProviders: z.array(z.string()),
    models: z.array(recapModelOptionSchema),
    error: z.string().nullable(),
  }),
});

const agentId = z.string().trim().min(1).max(200);
const recapTitle = z.string().trim().min(1).max(120);
const recapSummary = z.string().trim().min(1).max(1200);
const recapFiles = z.array(z.string().trim().min(1).max(260)).max(20);
const recapScopeKind = z.enum(["project", "workspace"]);
export const recapScopeSchema = z.object({ kind: recapScopeKind, id: z.string().min(1) }).strict();
export type RecapScope = z.infer<typeof recapScopeSchema>;

export const recapEntrySchema = z.object({
  id: z.string().uuid(),
  scope: recapScopeSchema,
  agentId: z.string().min(1),
  title: z.string().min(1),
  summary: z.string().min(1),
  files: z.array(z.string()),
  origin: z.enum(["manual", "agent"]),
  createdAtMs: z.number().int().nonnegative(),
});
export type RecapEntry = z.infer<typeof recapEntrySchema>;

export const recapDraft = defineRpc({
  name: "memory.recap.draft",
  input: z.object({ agentId }).strict(),
  output: z.discriminatedUnion("status", [
    z.object({
      status: z.literal("ready"),
      title: z.string(),
      summary: z.string(),
      files: z.array(z.string()),
      scope: recapScopeSchema,
      generation: z.string().nullable(),
      requestId: z.string().uuid(),
    }),
    z.object({ status: z.enum(["disabled", "ineligible", "unavailable"]) }),
  ]),
});

export const recapSummarizeStateSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("idle") }),
  z.object({ state: z.literal("running"), jobId: z.string() }),
  z.object({
    state: z.literal("done"),
    title: z.string(),
    summary: z.string(),
    files: z.array(z.string()),
    provider: z.string(),
    model: z.string(),
    cleanupError: z.string().nullable(),
  }),
  z.object({ state: z.literal("error"), error: z.string() }),
]);
export type RecapSummarizeState = z.output<typeof recapSummarizeStateSchema>;

const recapJobId = z.string().min(1).max(200);
export const recapSummarizeInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("start"), agentId, language: z.enum(["ko", "en"]).optional() }).strict(),
  z.object({ action: z.literal("status"), agentId, jobId: recapJobId }).strict(),
  z.object({ action: z.literal("cancel"), agentId, jobId: recapJobId }).strict(),
]);
export type RecapSummarizeInput = z.output<typeof recapSummarizeInputSchema>;

export const recapSummarize = defineRpc({
  name: "memory.recap.summarize",
  input: recapSummarizeInputSchema,
  output: recapSummarizeStateSchema,
});

export const recapSave = defineRpc({
  name: "memory.recap.save",
  input: z.object({
    agentId,
    generation: z.string().min(1),
    scope: recapScopeSchema,
    requestId: z.string().uuid(),
    title: recapTitle,
    summary: recapSummary,
    files: recapFiles.optional(),
    origin: z.enum(["manual", "agent"]).default("manual"),
    archive: z.boolean().default(false),
  }).strict(),
  output: z.object({
    status: z.enum(["saved", "saved_and_archived", "saved_archive_failed", "disabled", "unavailable", "ineligible", "invalid",
      "conflict", "busy", "has_children"]),
    id: z.string().uuid().optional(),
  }),
});

export const recapSearch = defineRpc({
  name: "memory.recap.search",
  input: z.object({
    query: z.string().max(200),
    limit: z.number().int().min(1).max(50).optional(),
    scope: z.object({ kind: recapScopeKind, id: z.string().trim().min(1).optional() }).strict().optional(),
  }).strict(),
  output: z.object({
    generation: z.string().nullable(),
    total: z.number().int().nonnegative(),
    truncated: z.boolean(),
    recaps: z.array(recapEntrySchema),
  }),
});

export const recapDelete = defineRpc({
  name: "memory.recap.delete",
  input: z.object({ generation: z.string().min(1), id: z.string().uuid() }).strict(),
  output: z.object({ status: z.enum(["deleted", "not_found", "conflict"]) }),
});

export const recapLookupInput = z.object({
  query: z.string().trim().min(2).max(100).optional(),
  limit: z.number().int().min(1).max(5).optional(),
}).strict();

export const recapSaveToolInput = z.object({
  title: recapTitle,
  summary: z.string().trim().min(10).max(1200),
  files: recapFiles.optional(),
}).strict();

export const recapSavedItem = {
  kind: "session-recap-saved",
  version: 1,
  schema: z.object({
    title: recapTitle,
    summary: recapSummary,
    scope: recapScopeKind,
    origin: z.enum(["manual", "agent"]),
  }).strict(),
} as const;

import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const scopeSchema = z.object({ kind: z.enum(["project", "host"]), id: z.string().trim().min(1) });
const memoryText = z.string().min(1).refine((value) => value.trim().length > 0);
export const candidateSchema = z.object({ id: z.string().min(1), text: memoryText, scope: scopeSchema });
export const contextSchema = z.object({ agentId: z.string().min(1), serverId: z.string().min(1), workspaceId: z.string().min(1), projectId: z.string().nullable(), cwd: z.string().nullable(), workspaceName: z.string().nullable() });
export const locatorSchema = z.object({ agentId: z.string(), serverId: z.string(), projection: z.enum(["canonical", "projected"]), epoch: z.string(), seqStart: z.number(), seqEnd: z.number(), messageId: z.string().optional(), clientMessageId: z.string().optional(), hash: z.string() });
export const sourceSchema = z.object({ locator: locatorSchema, excerpt: z.string(), role: z.literal("user_message") });
export const proposalSchema = z.object({ id: z.string(), revision: z.number().int().positive(), agentId: z.string(), context: contextSchema, source: sourceSchema, candidates: z.array(candidateSchema).min(1) });
export const proposeInput = z.object({
  action: z.enum(["sources", "propose", "status"]).describe("Call sources, then propose, then status after each native response."),
  locator: locatorSchema.optional().describe("Required for propose: copy a locator returned by sources."),
  candidates: z.array(z.object({ id: z.string().min(1), text: memoryText, scopeKind: z.enum(["project", "host"]).default("host") })).min(2).optional().describe("Propose faithful alternatives. Use host across projects unless the user limits the memory to this project."),
  proposalId: z.string().min(1).optional().describe("Required for status."),
  revision: z.number().int().positive().optional().describe("Required for status."),
}).refine((input) => input.action !== "propose" || (input.locator !== undefined && input.candidates !== undefined), { message: "Propose requires locator and candidates." }).refine((input) => input.action !== "status" || (input.proposalId !== undefined && input.revision !== undefined), { message: "Status requires proposalId and revision." });
const nativeArguments = z.union([
  z.object({ questions: z.array(z.object({ title: z.string(), options: z.array(z.string()) })) }),
  z.object({ questions: z.array(z.object({ question: z.string(), header: z.string(), options: z.array(z.object({ label: z.string(), description: z.string() })), multiSelect: z.literal(false) })) }),
]);
export const actualNativeStatusSchema = z.object({ status: z.enum(["awaiting_question", "awaiting_response", "processing", "committed", "canceled", "failed", "result_unknown", "unavailable"]), proposalId: z.string().optional(), revision: z.number().int().positive().optional(), next: z.object({ tool: z.enum(["request_user_input_async", "AskUserQuestion"]), arguments: nativeArguments, stage: z.string() }).optional(), count: z.number().int().optional(), selected: z.array(candidateSchema).optional() });
export const lookupScopeSchema = z.object({ kind: z.enum(["project", "host", "workspace"]), id: z.string().trim().min(1) });
export const lookupInput = z.object({
  scopes: z.array(z.enum(["project", "host", "workspace"])).min(1),
  query: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export const getProposals = defineRpc({ name: "memory.proposals", input: z.object({ agentId: z.string().min(1) }), output: z.object({ proposals: z.array(proposalSchema) }) });
export const getProposal = defineRpc({ name: "memory.proposal", input: z.object({ agentId: z.string().min(1), proposalId: z.string().min(1), revision: z.number().int().positive() }), output: z.object({ proposal: proposalSchema.nullable() }) });
export const setDatabase = defineRpc({ name: "memory.database", input: z.object({ path: z.string().trim().min(1) }), output: z.object({ configured: z.boolean() }) });
export const autoSettingsSchema = z.object({ learn: z.boolean(), use: z.boolean() }).strict();
export const autoSettings = defineRpc({ name: "memory.auto-settings", input: autoSettingsSchema.partial(), output: autoSettingsSchema });
export const managementSettingsSchema = z.object({ chatEdits: z.boolean(), cleanup: z.boolean() }).strict();
export type ManagementSettings = z.infer<typeof managementSettingsSchema>;
export const defaultManagementSettings: ManagementSettings = { chatEdits: false, cleanup: false };
export const managementSettings = defineRpc({ name: "memory.management-settings", input: managementSettingsSchema.partial(), output: managementSettingsSchema });
export const triggerSchema = z.string().min(2).max(32).regex(/^[\p{L}\p{N}]+(?: [\p{L}\p{N}]+)*$/u);
export const styleRulesSchema = z.object({
  triggers: z.array(triggerSchema).max(12).refine((values) =>
    new Set(values.map((value) => value.normalize("NFKC").toLowerCase())).size === values.length),
  repeatMode: z.enum(["auto", "confirm", "off"]),
  threshold: z.number().int().min(2).max(5),
}).strict();
export type StyleRules = z.infer<typeof styleRulesSchema>;
const styleGroup = z.enum(["ending", "speech", "language", "length", "format", "order", "tone"]);
export type StyleGroup = z.infer<typeof styleGroup>;
const overlapToken = z.string().regex(/^[0-9a-f]{64}$/);
const styleOverlapSchema = z.object({
  token: overlapToken,
  existing: z.array(z.object({
    text: z.string(), scope: z.enum(["host", "project", "workspace"]), groups: z.array(styleGroup).min(1),
  })).min(1),
});
export type StyleOverlap = z.infer<typeof styleOverlapSchema>;
export const defaultStyleRules: StyleRules = {
  triggers: ["앞으로", "앞으로도", "앞으로는", "다음부터", "다음부터는", "이제부터", "항상"],
  repeatMode: "auto",
  threshold: 3,
};
export const styleSettings = defineRpc({
  name: "memory.style-settings",
  input: z.union([z.object({}).strict(), z.object({ expected: styleRulesSchema, rules: styleRulesSchema }).strict()]),
  output: z.object({ rules: styleRulesSchema, conflict: z.boolean() }),
});
export const autoLearnInput = z.object({ kind: z.enum(["preference", "procedure"]), text: z.string().trim().min(1).max(240), suggest: z.literal(true).optional() }).strict();
export const autoLookupInput = z.object({ query: z.string().trim().min(2).max(100).optional() }).strict();
export const autoMemorySavedV1 = { kind: "auto-memory-saved", version: 1, schema: z.object({}).strict() } as const;
export const autoMemorySaved = { kind: autoMemorySavedV1.kind, version: 2, schema: z.object({
  text: autoLearnInput.shape.text, scope: z.enum(["host", "project", "workspace"]).optional(),
}).strict() } as const;
const viewScopeSchema = z.object({ kind: z.string(), id: z.string() });
const countSchema = z.number().int().nonnegative();
export const lookupOutput = z.object({ total: countSchema, truncated: z.boolean(), memories: z.array(z.object({ id: z.string(), text: z.string(), scope: lookupScopeSchema, verification: z.string() })) });
export const memoryStatus = defineRpc({
  name: "memory.status",
  input: z.object({}).strict(),
  output: z.object({
    configuredPath: z.string().nullable(), connectedPath: z.string().nullable(), connected: z.boolean(), lastError: z.string().nullable(),
    generation: z.string().nullable(), journalMode: z.string().nullable(), busyTimeoutMs: z.number().int(), ftsReady: z.boolean(),
    counts: z.object({ approved: countSchema, startup: countSchema, pinned: countSchema, auto: countSchema }).nullable(),
    weekly: z.object({ runs: countSchema.nullable(), memories: countSchema.nullable(), latest: z.object({ week: z.string(), selection: z.string() }).nullable() }).nullable(),
    autoMemory: autoSettingsSchema,
  }),
});
const memoryKindSchema = z.enum(["approved", "auto", "style"]);
export const managedMemorySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("approved"), id: z.string(), text: z.string(), scope: viewScopeSchema, category: z.null(), startup: z.boolean(), edited: z.boolean(), sourceHash: z.string(), pinned: z.boolean(), pinnable: z.boolean(), created: z.boolean() }),
  z.object({ kind: z.literal("auto"), rowid: z.number().int(), hostId: z.string(), scope: viewScopeSchema, text: z.string(), category: z.string(), startup: z.literal(false), edited: z.boolean(), latestEnding: z.boolean().optional(), previousStyle: z.literal(true).optional(), sourceHash: z.string() }),
]);
export const memorySearch = defineRpc({
  name: "memory.search",
  input: z.object({
    kind: memoryKindSchema, query: z.string().max(200), limit: z.number().int().min(1).max(50).optional(),
    scope: z.object({ kind: z.enum(["host", "project", "workspace"]), id: z.string().trim().min(1).optional() }).strict().optional(),
  }).strict(),
  output: z.object({ generation: z.string().min(1), total: countSchema, truncated: z.boolean(), memories: z.array(managedMemorySchema) }),
});
const target = { generation: z.string().min(1), expectedText: z.string(), expectedSourceHash: z.string().min(1) };
const approvedTarget = z.object({ kind: z.literal("approved"), ...target, id: z.string().min(1) });
const autoTarget = z.object({ kind: z.literal("auto"), ...target, rowid: z.number().int().positive(), hostId: z.string().min(1), scope: viewScopeSchema });
export const memoryEdit = defineRpc({
  name: "memory.edit",
  input: z.discriminatedUnion("kind", [approvedTarget.extend({ text: memoryText }).strict(), autoTarget.extend({ text: memoryText, overlapToken: overlapToken.optional() }).strict()]),
  output: z.object({ status: z.enum(["updated", "conflict", "not_found", "duplicate", "invalid", "overlap"]), error: z.string().optional(), unpinned: z.boolean().optional(), overlap: styleOverlapSchema.optional() }),
});
export const memoryDelete = defineRpc({
  name: "memory.delete",
  input: z.discriminatedUnion("kind", [approvedTarget.strict(), autoTarget.strict()]),
  output: z.object({ status: z.enum(["deleted", "conflict", "not_found"]) }),
});
export const memoryPin = defineRpc({
  name: "memory.pin",
  input: approvedTarget.extend({ pinned: z.boolean() }).strict(),
  output: z.object({ status: z.enum(["pinned", "unpinned", "conflict", "not_found", "ineligible", "limit_reached"]) }),
});
const createText = memoryText.refine((value) => [...value.trim()].length <= 800);
const targetScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("host") }).strict(),
  z.object({ kind: z.literal("project"), id: z.string().trim().min(1) }).strict(),
  z.object({ kind: z.literal("workspace"), id: z.string().trim().min(1) }).strict(),
]);
export const memoryCreate = defineRpc({
  name: "memory.create",
  input: z.object({
    generation: z.string().min(1),
    scope: targetScope,
    text: createText,
    pin: z.boolean(),
  }).strict().refine((input) => !input.pin || input.scope.kind === "host", { message: "Only host memories can be pinned." }),
  output: z.object({ status: z.enum(["created", "conflict", "limit_reached", "missing_target"]), id: z.string().optional() }),
});
export const memorySuggestionItem = { kind: "memory-suggestion", version: 1, schema: z.object({ suggestionId: z.string().uuid() }).strict() } as const;
export const memorySuggestion = defineRpc({
  name: "memory.suggestion",
  input: z.object({ suggestionId: z.string().uuid() }).strict(),
  output: z.object({
    generation: z.string().nullable(),
    suggestion: z.object({
      id: z.string().uuid(), revision: z.number().int().positive(), status: z.enum(["pending", "saved", "dismissed", "muted", "expired"]), text: z.string(),
      origin: z.enum(["repeat", "agent", "directive", "directive-agent"]), occurrences: z.number().int().min(1), localKind: z.enum(["project", "workspace"]), savedScope: z.enum(["local", "host"]).nullable(),
      requestedScope: z.enum(["local", "host"]).optional(), styleReview: z.boolean().optional(), overlap: styleOverlapSchema.optional(),
    }).nullable(),
  }),
});
export const memorySuggestionResolve = defineRpc({
  name: "memory.suggestion.resolve",
  input: z.discriminatedUnion("action", [
    z.object({ action: z.literal("save"), generation: z.string().min(1), suggestionId: z.string().uuid(), revision: z.number().int().positive(), text: z.string().trim().min(1).max(240), scope: z.enum(["local", "host"]), overlapToken: overlapToken.optional() }).strict(),
    z.object({ action: z.enum(["dismiss", "mute"]), generation: z.string().min(1), suggestionId: z.string().uuid(), revision: z.number().int().positive() }).strict(),
  ]),
  output: z.object({ status: z.enum(["saved", "duplicate", "dismissed", "muted", "conflict", "not_found", "invalid", "expired", "overlap"]), overlap: styleOverlapSchema.optional() }),
});
export const memoryChangeInput = z.object({
  action: z.enum(["forget", "revise"]),
  query: z.string().trim().min(2).max(100).describe("A short keyword from the saved memory. Every word must match."),
  text: z.string().trim().min(1).max(240).optional().describe("Required for revise: the complete new wording."),
}).strict().refine((input) => (input.action === "revise") === (input.text !== undefined), { message: "Revise requires text, and forget does not accept it." });
export const memoryChangeItem = { kind: "memory-change", version: 1, schema: z.object({ requestId: z.string().uuid() }).strict() } as const;
const changePosition = z.number().int().min(0).max(4);
export const memoryChangeView = z.object({
  id: z.string().uuid(), revision: z.number().int().positive(), origin: z.enum(["chat", "cleanup"]),
  kind: z.enum(["forget", "revise", "merge", "contradiction", "decay"]), status: z.enum(["pending", "applied", "dismissed", "expired"]),
  proposedText: z.string(), reason: z.string(),
  targets: z.array(z.object({
    position: changePosition, collection: z.enum(["approved", "auto"]), available: z.boolean(), text: z.string(), sourceHash: z.string(),
    scope: viewScopeSchema, category: z.string().nullable(), pinned: z.boolean(), leavesStartup: z.boolean(),
  })),
  revealed: z.array(z.string()),
});
export type MemoryChangeView = z.infer<typeof memoryChangeView>;
export const memoryChange = defineRpc({
  name: "memory.change",
  input: z.object({ requestId: z.string().uuid(), remove: z.array(changePosition).max(5).optional() }).strict(),
  output: z.object({ generation: z.string().nullable(), request: memoryChangeView.nullable() }),
});
const changeTarget = z.object({ position: changePosition, expectedText: z.string(), expectedSourceHash: z.string().min(1) }).strict();
const changeRequest = { generation: z.string().min(1), requestId: z.string().uuid(), revision: z.number().int().positive() };
export const memoryChangeResolve = defineRpc({
  name: "memory.change.resolve",
  input: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("apply"), ...changeRequest, remove: z.array(changeTarget).max(5),
      update: changeTarget.extend({ text: createText, overlapToken: overlapToken.optional() }).optional(),
    }).strict(),
    z.object({ action: z.literal("dismiss"), ...changeRequest }).strict(),
  ]),
  output: z.object({
    status: z.enum(["applied", "dismissed", "expired", "conflict", "not_found", "invalid", "duplicate", "overlap"]),
    overlap: styleOverlapSchema.optional(), unpinned: z.boolean().optional(), revealed: z.array(z.string()).optional(),
  }),
});
export type MemoryChangeResolution = z.output<typeof memoryChangeResolve.input>;
const excludedCounts = z.object({ unowned: countSchema, sensitive: countSchema, unsupported: countSchema, overBudget: countSchema });
export const memoryCleanupState = z.discriminatedUnion("state", [
  z.object({ state: z.literal("idle") }),
  z.object({ state: z.literal("running"), jobId: z.string() }),
  z.object({
    state: z.literal("done"), jobId: z.string(), decay: countSchema, ai: countSchema, excluded: excludedCounts,
    aiError: z.string().nullable(), cleanupError: z.string().nullable(),
  }),
  z.object({ state: z.literal("error"), error: z.string() }),
]);
export type MemoryCleanupState = z.output<typeof memoryCleanupState>;
export const memoryCleanup = defineRpc({
  name: "memory.cleanup",
  input: z.discriminatedUnion("action", [
    z.object({
      action: z.literal("start"), generation: z.string().min(1), scope: targetScope,
      helper: z.object({ projectId: z.string().trim().min(1) }).strict().nullable(), language: z.enum(["ko", "en"]).optional(),
    }).strict(),
    z.object({ action: z.literal("status") }).strict(),
    z.object({ action: z.literal("cancel"), jobId: z.string().min(1).max(200) }).strict(),
  ]),
  output: memoryCleanupState,
});
export type MemoryCleanupInput = z.output<typeof memoryCleanup.input>;
export const memoryCleanupList = defineRpc({
  name: "memory.cleanup.list",
  input: z.object({ scope: targetScope }).strict(),
  // Counts proposals waiting in other scopes too, so that none of them is overlooked.
  output: z.object({
    generation: z.string().nullable(), total: countSchema, requestIds: z.array(z.string().uuid()),
    others: z.array(z.object({ scope: viewScopeSchema, count: countSchema })),
  }),
});

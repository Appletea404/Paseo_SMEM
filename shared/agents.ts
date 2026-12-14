import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const parentAgentLabel = "paseo.parent-agent-id";
export const parentServerLabel = "paseo.parent-server-id";

export function hasParent(agent: { parentAgentId?: string | null; labels?: Readonly<Record<string, string>> }) {
  return Boolean(agent.parentAgentId || agent.labels?.[parentAgentLabel] || agent.labels?.[parentServerLabel]);
}

export const preferences = defineSettings({
  id: "preferences",
  scope: "host",
  version: 1,
  schema: z.object({
    english: z.boolean().default(false),
    attachEnabled: z.boolean().default(true),
    order: z.enum(["recent", "name"]).default("recent"),
  }),
});

export type Preferences = z.output<typeof preferences.schema>;

export const preferencesChanged = defineSubscription({
  name: "agents.preferences",
  input: z.object({}).strict(),
  event: preferences.schema,
});

const agentId = z.string().regex(/^[A-Za-z0-9_-]+$/).max(200);

export const attachAgent = defineRpc({
  name: "omp-child.attach",
  input: z.object({ parentId: agentId, childId: agentId }).strict(),
  output: z.discriminatedUnion("status", [
    z.object({ status: z.literal("attached"), title: z.string() }),
    z.object({ status: z.enum(["disabled", "busy", "self", "unavailable", "workspace", "alreadyAttached",
      "cycle", "ancestor", "failed", "unverified"]) }),
  ]),
});
export type AttachResult = z.output<typeof attachAgent.output>;

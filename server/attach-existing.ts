import { existsSync } from "node:fs";
import { join } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import { execCommand, type PluginHandlerContext, type PluginServerContext } from "@getpaseo/plugin/server";
import {
  attachAgent, hasParent, parentAgentLabel, parentServerLabel, preferences, preferencesChanged, type AttachResult,
} from "../shared/agents.ts";

type PaseoApi = PluginHandlerContext["paseo"];
type PaseoAgent = NonNullable<Awaited<ReturnType<ReturnType<PaseoApi["agents"]["ref"]>["refresh"]>>>["agent"];
type Input = RpcInput<typeof attachAgent>;
type Agent = PaseoAgent & { parentAgentId?: string | null };
type WriteLabels = (childId: string, parentId: string, serverId: string) => Promise<void>;

// The public SDK exposes detach(), but parent labels are set by the Paseo CLI.
export function paseoCli() {
  const bundled = process.platform === "win32" && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, "Programs", "Paseo", "resources", "bin", "paseo.cmd")
    : undefined;
  return process.env.PASEO_CLI || (bundled && existsSync(bundled) ? bundled : process.platform === "win32" ? "paseo.cmd" : "paseo");
}

export function labelArguments(childId: string, parentId: string, serverId: string, home?: string) {
  return [
    "agent", "update", "--json", ...(home ? ["--home", home] : []),
    "--label", `${parentAgentLabel}=${parentId}`,
    "--label", `${parentServerLabel}=${serverId}`,
    "--", childId,
  ];
}

const writeLabels: WriteLabels = async (childId, parentId, serverId) => {
  await execCommand(paseoCli(), labelArguments(childId, parentId, serverId, process.env.PASEO_HOME), {
    timeout: 15_000, env: { ...process.env, PASEO_HOST: undefined, PASEO_AGENT_ID: undefined },
  });
};

function available(agent: Agent | undefined, id: string): agent is Agent {
  return Boolean(agent && agent.id === id && !agent.archivedAt && !agent.internal && !agent.background);
}

function parentOf(agent: Agent) {
  return agent.labels[parentAgentLabel] || agent.parentAgentId;
}

export async function attachExistingAgent(
  { parentId, childId }: Input, paseo: PaseoApi, write: WriteLabels = writeLabels,
): Promise<AttachResult> {
  if (parentId === childId) return { status: "self" };
  const parent = paseo.agents.ref(parentId);
  const child = paseo.agents.ref(childId);
  const serverId = parent.address.serverId;
  if (!serverId || child.address.serverId !== serverId) return { status: "workspace" };
  const [p, c] = await Promise.all([parent.refresh(), child.refresh()]);
  if (!available(p?.agent, parentId) || !available(c?.agent, childId)) return { status: "unavailable" };
  const workspaceId = p.agent.workspaceId;
  if (!workspaceId || c.agent.workspaceId !== workspaceId) return { status: "workspace" };
  const title = c.agent.title?.trim() || c.agent.provider;
  if (hasParent(c.agent)) {
    if (c.agent.labels[parentAgentLabel] === parentId && (c.agent.labels[parentServerLabel] || serverId) === serverId)
      return { status: "attached", title };
    return { status: "alreadyAttached" };
  }

  const seen = new Set([parentId]);
  let ancestor: Agent = p.agent;
  while (hasParent(ancestor)) {
    const id = parentOf(ancestor);
    const host = ancestor.labels[parentServerLabel];
    if (!id || (host && host !== serverId)) return { status: "ancestor" };
    if (id === childId || seen.has(id)) return { status: "cycle" };
    seen.add(id);
    const ref = paseo.agents.ref(id);
    if (ref.address.serverId !== serverId) return { status: "ancestor" };
    const next = (await ref.refresh())?.agent;
    if (!next || next.id !== id) return { status: "ancestor" };
    ancestor = next;
  }

  // Another client may have changed either endpoint while we checked the chain.
  const [current, latest] = await Promise.all([parent.refresh(), child.refresh()]);
  if (!available(current?.agent, parentId) || !available(latest?.agent, childId)) return { status: "unavailable" };
  if (current.agent.workspaceId !== workspaceId || latest.agent.workspaceId !== workspaceId) return { status: "workspace" };
  if (parentOf(current.agent) !== parentOf(p.agent)
    || current.agent.labels[parentServerLabel] !== p.agent.labels[parentServerLabel]) return { status: "ancestor" };
  if (hasParent(latest.agent)) return { status: "alreadyAttached" };
  try {
    await write(childId, parentId, serverId);
  } catch {
    return { status: "failed" };
  }
  const updated = await child.refresh().catch(() => null);
  if (updated?.agent.labels[parentAgentLabel] !== parentId || updated.agent.labels[parentServerLabel] !== serverId)
    return { status: "unverified" };
  return { status: "attached", title };
}

export function registerAgents(server: PluginServerContext, write: WriteLabels = writeLabels) {
  const settings = server.registerSettings(preferences);
  server.handle(preferencesChanged, (_input, { push, signal }) => {
    let changed = false;
    const emit = (state: Awaited<ReturnType<typeof settings.read>>) => {
      if (state.status === "ready" && !signal.aborted) void push(state.values).catch(() => {});
    };
    const stop = settings.subscribe((state) => { changed = true; emit(state); });
    void settings.read().then((state) => { if (!changed) emit(state); })
      .catch(() => console.warn("[paseo-smem] agent settings unavailable"));
    return stop;
  });
  // Serialize graph changes, including simultaneous A→B and B→A requests.
  let attaching = false;
  server.handle(attachAgent, async (input, { paseo }) => {
    if (attaching) return { status: "busy" as const };
    attaching = true;
    try {
      const state = await settings.read();
      if (state.status !== "ready" || !state.values.attachEnabled) return { status: "disabled" as const };
      return await attachExistingAgent(input, paseo, write);
    } catch {
      return { status: "failed" as const };
    } finally {
      attaching = false;
    }
  });
}

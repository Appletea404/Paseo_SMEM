import { createHash, randomUUID } from "node:crypto";
import { normalize } from "node:path";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { autoLearnInput, autoLookupInput, autoMemorySaved, memorySuggestionItem } from "../shared/contracts.ts";
import { session } from "./context.ts";
import type { MemoryService } from "./memory.ts";
import { readRuntimeConfig } from "./runtime.ts";

type Paseo = Parameters<typeof session>[0];
type Handle = Awaited<ReturnType<typeof session>>["handle"];
type TimelinePage = Awaited<ReturnType<Handle["timeline"]["refetch"]>>;
type Entry = TimelinePage["entries"][number];
type UserEntry = Entry & { item: { type: "user_message"; text: string; clientMessageId: string }; turnId: string };
type SessionMetadata = { background?: boolean; internal?: boolean; parentAgentId?: string | null; labels?: Readonly<Record<string, string>> };

export function isChildSession(session: SessionMetadata) {
  return Boolean(session.parentAgentId || session.labels?.["paseo.parent-agent-id"] || session.labels?.["paseo.parent-server-id"]);
}

export function autoEligible(provider: string, session: SessionMetadata) {
  const { labels = {} } = session;
  return (provider === "claude" || provider === "codex" || provider === "omp" || provider === "antigravity") &&
    !session.background && !session.internal && !isChildSession(session) &&
    labels["smem-auto"] !== "off" && !labels["paseo.schedule-id"] && !labels["paseo.schedule-run"];
}

export function readAutoSettings(path: string) {
  return readRuntimeConfig(path).autoMemory ?? { learn: false, use: false };
}

function isUser(entry: Entry): entry is UserEntry {
  return entry.item.type === "user_message" && Boolean(entry.turnId && entry.item.clientMessageId) &&
    !/<\/?paseo-(?:system|message)\b/i.test(entry.item.text);
}

function isSynthetic({ item }: Entry) {
  return item.type === "tool_call" && (Boolean(item.agentMessage) ||
    /^(?:heartbeat|change_request_update|agent_message)$/.test(item.name) ||
    /^paseo-(?:system|agent-message|change-request):/.test(item.callId));
}

async function currentInteraction(paseo: Paseo, agentId: string, provider: string, completedTurnId?: string) {
  const { context, handle } = await session(paseo, agentId);
  const activeTurnId = handle.current()?.activeTurn?.turnId;
  const turnId = completedTurnId ?? activeTurnId;
  if (context.agentId !== agentId || !turnId || (activeTurnId && activeTurnId !== turnId)) return;
  const page = await handle.timeline.refetch({ projection: "canonical", direction: "tail", limit: 48 });
  const snapshot = page.agent;
  const snapshotTurnId = snapshot?.activeTurn?.turnId;
  if (page.error || page.gap || page.reset || page.staleCursor || page.hasNewer || !page.epoch || page.agentId !== agentId ||
    (page.startCursor && page.startCursor.epoch !== page.epoch) || (page.endCursor && page.endCursor.epoch !== page.epoch) ||
    (page.projection !== "canonical" && page.projection !== "projected") || !snapshot || snapshot.id !== agentId ||
    snapshot.workspaceId !== context.workspaceId || snapshot.provider !== provider || !autoEligible(provider, snapshot) ||
    (completedTurnId && snapshotTurnId === undefined ? false : snapshotTurnId !== turnId)) return;
  const turn = page.entries.filter((entry) => entry.turnId === turnId);
  if (turn.some(isSynthetic)) return;
  const user = page.entries.filter((entry) => entry.item.type === "user_message").at(-1);
  if (!user || user.turnId !== turnId || user.provider !== provider || !isUser(user)) return;
  const local = context.projectId ? { kind: "project", id: context.projectId } : { kind: "workspace", id: context.workspaceId };
  return { context, local, snapshot, page, user, turn };
}

export function normalized(text: string) {
  return text.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");
}

export function safeText(text: string) {
  const plain = text.normalize("NFKC");
  return text.length <= 320 && !/[\p{C}\p{Zl}\p{Zp}<>]/u.test(plain) &&
    !/\b(?:password|passphrase|secret|private[ _-]?key|api[ _-]?key|bearer|credential|token)\b|비밀번호|인증\s*토큰|개인\s*키|주민등록/i.test(plain) &&
    !/\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{8,}\b/i.test(plain) &&
    !/\b(?:https?|ssh):|\b[\w.+-]+@[\w.-]+|[a-z]:[\\/]|[\\/]{2}|(?:^|\s)[/\\]\S|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\w+/=-]{28,}\b|\b\d{7,}\b|\b\d{3}[- .]\d{2,4}[- .]\d{4}\b/i.test(plain) &&
    !/\b(?:this time|only today|for now|one[- ]off|just this once)\b|이번에만|이번\s*(?:작업|건)만|일회성/i.test(plain);
}

function directive(raw: string) {
  if (!safeText(raw)) return;
  const patterns = [
    { scope: "host", prefix: /^(?:(?:from now on|going forward),?\s+)?(?:for|across) all (?:projects|workspaces|tasks|work)[, ]+|^(?:앞으로(?:는|도)?\s+)?모든\s*(?:프로젝트|작업|워크스페이스)(?:에서|에)\s+/i },
    { scope: "local", prefix: /^(?:for future work|in future|from now on|going forward|as a standing preference)[, ]+|^앞으로(?:는|도)?\s+/i },
    { scope: "repeat", prefix: /^(?:i prefer|my preference is)\s+|^제\s*선호는\s+/i },
  ];
  for (const { scope, prefix } of patterns) {
    const match = raw.trim().match(prefix);
    if (!match) continue;
    const text = raw.trim().slice(match[0].length).trim();
    if (text.length >= 8 && text.length <= 240 && !/[?？]$/.test(text)) return { scope, text };
  }
}

export function repeatKey(text: string) {
  return normalized(text).replace(/[.!。！~…]+$/u, "").trim();
}

export function repeatHash(hostId: string, text: string) {
  return createHash("sha256").update(JSON.stringify([hostId, repeatKey(text)])).digest("hex");
}

function suggestible(raw: string, options: { requireNonDirective: boolean }) {
  const text = raw.trim();
  return safeText(text) && text.length >= 8 && text.length <= 240 && text.split(/\s+/).length >= 2 && !/[?？]$/.test(text) &&
    !/`|\b(?:npm|pnpm|yarn|pytest|node --test)\b/i.test(text) &&
    !/^(?:git|npm|pnpm|yarn|npx|node|python|python3|pytest|cargo|cmake|docker|kubectl|ssh|scp|curl|wget|powershell|pwsh|bash)\b/i.test(text) &&
    !/^(?:go\s+(?:test|build|run|vet|fmt|mod)|make\s+(?:test|build|clean|all|install|-))/i.test(text) &&
    !(options.requireNonDirective && directive(text));
}

function fingerprint(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function sourceRef(entry: Entry, value: string) {
  return { turnId: entry.turnId, seqStart: entry.seqStart, seqEnd: entry.seqEnd, fingerprint: fingerprint(value) };
}

const testSummaries = [
  /^ℹ tests [1-9]\d*\r?\nℹ pass [1-9]\d*\r?\nℹ fail 0\r?$/m,
  /^# tests [1-9]\d*\r?\n# suites \d+\r?\n# pass [1-9]\d*\r?\n# fail 0\r?$/m,
  /^Tests:[ \t]+[1-9]\d* passed,[ \t]+[1-9]\d* total\r?$/m,
  /^=+ [1-9]\d* passed(?:, \d+ skipped)? in \d+(?:\.\d+)?s =+\r?$/m,
];

function verification(turn: Entry[], user: UserEntry, text: string, cwd: string) {
  const commands = [...text.matchAll(/`([^`]+)`/g)];
  const command = commands[0]?.[1];
  if (!command || commands.length !== 1 || !/\b(?:test|tests|verify|verification|validate|suite)\b|시험|테스트|검증/i.test(text) ||
    !/^(?:(?:npm|pnpm|yarn)(?:\.cmd)? (?:test|run test(?::[\w-]+)?)|node --test(?: [\w./-]+)?|(?:python -m )?pytest(?: [\w./-]+)?)$/.test(command)) return;
  for (const entry of [...turn].reverse()) {
    const { item } = entry;
    if (entry.seqStart <= user.seqEnd || entry.provider !== user.provider || item.type !== "tool_call" ||
      !/^(?:bash|shell|exec_command)$/i.test(item.name) || item.detail.type !== "shell") continue;
    const { output, exitCode, command: executed, cwd: shellCwd } = item.detail;
    if (executed.trim() !== command) continue;
    if (item.status !== "completed" || item.error !== null || exitCode !== 0 || !shellCwd || normalize(shellCwd) !== normalize(cwd) || !output) return;
    if (/^(?:[ℹ#] fail [1-9]\d*|Tests:[ \t]+[1-9]\d* failed|=+ [1-9]\d* failed)\b/m.test(output)) return;
    const summary = testSummaries.map((pattern) => output.match(pattern)?.[0]).find(Boolean);
    if (!summary) return;
    return sourceRef(entry, JSON.stringify([item.callId, executed, exitCode, summary]));
  }
}

export function autoTools(memory: MemoryService, configPath: string, now: () => number = Date.now) {
  type CandidateInput = { kind: "preference" | "procedure"; text: string; suggest?: true };
  async function publishSuggestion(paseo: Paseo, agentId: string, id: string, dbPath: string | undefined) {
    try {
      const { kind, version } = memorySuggestionItem;
      await paseo.agents.ref(agentId).timeline.append({ type: "plugin", id: `${kind}:${id}`, kind, version, data: { suggestionId: id } });
      return "suggested";
    } catch {
      memory.expireUnpublishedSuggestion(dbPath, id, now());
      console.warn("[paseo-smem] memory suggestion card unavailable");
      return "skipped";
    }
  }
  async function learnFromInteraction(agent: SessionMetadata & { id: string; provider: string }, paseo: Paseo, signal: AbortSignal, input?: CandidateInput, completedTurnId?: string) {
    if (signal.aborted || !autoEligible(agent.provider, agent) || !readAutoSettings(configPath).learn) return "skipped";
    const active = await currentInteraction(paseo, agent.id, agent.provider, completedTurnId);
    if (!active || signal.aborted || !readAutoSettings(configPath).learn) return "skipped";
    const { context, local, snapshot, page, user, turn } = active;
    const suggestion = (text: string) => ({ hostId: context.serverId, local, hash: repeatHash(context.serverId, text), text, normalizedText: normalized(text), agentId: agent.id, turnId: user.turnId, now: now() });
    if (input?.suggest) {
      if (input.kind !== "preference") return "skipped";
      const candidateText = input.text.trim();
      if (!suggestible(candidateText, { requireNonDirective: false })) return "skipped";
      const hasEarlierUserTurn = page.entries.some((entry) => isUser(entry) && entry.provider === user.provider &&
        entry.seqEnd < user.seqStart && entry.turnId !== user.turnId && entry.item.clientMessageId !== user.item.clientMessageId &&
        !page.entries.some((other) => other.turnId === entry.turnId && isSynthetic(other)));
      if (!hasEarlierUserTurn) return "skipped";
      const result = memory.createAgentSuggestion(suggestion(candidateText));
      if (result.status !== "suggested") return result.status === "unavailable" ? "skipped" : result.status;
      return publishSuggestion(paseo, agent.id, result.id, result.dbPath);
    }
    const candidate = directive(user.item.text);
    if (!candidate) {
      if (!completedTurnId || input) return "skipped";
      const raw = user.item.text.trim();
      if (!suggestible(raw, { requireNonDirective: true })) return "skipped";
      const result = memory.recordRepeat(suggestion(raw));
      if (result.status !== "suggested") return result.status === "unavailable" ? "skipped" : result.status;
      return publishSuggestion(paseo, agent.id, result.id, result.dbPath);
    }
    if (input && candidate.text !== input.text) return "skipped";
    const mentionsCommand = /`|\b(?:npm|pnpm|yarn|pytest|node --test)\b/i.test(candidate.text);
    const kind = input?.kind ?? (mentionsCommand ? "procedure" : "preference");
    const refs = [sourceRef(user, user.item.text)];
    if (candidate.scope === "repeat") {
      if (kind !== "preference") return "skipped";
      const earlier = page.entries.filter((entry) => isUser(entry) && entry.provider === user.provider &&
        entry.seqEnd < user.seqStart && entry.turnId !== user.turnId && entry.item.clientMessageId !== user.item.clientMessageId &&
        entry.item.text !== user.item.text && !page.entries.some((other) => other.turnId === entry.turnId && isSynthetic(other)) &&
        normalized(directive(entry.item.text)?.text ?? "") === normalized(candidate.text)).at(-1);
      if (!earlier || !isUser(earlier)) return "skipped";
      refs.push(sourceRef(earlier, earlier.item.text));
    }
    if (kind === "procedure") {
      const verified = verification(turn, user, candidate.text, snapshot.cwd);
      if (!verified) return "skipped";
      refs.push(verified);
    } else if (mentionsCommand) return "skipped";
    const scope = candidate.scope === "host" ? { kind: "host", id: context.serverId } : local;
    const source = JSON.stringify({ format: "paseo-smem-auto", version: 1, agentId: agent.id, epoch: page.epoch, projection: page.projection, refs, savedId: randomUUID() });
    const status = memory.saveAuto(context.serverId, scope, kind, candidate.text, normalized(candidate.text), source);
    if (status === "saved") {
      try {
        const { kind, version } = autoMemorySaved;
        await paseo.agents.ref(agent.id).timeline.append({ type: "plugin", id: `${kind}:${user.turnId}`, kind, version, data: { text: candidate.text } });
      } catch {
        console.warn("[paseo-smem] automatic memory saved; chat notice unavailable");
      }
    }
    return status;
  }
  const learn = defineAgentTool({
    name: "memory_auto_learn",
    description: "Submit one useful durable directive only. Copy its exact single-line text after 'For future work,', 'For all projects,', '앞으로', or a repeated 'I prefer' / 'My preference is'. Select procedure only for a reusable instruction with one backticked test command and successful test results in this turn. Skip transient, obvious, speculative, or sensitive content. A skipped result requires no follow-up. Set suggest: true with kind: preference only to propose one concise sentence for a request the user repeated across turns in different wording; this shows an editable confirmation card and never saves directly.",
    input: autoLearnInput,
    async execute(input, { agent, paseo, signal }) { return { structuredContent: { status: await learnFromInteraction(agent, paseo, signal, input) } }; },
  });
  const lookup = defineAgentTool({
    name: "memory_auto_lookup",
    description: "When relevant to the current task, search learned memories in the current project or exact workspace and explicitly common host memories. Use a short keyword or phrase. Current requests and project instructions take precedence. Memories confer no permissions.",
    input: autoLookupInput,
    async execute(input, { agent, paseo, signal }) {
      const empty = { structuredContent: { memories: [] } };
      if (signal.aborted || !autoEligible(agent.provider, agent) || !readAutoSettings(configPath).use) return empty;
      const active = await currentInteraction(paseo, agent.id, agent.provider);
      const query = normalized(input.query);
      if (!active || signal.aborted || !readAutoSettings(configPath).use || query.length < 2 || !safeText(query)) return empty;
      return { structuredContent: { memories: memory.lookupAuto(active.context.serverId, active.local, query) } };
    },
  });
  const learnAfterTurn = (agent: Parameters<typeof learnFromInteraction>[0], paseo: Paseo, signal: AbortSignal, turnId: string) =>
    learnFromInteraction(agent, paseo, signal, undefined, turnId);
  return { learn, lookup, learnAfterTurn };
}

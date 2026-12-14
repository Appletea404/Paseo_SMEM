import { createHash, randomUUID } from "node:crypto";
import { normalize } from "node:path";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { autoLearnInput, autoLookupInput, autoMemorySaved, defaultStyleRules, memorySuggestionItem, type StyleRules } from "../shared/contracts.ts";
import { session } from "./context.ts";
import type { MemoryService } from "./memory.ts";
import { readRuntimeConfig } from "./runtime.ts";
import { matchedTrigger, styleKey } from "./style.ts";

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
  let page = await handle.timeline.refetch({ projection: "canonical", direction: "tail", limit: 48 });
  if (page.entries.length === 48 && !page.entries.some((entry) => entry.item.type === "user_message" && entry.turnId === turnId)) {
    // A turn with many tool calls can push the triggering message out of the tail.
    const wholeTurn = { projection: "canonical", direction: "tail", limit: 1, wholeTurns: true } as const;
    page = await handle.timeline.refetch(wholeTurn);
  }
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
    !/\b(?:password|passphrase|secret|private[ _-]?key|api[ _-]?key|bearer|credential|token)\b|비밀\s*번호|비번|패스워드|인증\s*(?:토큰|번호)|(?:개인|API)\s*키|주민등록/i.test(plain) &&
    !/\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|ASIA)[\w-]{8,}\b/i.test(plain) &&
    !/\b(?:https?|ssh):|\b[\w.+-]+@[\w.-]+|[a-z]:[\\/]|[\\/]{2}|(?:^|\s)[/\\]\S|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\w+/=-]{28,}\b|\b\d{7,}\b|\b\d{3}[- .]\d{2,4}[- .]\d{4}\b/i.test(plain) &&
    !/\b(?:this time|only today|for now|one[- ]off|just this once|do not (?:save|remember))\b|이번(?:에)?만|이번\s*(?:작업|건|답변|대화|요청|세션)(?:에|에서)?만|오늘만|지금만|일회성|(?:기억|저장|학습|기록)\s*하지\s*(?:마|말)|(?:저장|기억)\s*금지/i.test(plain);
}

function directive(raw: string, rules: StyleRules) {
  if (!safeText(raw)) return;
  const value = raw.trim();
  const trigger = matchedTrigger(value, rules.triggers);
  const remaining = trigger ? value.slice(trigger.length).replace(/^[\s,:，：]+/, "") : value;
  const host = remaining.match(/^(?:(?:from now on|going forward),?\s+)?(?:for|across) all (?:projects|workspaces|tasks|work)[, ]+|^모든\s*(?:프로젝트|작업|워크스페이스)(?:에서|에)[\s,:，：]+/i);
  const local = remaining.match(/^(?:for future work|in future|from now on|going forward|as a standing preference)[, ]+/i);
  const repeat = remaining.match(/^(?:i prefer|my preference is)\s+|^제\s*선호는\s+/i);
  if (!trigger && !host && !local && !repeat) return;
  const scope = host ? "host" : trigger || local ? "local" : "repeat";
  const text = remaining.slice((host ?? local ?? repeat)?.[0].length ?? 0).trim();
  if (!text || text.length > 240 || !safeText(text) || /[?？]|(?:인가요|일까|할까요|될까요|어떻게 될지)[.!~]*$/.test(text)) return;
  if (trigger && /^(?:\d+\s*(?:년|개월|주|일|시간|분)|며칠|얼마나|언제|어떻게|무엇|뭘|할\s*일|해야\s*할\s*일|예정된|남은\s*일정)/.test(text)) return;
  const style = styleKey(text);
  if (text.length < 8 && !style) return;
  return { scope, text, style };
}

export function repeatKey(text: string) {
  return normalized(text).replace(/[.!。！~…]+$/u, "").trim();
}

export function repeatHash(hostId: string, text: string) {
  const key = styleKey(text);
  return createHash("sha256").update(JSON.stringify([hostId, key ? ["style", key] : repeatKey(text)])).digest("hex");
}

function suggestible(raw: string) {
  const text = raw.trim();
  return safeText(text) && text.length <= 240 && (Boolean(styleKey(text)) || (text.length >= 8 && text.split(/\s+/).length >= 2)) && !/[?？]/.test(text) &&
    !/`|\b(?:npm|pnpm|yarn|pytest|node --test)\b/i.test(text) &&
    !/^(?:git|npm|pnpm|yarn|npx|node|python|python3|pytest|cargo|cmake|docker|kubectl|ssh|scp|curl|wget|powershell|pwsh|bash)\b/i.test(text) &&
    !/^(?:go\s+(?:test|build|run|vet|fmt|mod)|make\s+(?:test|build|clean|all|install|-))/i.test(text);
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
    const config = readRuntimeConfig(configPath);
    if (!active || signal.aborted || !config.autoMemory?.learn) return "skipped";
    const rules = config.styleRules ?? defaultStyleRules;
    const { context, local, snapshot, page, user, turn } = active;
    const suggestion = (text: string) => ({ hostId: context.serverId, local, hash: repeatHash(context.serverId, text), text, normalizedText: normalized(text), agentId: agent.id, turnId: user.turnId, now: now() });
    async function notice(text: string) {
      try {
        const { kind, version } = autoMemorySaved;
        await paseo.agents.ref(agent.id).timeline.append({ type: "plugin", id: `${kind}:${user.turnId}`, kind, version, data: { text } });
      } catch {
        console.warn("[paseo-smem] automatic memory saved; chat notice unavailable");
      }
    }
    const candidate = directive(user.item.text, rules);
    if (input?.suggest) {
      if (input.kind !== "preference" || rules.repeatMode === "off" || candidate) return "skipped";
      const candidateText = input.text.trim();
      if (!suggestible(candidateText) || styleKey(user.item.text)) return "skipped";
      const hasEarlierUserTurn = page.entries.some((entry) => isUser(entry) && entry.provider === user.provider &&
        entry.seqEnd < user.seqStart && entry.turnId !== user.turnId && entry.item.clientMessageId !== user.item.clientMessageId &&
        !page.entries.some((other) => other.turnId === entry.turnId && isSynthetic(other)));
      if (!hasEarlierUserTurn) return "skipped";
      const result = memory.createAgentSuggestion(suggestion(candidateText));
      if (result.status !== "suggested") return result.status === "unavailable" ? "skipped" : result.status;
      return publishSuggestion(paseo, agent.id, result.id, result.dbPath);
    }
    if (!candidate || (candidate.scope === "repeat" && candidate.style)) {
      if (!completedTurnId || input || rules.repeatMode === "off") return "skipped";
      const raw = candidate?.text ?? user.item.text.trim();
      if (!suggestible(raw) || matchedTrigger(raw, rules.triggers)) return "skipped";
      const result = memory.recordRepeat(suggestion(raw), rules.threshold, rules.repeatMode === "auto" && Boolean(styleKey(raw)));
      if (result.status === "saved") await notice(raw);
      if (result.status !== "suggested") return result.status === "unavailable" ? "skipped" : result.status;
      return publishSuggestion(paseo, agent.id, result.id, result.dbPath);
    }
    if (input && candidate.text !== input.text) return "skipped";
    const mentionsCommand = /`|\b(?:npm|pnpm|yarn|pytest|node --test)\b/i.test(candidate.text);
    const kind = input?.kind ?? (mentionsCommand ? "procedure" : "preference");
    const refs = [sourceRef(user, user.item.text)];
    if (candidate.scope === "repeat") {
      if (kind !== "preference" || rules.repeatMode === "off") return "skipped";
      const earlier = page.entries.filter((entry) => isUser(entry) && entry.provider === user.provider &&
        entry.seqEnd < user.seqStart && entry.turnId !== user.turnId && entry.item.clientMessageId !== user.item.clientMessageId &&
        entry.item.text !== user.item.text && !page.entries.some((other) => other.turnId === entry.turnId && isSynthetic(other)) &&
        normalized(directive(entry.item.text, rules)?.text ?? "") === normalized(candidate.text)).at(-1);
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
    const status = memory.saveAuto(context.serverId, scope, candidate.style ? "style" : kind, candidate.text, normalized(candidate.text), source);
    if (status === "saved") await notice(candidate.text);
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

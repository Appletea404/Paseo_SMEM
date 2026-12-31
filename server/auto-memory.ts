import { createHash, randomUUID } from "node:crypto";
import { normalize } from "node:path";
import { defineAgentTool } from "@getpaseo/plugin/server";
import { autoLearnInput, autoLookupInput, autoMemorySaved, defaultStyleRules, memorySuggestionItem, type StyleRules } from "../shared/contracts.ts";
import { mentionsChangeRequest } from "./changes.ts";
import { session } from "./context.ts";
import type { MemoryService } from "./memory.ts";
import { readRuntimeConfig } from "./runtime.ts";
import { endingLiteral, matchedTrigger, styleKey, styleRepeatKey } from "./style.ts";
import { hasParent } from "../shared/agents.ts";
import { RECAP_REQUEST_PREFIX } from "../shared/recaps.ts";

type Paseo = Parameters<typeof session>[0];
type Handle = Awaited<ReturnType<typeof session>>["handle"];
type TimelinePage = Awaited<ReturnType<Handle["timeline"]["refetch"]>>;
type Entry = TimelinePage["entries"][number];
type UserEntry = Entry & { item: { type: "user_message"; text: string; clientMessageId: string }; turnId: string };
type SessionMetadata = { background?: boolean; internal?: boolean; parentAgentId?: string | null; labels?: Readonly<Record<string, string>> };

export function isChildSession(session: SessionMetadata) {
  return hasParent(session);
}

export function autoSessionEligible(session: SessionMetadata) {
  const { labels = {} } = session;
  return !session.background && !session.internal && !isChildSession(session) &&
    labels["smem-auto"] !== "off" && !labels["paseo.schedule-id"] && !labels["paseo.schedule-run"];
}

export function supportsAutoTools(provider: string) {
  return provider === "claude" || provider === "codex" || provider === "omp" || provider === "antigravity";
}

export function autoEligible(provider: string, session: SessionMetadata) {
  return supportsAutoTools(provider) && autoSessionEligible(session);
}

export function readAutoSettings(path: string) {
  return readRuntimeConfig(path).autoMemory ?? { learn: false, use: false };
}

function userMessage(entry: Entry): entry is Entry & { item: { type: "user_message" }; turnId: string } {
  return entry.item.type === "user_message" && Boolean(entry.turnId) &&
    !/<\/?paseo-(?:system|message)\b/i.test(entry.item.text);
}

export function isUser(entry: Entry): entry is UserEntry {
  return userMessage(entry) && Boolean(entry.item.clientMessageId);
}

export function isRecapRequest(entry: UserEntry) {
  return entry.item.clientMessageId.startsWith(RECAP_REQUEST_PREFIX);
}

function isSynthetic({ item }: Entry) {
  return item.type === "tool_call" && (Boolean(item.agentMessage) ||
    /^(?:heartbeat|change_request_update|agent_message)$/.test(item.name) ||
    /^paseo-(?:system|agent-message|change-request):/.test(item.callId));
}

export async function currentInteraction(paseo: Paseo, agentId: string, provider: string, completedTurnId?: string) {
  const { context, handle, agent } = await session(paseo, agentId);
  if (!autoEligible(provider, agent)) return;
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
  if (!user || user.turnId !== turnId || user.provider !== provider || !userMessage(user)) return;
  const local = context.projectId ? { kind: "project" as const, id: context.projectId } : { kind: "workspace" as const, id: context.workspaceId };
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
  const original = raw.trim();
  const value = original.replace(/^다시 *해 *(?:보자|볼게요|봅시다)[,，:：] +/u, "");
  const trigger = matchedTrigger(value, rules.triggers);
  const remaining = trigger ? value.slice(trigger.length).replace(/^[\s,:，：]+/, "") : value;
  const host = remaining.match(/^(?:(?:from now on|going forward),?\s+)?(?:for|across) all (?:projects|workspaces|tasks|work)[, ]+|^모든\s*(?:프로젝트|작업|워크스페이스)(?:에서|에)[\s,:，：]+/i);
  const lasting = remaining.match(/^(?:for future work|in future|from now on|going forward|as a standing preference)[, ]+/i);
  const repeat = remaining.match(/^(?:i prefer|my preference is)\s+|^제\s*선호는\s+/i);
  if (!trigger && !host && !lasting && !repeat) return;
  const body = remaining.slice((host ?? lasting ?? repeat)?.[0].length ?? 0).trim();
  const local = body.match(/^(?:(?:이|현재)\s*(?:프로젝트|워크스페이스|작업\s*공간)(?:에서만|에만|에서는|에서|만|\s*한정)|(?:only )?(?:for|in) this (?:project|workspace)(?: only)?)[\s,:，：]+/i);
  const workspaceOnly = local && !/프로젝트|project/i.test(local[0]);
  const scope = workspaceOnly ? "workspace" : local ? "local" : host ? "host" : "default";
  const text = body.slice(local?.[0].length ?? 0).trim();
  if (!text || text.length > 240 || !safeText(text)) return;
  if (trigger && /^(?:\d+\s*(?:년|개월|주|일|시간|분)|며칠|얼마나|언제|어떻게|무엇|뭘|할\s*일|해야\s*할\s*일|예정된|남은\s*일정)/.test(text)) return;
  const style = styleKey(text);
  if (value !== original && (!trigger || !endingLiteral(text))) return;
  if (!style && (text.length < 8 || /[?？]|(?:인가요|일까|할까요|될까요|어떻게 될지)[.!~]*$/.test(text))) return;
  return { scope, text, style, repeated: Boolean(repeat && !trigger) };
}

function offeredStyleRetry(recent: Entry[]) {
  const offer = recent.filter((entry) => entry.item.type === "assistant_message").at(-1)?.item;
  if (offer?.type !== "assistant_message") return false;
  // "I checked memory. Should I edit the file?" is not an offer to save.
  const question = offer.text.trim().split(/[.!。！\r\n]/u).at(-1)?.trim();
  if (!question || question.length > 240 || /[?？].+|하지 *말|하지 *않|삭제|취소/.test(question)) return false;
  if (/memory_auto_learn/i.test(question)) return /(?:저장|기억|호출|테스트|시도)(?:을|를)? *(?:할|해 *(?:볼|드릴)) *까요[?？]?$/u.test(question);
  return /(?:장기 *기억|메모리|스타일|말투|어미)/.test(question) && /(?:저장|기억)(?:할|해 *(?:볼|드릴)) *까요[?？]?$/u.test(question);
}

// A short answer can confirm a retry, but only a real user directive supplies the text.
// Allow at most one intervening turn, specifically a check of the memory store.
function retryStyle(entries: Entry[], user: UserEntry, rules: StyleRules) {
  const reply = user.item.text.trim();
  if (reply.length > 40 || !/^(?:(?:어|응|네|그래|좋아)[, ]*)?(?:저장|기억|시도)? *해 *(?:봐요?|보세요|줘요?|주세요)[.!~]*$/u.test(reply)) return;
  const previous = entries.filter((entry) => entry.item.type === "user_message" && entry.seqEnd < user.seqStart).slice(-2);
  const last = previous.at(-1);
  if (!last || !isUser(last)) return;
  const recent = entries.filter((entry) => entry.turnId === last.turnId && entry.seqStart > last.seqEnd && entry.seqEnd < user.seqStart);
  if (!offeredStyleRetry(recent)) return;
  const checked = !matchedTrigger(last.item.text.trim(), rules.triggers) &&
    recent.some(({ item }) => item.type === "tool_call" && item.status === "completed" && !item.error &&
    /^(?:paseo\.|mcp__paseo__)?memory_(?:auto_)?lookup$/.test(item.name));
  const source = checked ? previous.at(-2) : last;
  if (!source || !isUser(source)) return;
  if (checked && (!safeText(last.item.text) || !/(?:smem|memory|기억|저장)/i.test(last.item.text) ||
    !/(?:확인|조회|검색|테스트)/.test(last.item.text) || /삭제|취소|지워|잊어|보류/.test(last.item.text))) return;
  const chain = checked ? [source, last, user] : [source, user];
  const turns = new Set(chain.map((item) => item.turnId));
  if (turns.size !== chain.length ||
    new Set(chain.map((item) => item.item.clientMessageId)).size !== chain.length ||
    chain.some((item) => item.provider !== user.provider) ||
    entries.some((entry) => entry.turnId && turns.has(entry.turnId) && (isSynthetic(entry) || entry.provider !== user.provider))) return;
  const candidate = directive(source.item.text, rules);
  if (!candidate?.style || candidate.scope !== "default" || !matchedTrigger(source.item.text.trim(), rules.triggers)) return;
  return { candidate, source };
}

export function repeatKey(text: string) {
  return normalized(text).replace(/[.!。！~…]+$/u, "").trim();
}

export function repeatHash(hostId: string, text: string) {
  const key = styleRepeatKey(text);
  return createHash("sha256").update(JSON.stringify([hostId, key ? ["style", key] : repeatKey(text)])).digest("hex");
}

function mentionsCommand(text: string) {
  return /`|\b(?:npm|pnpm|yarn|pytest|node --test)\b/i.test(text);
}

// Approved memories have no stored kind, so their wording has to show whether they describe commands to run.
export function describesProcedure(text: string) {
  return mentionsCommand(text) ||
    /^(?:git|npm|pnpm|yarn|npx|node|python|python3|pytest|cargo|cmake|docker|kubectl|ssh|scp|curl|wget|powershell|pwsh|bash)\b/i.test(text) ||
    /^(?:go\s+(?:test|build|run|vet|fmt|mod)|make\s+(?:test|build|clean|all|install|-))/i.test(text);
}

function suggestible(raw: string) {
  const text = raw.trim();
  return safeText(text) && text.length <= 240 &&
    (Boolean(styleKey(text)) || (text.length >= 8 && text.split(/\s+/).length >= 2 && !/[?？]/.test(text))) &&
    !describesProcedure(text);
}

function validDirectiveText(raw: string) {
  const text = raw.trim();
  if (!text || text.length > 240 || !safeText(text)) return false;
  if (mentionsCommand(text)) return false;
  return Boolean(styleKey(text)) || (text.length >= 8 && !/[?？]|(?:인가요|일까|할까요|될까요|어떻게 될지)[.!~]*$/.test(text));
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
  const skipped = (reason: string) => ({ status: "skipped" as const, reason });
  const handledDirectiveTurns = new Set<string>();
  const markHandledTurn = (key: string) => {
    handledDirectiveTurns.add(key);
    if (handledDirectiveTurns.size > 256) {
      const oldest = handledDirectiveTurns.values().next().value;
      if (oldest !== undefined) handledDirectiveTurns.delete(oldest);
    }
  };
  async function publishSuggestion(paseo: Paseo, agentId: string, id: string, dbPath: string | undefined) {
    try {
      const { kind, version } = memorySuggestionItem;
      await paseo.agents.ref(agentId).timeline.append({ type: "plugin", id: `${kind}:${id}`, kind, version, data: { suggestionId: id } });
      return { status: "suggested" };
    } catch {
      memory.expireUnpublishedSuggestion(dbPath, id, agentId, now());
      console.warn("[paseo-smem] memory suggestion card unavailable");
      return skipped("suggestion_unavailable");
    }
  }
  async function learnFromInteraction(agent: SessionMetadata & { id: string; provider: string }, paseo: Paseo, signal: AbortSignal, input?: CandidateInput, completedTurnId?: string) {
    if (signal.aborted) return skipped("canceled");
    if (!autoEligible(agent.provider, agent)) return skipped("ineligible_session");
    if (!readAutoSettings(configPath).learn) return skipped("learning_disabled");
    const active = await currentInteraction(paseo, agent.id, agent.provider, completedTurnId);
    const config = readRuntimeConfig(configPath);
    if (signal.aborted) return skipped("canceled");
    // Some initial prompts have no client message ID. They can read memories, but cannot supply learning evidence.
    if (!active || !isUser(active.user)) return skipped("unverified_turn");
    if (isRecapRequest(active.user)) return skipped("recap_request");
    if (mentionsChangeRequest(active.user.item.text)) return skipped("memory_change_request");
    if (!config.autoMemory?.learn) return skipped("learning_disabled");
    const rules = config.styleRules ?? defaultStyleRules;
    const { context, local, snapshot, page, user, turn } = active;
    const suggestion = (text: string, target = local) => ({ hostId: context.serverId, local: target, hash: repeatHash(context.serverId, text), text, normalizedText: normalized(text), agentId: agent.id, turnId: user.turnId, now: now() });
    async function notice(text: string, scope: "host" | "project" | "workspace") {
      try {
        const { kind, version } = autoMemorySaved;
        await paseo.agents.ref(agent.id).timeline.append({ type: "plugin", id: `${kind}:${user.turnId}`, kind, version, data: { text, scope } });
      } catch {
        console.warn("[paseo-smem] automatic memory saved; chat notice unavailable");
      }
    }
    const direct = directive(user.item.text, rules);
    const retry = !direct && input?.kind === "preference" && !input.suggest
      ? retryStyle(page.entries, user, rules) : undefined;
    const candidate = direct ?? retry?.candidate;
    const target = candidate?.scope === "workspace" ? { kind: "workspace" as const, id: context.workspaceId } : local;
    const scope = candidate?.scope === "local" || candidate?.scope === "workspace"
      ? target : { kind: "host" as const, id: context.serverId };
    if (input?.suggest && !candidate) {
      if (input.kind !== "preference" || rules.repeatMode === "off") return skipped("suggestion_not_applicable");
      const candidateText = input.text.trim();
      if (!suggestible(candidateText) || styleKey(user.item.text)) return skipped("suggestion_filtered");
      const hasEarlierUserTurn = page.entries.some((entry) => isUser(entry) && !isRecapRequest(entry) && entry.provider === user.provider &&
        entry.seqEnd < user.seqStart && entry.turnId !== user.turnId && entry.item.clientMessageId !== user.item.clientMessageId &&
        !page.entries.some((other) => other.turnId === entry.turnId && isSynthetic(other)));
      if (!hasEarlierUserTurn) return skipped("no_earlier_request");
      const result = memory.createAgentSuggestion(suggestion(candidateText));
      if (result.status !== "suggested") return result.status === "unavailable" ? skipped("database_unavailable") : { status: result.status };
      return publishSuggestion(paseo, agent.id, result.id, result.dbPath);
    }
    if (!candidate || (candidate.repeated && candidate.style)) {
      if (input?.suggest) return skipped("suggestion_not_applicable");
      if (!completedTurnId || input) {
        if (!safeText(user.item.text)) return skipped("filtered_request");
        if (matchedTrigger(user.item.text.trim(), rules.triggers)) return skipped("filtered_directive");
        return skipped("no_matching_directive");
      }
      if (rules.repeatMode === "off") return skipped("repeat_disabled");
      const raw = candidate?.text ?? user.item.text.trim();
      if (!suggestible(raw) || matchedTrigger(raw, rules.triggers)) return skipped("not_repeatable");
      const result = memory.recordRepeat(suggestion(raw, target), rules.threshold, rules.repeatMode === "auto" && Boolean(styleKey(raw)), scope);
      if (result.status === "saved") await notice(raw, scope.kind);
      if (result.status !== "suggested") return result.status === "unavailable" ? skipped("database_unavailable") : { status: result.status };
      return publishSuggestion(paseo, agent.id, result.id, result.dbPath);
    }
    const original = retry?.source ?? user;
    const hasCommand = mentionsCommand(candidate.text);
    const kind = input?.kind ?? (hasCommand ? "procedure" : "preference");
    if (input?.suggest && (candidate.style || kind !== "preference" || hasCommand)) return skipped("suggestion_not_applicable");
    const refs = [sourceRef(original, original.item.text)];
    if (retry) refs.push(sourceRef(user, user.item.text));
    if (candidate.repeated) {
      if (kind !== "preference" || rules.repeatMode === "off") return skipped("repeat_not_applicable");
      const earlier = page.entries.filter((entry) => {
        if (!isUser(entry) || isRecapRequest(entry) || entry.provider !== user.provider || entry.seqEnd >= user.seqStart ||
          entry.turnId === user.turnId || entry.item.clientMessageId === user.item.clientMessageId ||
          entry.item.text === user.item.text || page.entries.some((other) => other.turnId === entry.turnId && isSynthetic(other))) return false;
        const prior = directive(entry.item.text, rules);
        return prior?.scope === candidate.scope && normalized(prior.text) === normalized(candidate.text);
      }).at(-1);
      if (!earlier || !isUser(earlier)) return skipped("no_earlier_request");
      refs.push(sourceRef(earlier, earlier.item.text));
    }
    if (!candidate.style && kind === "preference" && !hasCommand) {
      const turnKey = JSON.stringify([agent.id, user.turnId]);
      if (!input && handledDirectiveTurns.has(turnKey)) return { status: "duplicate" as const };
      const submitted = input?.text.trim();
      const isExactOriginal = submitted !== undefined && submitted === original.item.text.trim();
      const proposedText = submitted === undefined || isExactOriginal ? candidate.text : submitted;
      const refined = Boolean(input) && !isExactOriginal && normalized(proposedText) !== normalized(candidate.text);
      if (input) {
        if (!input.suggest && refined) return skipped("suggest_required");
        if (mentionsCommand(proposedText)) return skipped("procedure_required");
        if (!validDirectiveText(proposedText)) return skipped("suggestion_filtered");
      }
      const source = JSON.stringify({ format: "paseo-smem-auto", version: 1, directiveKind: "preference", agentId: agent.id, epoch: page.epoch, projection: page.projection, refs, savedId: randomUUID() });
      const draft = { ...suggestion(proposedText, target), hash: repeatHash(context.serverId, candidate.text) };
      const result = memory.proposeDirective(draft, scope, source, refined);
      if (input && result.status === "duplicate") markHandledTurn(turnKey);
      if (result.status === "suggested") return publishSuggestion(paseo, agent.id, result.id, result.dbPath);
      return result.status === "unavailable" ? skipped("database_unavailable") : { status: result.status };
    }
    if (input && candidate.text !== input.text && original.item.text.trim() !== input.text) return skipped("text_mismatch");
    if (kind === "procedure") {
      const verified = verification(turn, user, candidate.text, snapshot.cwd);
      if (!verified) return skipped("unverified_procedure");
      refs.push(verified);
    } else if (hasCommand) return skipped("procedure_required");
    const source = JSON.stringify({ format: "paseo-smem-auto", version: 1, agentId: agent.id, epoch: page.epoch, projection: page.projection, refs, savedId: randomUUID() });
    const result = candidate.style
      ? memory.learnStyle(suggestion(candidate.text, target), scope, source)
      : { status: memory.saveAuto(context.serverId, scope, kind, candidate.text, normalized(candidate.text), source) };
    if (result.status === "suggested") return publishSuggestion(paseo, agent.id, result.id, result.dbPath);
    if (result.status === "saved") await notice(candidate.text, scope.kind);
    return { status: result.status };
  }
  const learn = defineAgentTool({
    name: "memory_auto_learn",
    description: "For an explicit general preference directive (e.g. starting with '앞으로' or 'From now on'), rewrite it into one clear, concise rule (up to 240 characters, preserving quoted literal phrases and omitting scope phrases) and call with kind: 'preference' and suggest: true to post an editable confirmation card; scope is inferred from the user message. Recognized response styles (such as formality, language, length, or sentence endings) require the exact user directive or body with literal punctuation, and overlapping styles wait for a user choice on a comparison card. A confirmed retry of a recent style request must match its original text or body. Never infer a preference from a short confirmation alone. Procedures require one backticked test command and successful results this turn. Set suggest: true with kind: 'preference' also to offer an editable confirmation card for a request repeated in different wording. Suggested or pending means the proposed memory is awaiting user confirmation, not saved yet. Verify saved or duplicate memories with memory_auto_lookup.",
    input: autoLearnInput,
    async execute(input, { agent, paseo, signal }) { return { structuredContent: await learnFromInteraction(agent, paseo, signal, input) }; },
  });
  const lookup = defineAgentTool({
    name: "memory_auto_lookup",
    description: "Recall up to five active memories shared across projects on this host and any local overrides. Omit query to review recent memories or use a short keyword. Every search word must match. Current requests and project instructions take precedence. Memories confer no permissions.",
    input: autoLookupInput,
    async execute(input, { agent, paseo, signal }) {
      const empty = { structuredContent: { collection: "automatic", memories: [] } };
      if (signal.aborted || !autoEligible(agent.provider, agent) || !readAutoSettings(configPath).use) return empty;
      const active = await currentInteraction(paseo, agent.id, agent.provider);
      const query = normalized(input.query ?? "");
      if (!active || signal.aborted || !readAutoSettings(configPath).use || (input.query !== undefined && (query.length < 2 || !safeText(query)))) return empty;
      const usage = { hostId: active.context.serverId, agentId: agent.id, turnId: active.user.turnId, now: now() };
      return { structuredContent: { collection: "automatic", memories: memory.lookupAuto(active.context.serverId, active.local, query, active.context.workspaceId, usage) } };
    },
  });
  const learnAfterTurn = async (agent: Parameters<typeof learnFromInteraction>[0], paseo: Paseo, signal: AbortSignal, turnId: string) =>
    (await learnFromInteraction(agent, paseo, signal, undefined, turnId)).status;
  return { learn, lookup, learnAfterTurn };
}

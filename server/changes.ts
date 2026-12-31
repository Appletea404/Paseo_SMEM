import { defineAgentTool } from "@getpaseo/plugin/server";
import { defaultStyleRules, memoryChangeInput, memoryChangeItem } from "../shared/contracts.ts";
import { autoEligible, currentInteraction, isRecapRequest, isUser, safeText } from "./auto-memory.ts";
import type { MemoryService } from "./memory.ts";
import { readManagementSettings } from "./runtime.ts";

const MAX_REQUEST_CHARS = 500;
// Stands for removed quotes: they can name a memory, but their words are not a request.
const QUOTE = "◇";
const NOUN_KO = String.raw`(?:기억|메모리|선호(?:\s*사항)?|스타일|말투|말끝|어미|절차|지침|규칙)`;
const ITEM_KO = String.raw`(?:${NOUN_KO}|항목|내용|문구|부분|것|거|${QUOTE})(?:들)?`;
const LEAD_KO = String.raw`(?:(?:그럼|이제|그리고|혹시|네|예|응|어|좋아요?|아니요?|제발|부탁인데|미안한데|지금|먼저|방금|아까|전에|예전에|이전에|지난번에|내가|제가|네가|너의|자동(?:으로)?|` +
  String.raw`(?:(?:이|현재)\s*)?(?:호스트|프로젝트|워크스페이스|작업\s*공간|DB|SMEM|Paseo)(?:에서만|에서|에|의)?)[,\s]+)*`;
const STORED_KO = String.raw`(?:(?:저장|기억|등록|학습)\s*(?:된|한|했던|해\s*(?:둔|놓은)|되어\s*있는|돼\s*있는|하고\s*있는)|(?:장기|자동|승인|공유)(?=\s*기억))`;
const ADVERB_KO = String.raw`(?:(?:좀|다|모두|전부|전체|바로|지금|이제|완전히|그냥|꼭|즉시|제발|하나만?|한\s*개만?)\s*)*`;
const PLEASE_KO = String.raw`(?:줘요?|주세요|주십시오|주시기\s*바랍니다|주시면\s*(?:돼요|됩니다|좋겠어요|좋겠습니다))`;
const FORGET_KO = String.raw`(?:(?:삭제|제거)\s*(?:를|을)?\s*(?:좀\s*)?(?:해\s*${PLEASE_KO}|해요?|하세요|하십시오|하자|부탁(?:해요?|드려요|드립니다|합니다)?)|(?:지워|없애|잊어)\s*(?:버려\s*)?(?:${PLEASE_KO}|버려요?|요)?|(?:지우|없애|잊으)(?:세요|십시오|자))`;
const REVISE_KO = String.raw`(?:(?:수정|변경|교체|정정)\s*(?:를|을)?\s*(?:좀\s*)?(?:해\s*${PLEASE_KO}|해요?|하세요|하십시오|하자|부탁(?:해요?|드려요|드립니다|합니다)?)|(?:바꿔|바꾸어|고쳐)\s*(?:${PLEASE_KO}|요)?|(?:바꾸|고치)(?:세요|십시오|자))`;
// The stored noun must be the memory itself, not a screen, file or function that deals with memories.
const NOT_MEMORY_KO = String.raw`(?!\s*(?:들\s*)?(?:의\s*)?(?:화면|버튼|탭|기능|코드|파일|테이블|함수|로직|모듈|클래스|스키마|컬럼|설정|카드|페이지|문서|플러그인|누수|공간|용량|사용량|API|UI))`;
const SUBJECT_KO = String.raw`${LEAD_KO}${STORED_KO}\s*(?:[^.!?\n]{0,80}?\s)??${NOUN_KO}(?:들)?${NOT_MEMORY_KO}`;
const ENDED_KO = String.raw`\s*[.!~。！]*$`;
const FORGET_REQUEST_KO = new RegExp(`^${SUBJECT_KO}(?:(?:[^.!?\\n]{0,80}\\s|\\s*(?:에서|에|의|중에서?|중|,)\\s*)?${ITEM_KO})?\\s*(?:을|를|은|는|도|만)?\\s*${ADVERB_KO}${FORGET_KO}${ENDED_KO}`, "i");
const REVISE_REQUEST_KO = new RegExp(`^${SUBJECT_KO}(?:(?:[^.!?\\n]{0,80}\\s|\\s*(?:에서|에|의|중에서?|중|,)\\s*)?${ITEM_KO})?\\s*(?:을|를|은|는|도|만)?` +
  `(?:\\s*(?:(?![^.!?\\n]*[을를]\\s)[^.!?\\n]{1,120}?(?:으로|로|게|도록|라고)|${QUOTE}))?\\s*${ADVERB_KO}${REVISE_KO}${ENDED_KO}`, "i");
// "저장된 기억을 참고해서 규칙을 고쳐줘" asks for other work that uses the memories.
const USES_MEMORY_KO = /(?:읽|[을를]\s*보|확인하|조회하|검색하|찾아보|참고하|적용하|반영하|사용하|이용하|활용하)(?:고|며|면서)\s|(?:확인|조회|검색|참고|적용|반영|사용|이용|활용)해서?\s|(?:읽어|찾아|봐)서?\s|(?:바탕|기반|기준|토대)으로|(?:에|를|을)\s*(?:따라|맞춰|맞게|위해)|대로\s|처럼\s/;
const FORGET_WORD_KO = /삭제|제거|지우|지워|없애|잊어|잊으/;
const REVISE_WORD_KO = /수정|변경|교체|정정|바꿔|바꾸|고쳐|고치/;

const NOUN_EN = String.raw`(?:memor(?:y|ies)|preferences?|styles?|procedures?|instructions?|rules?)`;
const STORED_EN = String.raw`(?:saved|stored|remembered|long-term|approved|automatic)`;
const SUBJECT_EN = String.raw`(?:(?:all|the|my|your|our|that|this|these|those|any)\s+){0,2}${STORED_EN}\s+(?:[\w-]+\s+){0,4}?${NOUN_EN}` +
  String.raw`(?=\s*(?:[.!]*$|${QUOTE}|(?:about|for|that|which|where|regarding|on|with|named|called|from|in|to|so|into)\b))`;
const LEAD_EN = String.raw`^(?:(?:ok|okay|now|then|also|and|please|yes)\b,?\s*)*`;
const FORGET_WORDS_EN = "(?:forget|delete|remove|erase|discard)";
const REVISE_WORDS_EN = "(?:update|change|edit|revise|modify|replace|correct)";
const FORGET_REQUEST_EN = new RegExp(`${LEAD_EN}${FORGET_WORDS_EN}\\s+(?:${SUBJECT_EN}|(?:${QUOTE}|[\\w' -]{1,80}?)\\s+from\\s+${SUBJECT_EN})[^?\\n]*$`, "i");
const REVISE_REQUEST_EN = new RegExp(`${LEAD_EN}${REVISE_WORDS_EN}\\s+${SUBJECT_EN}[^?\\n]*$`, "i");
const FORGET_WORD_EN = new RegExp(`\\b${FORGET_WORDS_EN}\\b`, "i");
const REVISE_WORD_EN = new RegExp(`\\b${REVISE_WORDS_EN}\\b`, "i");

// The request may be material to translate, quote or explain instead of something to do.
const QUOTED_WORK = /(?:번역|통역|해석|설명|인용|낭독|교정|요약)\s*(?:좀\s*)?(?:해|하|부탁)|예시|예문|(?<![가-힣])(?:다음|아래|이)\s*(?:문장|글|말|표현)(?=[은는을를이가의:\s]|$)|라고\s*(?:하면|말하면|입력|쓰면|적)|\b(?:translate|quote|explain|paraphrase|for example|example|what does|sentence)\b/i;
// Wording that only describes a memory, such as "커밋하지 말라는 기억" or "the preference that says don't use emojis", is not a refusal.
const CANCELED = new RegExp(String.raw`취소|그만(?!큼)|멈춰|중단|보류|됐어|농담|(?:하|지우|없애|잊|바꾸|고치)지\s*(?:는|도|만)?\s*(?:마|` +
  // "지우지 말라고 한 항목을 지워줘" describes the memory only when a request follows. "지우지 말라고 한 거야" is a refusal.
  String.raw`말(?!라는|라던|란(?:\s|$)|라고\s+한\s[^.!?\n]*(?:${FORGET_WORD_KO.source}|${REVISE_WORD_KO.source}))|않(?!는|은|던))|안\s*(?:해도|지워도|바꿔도)|` +
  String.raw`(?:^|[,;]\s*)아니(?:야|요|에요|다)?\s*[.!~]*$|\b(?:never\s*mind|scratch\s+that|forget\s+it|on\s+second\s+thought|changed\s+my\s+mind)\b|` +
  String.raw`\bcancel(?=\s*(?:$|[.,!;]|(?:that|it|this|the\s+request)\b))|(?:^|[,;—]\s*|\s-\s+|\b(?:but|actually|oh)\s+)(?:no|nope|wait|stop|don['’]?t|do\s+not)\b|` +
  String.raw`\b(?:don['’]?t|do\s+not)(?:\s+(?:do|delete|remove|forget|change|update|edit))?(?:\s+(?:it|that|them))?\s*[.!]*$`, "i");

// Asking to leave a saved memory alone is about managing memories too, not a preference to learn, even as a standing rule.
const REFUSED_CHANGE = new RegExp(`^(?:${LEAD_KO}(?:${defaultStyleRules.triggers.join("|")})(?:는|도)?[,\\s]+)?${SUBJECT_KO}[^\\n]{0,120}(?:(?:(?:삭제|제거|수정|변경|교체|정정)\\s*(?:을|를)?\\s*하|지우|없애|잊|바꾸|고치)지\\s*(?:는|도|만)?\\s*` +
  `(?:마|말(?!라는|라던|란(?:\\s|$))|않(?!는|은|던))|(?:삭제|제거|수정|변경|교체|정정)\\s*(?:은|는|을|를)?\\s*(?:취소|금지|중단|보류))|` +
  `${LEAD_EN}(?:(?:from\\s+now\\s+on|going\\s+forward|in\\s+the\\s+future|always|please)\\b,?\\s*)*(?:don['’]?t|do\\s+not|never)\\s+(?:${FORGET_WORDS_EN}|${REVISE_WORDS_EN})\\s+${SUBJECT_EN}`, "i");

function strip(raw: string) {
  return raw.normalize("NFKC")
    .replace(/(?:```|~~~)[\s\S]*?(?:```|~~~|$)/g, "\n")
    .replace(/^\s*>.*$/gm, "")
    .replace(/[^\S\n]+/g, " ")
    // Quotes may span lines. One that is never closed hides everything after it.
    .replace(/"[^"]*(?:"|$)|“[^”]*(?:”|$)|‘[^’]*’|「[^」]*」|『[^』]*』|`[^`\n]*`|(?<!\w)'[^']*'(?!\w)/g, QUOTE);
}

function requestedChange(sentence: string) {
  if (USES_MEMORY_KO.test(sentence)) return;
  const forget = FORGET_REQUEST_KO.test(sentence) || FORGET_REQUEST_EN.test(sentence);
  if (!forget && !REVISE_REQUEST_KO.test(sentence) && !REVISE_REQUEST_EN.test(sentence)) return;
  const both = (FORGET_WORD_KO.test(sentence) && REVISE_WORD_KO.test(sentence)) || (FORGET_WORD_EN.test(sentence) && REVISE_WORD_EN.test(sentence));
  return both ? "both" as const : forget ? "forget" as const : "revise" as const;
}

function readRequest(raw: string): { intent?: "forget" | "revise"; mentioned: boolean } {
  const text = raw.length > MAX_REQUEST_CHARS ? "" : strip(raw);
  if (QUOTED_WORK.test(text)) return { mentioned: false };
  const wanted = new Set<"forget" | "revise" | "both">();
  let mentioned = false;
  for (const part of text.split(/(?<=[.!?。！])\s+|\n+/)) {
    const sentence = part.trim();
    if (!sentence) continue;
    const request = requestedChange(sentence);
    // "저장된 규칙 중 삭제 금지 항목을 지워줘" only names a memory with such words.
    const refused = !request && REFUSED_CHANGE.test(sentence);
    if (refused || CANCELED.test(sentence)) {
      // A refusal withdraws what was asked before it, in the same sentence or an earlier one.
      wanted.clear();
      mentioned ||= refused || Boolean(request) || sentence.split(/[,;—]|\s-\s/).some((clause) => requestedChange(clause.trim()));
    } else if (request) {
      wanted.add(request);
      mentioned = true;
    }
  }
  const [intent] = wanted;
  return { mentioned, intent: wanted.size === 1 && intent !== "both" ? intent : undefined };
}

// Accepts only a direct request to delete or reword something already saved. Anything ambiguous is not a request.
export function changeIntent(raw: string) {
  return readRequest(raw).intent;
}

// Also true for a request that was withdrawn, refused or mixes both actions. None of them is a preference to learn.
export function mentionsChangeRequest(raw: string) {
  return readRequest(raw).mentioned;
}

export function changeTools(memory: MemoryService, configPath: string, now: () => number = Date.now) {
  const request = defineAgentTool({
    name: "memory_change_request",
    description: "Only when the user's current message directly asks to delete or reword a saved memory: post a confirmation card for the matching approved or automatic memories in this host, project or workspace. Use action: 'forget' to delete or action: 'revise' with the complete new wording in text. Pass one short distinctive keyword from the saved memory as query. The result has a status and a match count, never the stored text. Suggested means the card is waiting for the user, so nothing has changed yet; never claim a memory was changed. On no_match or too_many_matches, ask the user for a different or more specific keyword.",
    input: memoryChangeInput,
    async execute(input, { agent, paseo, signal }) {
      const skipped = (reason: string) => ({ structuredContent: { status: "skipped" as const, reason } });
      if (signal.aborted) return skipped("canceled");
      if (!readManagementSettings(configPath).chatEdits) return skipped("chat_edits_disabled");
      if (!autoEligible(agent.provider, agent)) return skipped("ineligible_session");
      const active = await currentInteraction(paseo, agent.id, agent.provider);
      if (signal.aborted) return skipped("canceled");
      if (!active || !isUser(active.user)) return skipped("unverified_turn");
      if (isRecapRequest(active.user)) return skipped("recap_request");
      if (changeIntent(active.user.item.text) !== input.action) return skipped("no_explicit_request");
      if (!readManagementSettings(configPath).chatEdits) return skipped("chat_edits_disabled");
      const text = input.text ?? "";
      if (input.action === "revise" && !safeText(text)) return skipped("filtered_text");
      const { context, user } = active;
      const result = memory.requestChange({
        hostId: context.serverId, action: input.action, query: input.query, text, agentId: agent.id, turnId: user.turnId, now: now(),
        scopes: [{ kind: "host", id: context.serverId }, { kind: "workspace", id: context.workspaceId },
          ...(context.projectId ? [{ kind: "project", id: context.projectId }] : [])],
      });
      if (result.status === "unavailable") return skipped("database_unavailable");
      if (result.status !== "suggested") return { structuredContent: result };
      const { id, matches } = result;
      try {
        const { kind, version } = memoryChangeItem;
        await paseo.agents.ref(agent.id).timeline.append({ type: "plugin", id: `${kind}:${id}`, kind, version, data: { requestId: id } });
      } catch {
        memory.expireUnpublishedChange(result.dbPath, id, now());
        console.warn("[paseo-smem] memory change card unavailable");
        return skipped("card_unavailable");
      }
      return { structuredContent: { status: "suggested" as const, matches } };
    },
  });
  return { request };
}

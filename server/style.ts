import type { StyleGroup, StyleRules } from "../shared/contracts.ts";

// Match whole instructions. A style word inside a task, quote or example is not enough.
const modifiers = new Map<string, string>([
  ["존댓말로", "존댓말"], ["존댓말", "존댓말"], ["존대말로", "존댓말"], ["존대말", "존댓말"],
  ["높임말로", "존댓말"], ["높임말", "존댓말"], ["반말로", "반말"], ["반말", "반말"],
  ["공손하게", "공손하게"], ["정중하게", "정중하게"], ["친절하게", "친절하게"],
  ["간결하게", "짧게"], ["간단하게", "짧게"], ["간단히", "짧게"], ["짧게", "짧게"],
  ["간략하게", "짧게"], ["간략히", "짧게"], ["핵심만", "핵심만"], ["자세히", "자세히"], ["상세하게", "자세히"],
  ["한국어로", "한국어"], ["한국어", "한국어"], ["한글로", "한국어"], ["영어로", "영어"], ["영어", "영어"],
  ["표로", "표"], ["표형식으로", "표"], ["목록으로", "목록"], ["글머리기호로", "목록"],
  ["마크다운으로", "마크다운"], ["결론부터", "결론부터"], ["요점부터", "요점부터"], ["단계별로", "단계별로"],
  ["이모지없이", "이모지없이"], ["쉽게", "쉽게"], ["요약해서", "요약"], ["두괄식으로", "결론부터"],
]);
const terms = [...modifiers.keys()].sort((a, b) => b.length - a.length);
const englishKeys = new Map([
  ["briefly", "짧게"], ["politely", "정중하게"],
  ["in korean", "한국어"], ["in english", "영어"], ["in a table", "표"], ["in markdown", "마크다운"],
]);

// Only treat punctuation as part of a literal inside a complete request to append an ending.
export function endingLiteral(text: string) {
  const plain = text.trim().replace(/[.!。！~…]+$/u, "").trim();
  if (!plain || plain.length > 120 || /[\p{C}\p{Zl}\p{Zp}]/u.test(plain)) return;
  const frame = plain.match(/^(?:(?:매|모든) *)?(?:말|문장|답변|응답|대답) *(?:끝|마지막)(?:에|마다) *(.{1,64}?) *(?:덧?붙여|추가해|넣어) *(?:봐요?|보세요|줘요?|주세요|주십시오)?$/u);
  if (!frame) return;
  const phrase = frame[1]!.replace(/ *(?:이?라고|(?:(?:이?란|이?라는) *(?:어미|단어|표현|말|문구|낱말))? *(?:을|를)?)$/u, "");
  const quoted = phrase.match(/^(?:‘(.+)’|“(.+)”|'(.+)'|"(.+)")$/u);
  const literal = quoted?.slice(1).find(Boolean) ?? phrase;
  if ((!quoted && literal.includes(" ")) || literal.length > 24 ||
    !/^[~-]?[\p{L}\p{N}]+(?: [\p{L}\p{N}]+){0,3}[?!.~]{0,3}$/u.test(literal.normalize("NFKC"))) return;
  return literal;
}

// Keep the keys used by existing occurrence, dismissal and mute hashes stable across upgrades.
export function styleRepeatKey(text: string) {
  const plain = text.normalize("NFKC").trim().replace(/[.!。~…]+$/u, "").trim().toLowerCase();
  if (!plain || plain.length > 120 || /[\p{C}\p{Zl}\p{Zp}]/u.test(plain)) return;
  const ending = endingLiteral(plain);
  if (ending) return `말끝 ${ending}`;
  const english = plain.match(/^(?:please )?(?:answer|reply|respond|write) (briefly|concisely|politely|in (?:korean|english|markdown)|in a table)(?:,? please)?$/);
  if (english) return english[1] === "concisely" ? "briefly" : english[1];

  const words = plain.replace(/ /g, "")
    .replace(/^(?:답변|답장|대답|응답|설명|결과)(?:은|는|을|를)?/, "")
    .replace(/^(?:꼭|반드시|무조건|항상)/, "")
    .replace(/(?:해줘요?|해주세요|해주시기바랍니다|해주시면좋겠어요|해주십시오|하세요|합니다|드립니다|해|하기|써줘요?|써주세요|보여줘요?|보여주세요|부탁해요|부탁드려요|부탁합니다|부탁|요)$/, "")
    .replace(/(?:답변|대답|응답|답|설명|정리|작성|표시|사용|출력|요약|부탁)(?:할것|해줘|해서)?$/, "")
    .replace(/로말$/, "로")
    .replace(/(?<!핵심)만$|[을를]$/, "");
  let rest = words;
  const keys = new Set<string>();
  while (rest) {
    const length = rest.match(/^(한|두|세|네|다섯|[1-9]\d?)(줄|문장)(이내|이하)?(?:로)?/);
    if (length) {
      const n = ["", "한", "두", "세", "네", "다섯"].indexOf(length[1]!);
      keys.add(`${n > 0 ? n : length[1]}${length[2]}${length[3] ? "이내" : ""}`);
      rest = rest.slice(length[0].length);
      continue;
    }
    const term = terms.find((key) => rest.startsWith(key));
    if (!term) return;
    keys.add(modifiers.get(term)!);
    rest = rest.slice(term.length).replace(/^,/, "");
  }
  if (keys.size) return [...keys].sort().join(" ");
}

export function styleKey(text: string) {
  const key = styleRepeatKey(text);
  return key && (englishKeys.get(key) ?? key);
}

// Compare complete, recognized styles, not similar-looking words in arbitrary tasks.
export function styleGroups(key: string | undefined): StyleGroup[] {
  if (!key) return [];
  if (key.startsWith("말끝 ")) return ["ending"];
  const groups = new Set<StyleGroup>();
  for (const part of key.split(" ")) {
    if (["존댓말", "반말"].includes(part)) groups.add("speech");
    else if (["한국어", "영어"].includes(part)) groups.add("language");
    else if (["짧게", "자세히"].includes(part) || /^\d+(줄|문장)/.test(part)) groups.add("length");
    else if (["표", "목록", "마크다운"].includes(part)) groups.add("format");
    else if (["결론부터", "요점부터", "단계별로"].includes(part)) groups.add("order");
    else if (["공손하게", "정중하게", "친절하게"].includes(part)) groups.add("tone");
  }
  return [...groups];
}

export function matchedTrigger(text: string, triggers: StyleRules["triggers"]) {
  const lower = text.toLowerCase();
  // Never compile user input as a regular expression or match a partial word.
  return [...triggers].sort((a, b) => b.length - a.length)
    .find((trigger) => lower.startsWith(trigger.toLowerCase()) && /^[\s,:，：]/.test(text.slice(trigger.length)));
}

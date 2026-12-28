import { memoryConcepts } from "./memory-concepts.js";
import { TOPIC_TERMS } from "./topic-terms.js";

// A request about a convention can look like a general question. Prefer retrieval
// for named work, references to earlier turns and explicit personal context.
const ENGLISH_CONTEXT = /\b(?:my|mine|our|we|ours|previous|earlier|again|prefer\w*|remember|recall|usual\w*|agreed|decided|saved|project|team|workspace|repository|repo|codebase|build|branch|here|the above|as above|that|those|these|it|them|this)\b/i;
const KOREAN_CONTEXT = /(?:^|\s)(?:우리|저희|내가|제가|나는|내 (?!줘|주세요|줄래)|제 |그 |이 |그거|이거|해당|앞서|아까|다시|여기)|기억|지난번|평소|이전|선호|취향|정했|했던|하던|였지|었지|더라|프로젝트|저장소|팀|빌드|작업\s*공간/;

function generalEnglishQuestion(text: string): boolean {
  const request = text.replace(/^(?:please |(?:can|could|would) you |help me )/i, "");
  // Creation, explanation, open-ended advice and general facts.
  return /^(?:translate|explain|describe|generate|create|compose|draft|write|make|suggest|recommend|give me|list|compare|summari[sz]e|define)\b/i.test(request)
    || /^(?:(?:can|could|would) you \w+|i (?:want|need)|how (?:do|can) i \w+) (?:a|an)\b/i.test(text)
    || /^(?:what (?:is|are)|why|how (?:many|much) .+ (?:do|does)|how does (?:a|an)|is (?:a|an))\b/i.test(request)
    || /^do .+ their\b/i.test(request)
    || /^(?:what do|do) (?!you\b|i\b|they\b|the\b)\w+s\b/i.test(request);
}

function generalKoreanQuestion(text: string): boolean {
  if (/(?:줘|주세요|줄래|줄래요)$/u.test(text)) return !/(?:뭘|무엇|어느|언제|어디)/u.test(text);
  return /(?:설명해|추천해|번역해|비교해|는 방법|는 법|궁금해|궁금합니다)$/u.test(text)
    || /(?:^|\s)(?:왜|가장)\s/u.test(text)
    || /(?:가|이)\s+\S+하는\s+\S+(?:은|는)$/u.test(text)
    || /는 (?:이유|원리|과정|현상|차이|뜻)/u.test(text);
}

/** Suppress speculative automatic matches for self-contained requests. */
export function shouldSkipAutomaticMemory(query: string): boolean {
  if (query.length > 512 || /[\r\n`]|\b[A-Z]{2,}\b/.test(query)) return false;
  const text = query.trim().replace(/\s+/gu, " ").replace(/[.?!。？！]+$/u, "");
  const korean = /[가-힣]/u.test(text);
  if (text.split(" ").length < (korean ? 3 : 4)) return false;
  if (ENGLISH_CONTEXT.test(text) || KOREAN_CONTEXT.test(text)) return false;
  const general = korean ? generalKoreanQuestion(text) : generalEnglishQuestion(text);
  if (!general) return false;
  // Broad topics can occur in general questions. Keep established work and preference concepts.
  return memoryConcepts(text).every((topic) => Object.hasOwn(TOPIC_TERMS, topic));
}

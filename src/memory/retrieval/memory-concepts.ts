import { TOPIC_TERMS } from "./topic-terms.js";

// Topic overlap only. The original note carries the value, polarity and scope.
// Keep inflections explicit and use phrases for ambiguous words such as
// "review", "branch", "light" and "leave". A trailing 하다 marks a verbal noun.
const CONCEPTS: Readonly<Record<string, readonly string[]>> = {
  "code-review": ["code review", "code reviews", "review code", "코드 리뷰하다", "코드 검토하다"],
  "pull-request": ["pull request", "pull requests", "merge request", "merge requests", "풀 리퀘스트", "병합 요청"],
  "version-control": ["version control", "source control", "버전 관리하다", "형상 관리하다"],
  "source-branch": ["source branch", "branch name", "feature branch", "브랜치", "브랜치 이름"],
  "testing": ["test", "tests", "testing", "테스트하다", "테스팅"],
  "unit-test": ["unit test", "unit tests", "unit testing", "단위 테스트하다", "유닛 테스트하다"],
  "integration-test": ["integration test", "integration tests", "integration testing", "통합 테스트하다"],
  "debugging": ["debug", "debugging", "debugger", "디버깅하다", "디버거"],
  "regression-test": ["regression test", "regression tests", "regression testing", "회귀 테스트하다"],
  "logging": ["logging", "logs", "application log", "로깅하다", "로그"],
  "log-level": ["log level", "log levels", "로그 수준", "로그 레벨"],
  "deployment": ["deploy", "deploys", "deployed", "deploying", "deployment", "deployments", "배포하다"],
  "approval": ["approval", "approvals", "approve", "sign off", "signoff", "승인하다", "결재하다", "허락하다"],
  "editor": ["code editor", "text editor", "ide", "에디터", "편집기"],
  "formatting": ["formatter", "formatting", "format code", "포매터", "포맷팅", "코드 서식"],
  "dependency": ["dependency", "dependencies", "의존성", "종속성"],
  "command": ["command", "commands", "cli", "명령어", "명령", "커맨드"],
  "production": ["production", "prod", "프로덕션", "운영 환경", "실서버"],
  "staging": ["staging", "스테이징", "검증 환경"],
  "migration": ["migration", "migrations", "schema change", "schema changes", "마이그레이션", "스키마 변경"],
  "endpoint": ["endpoint", "endpoints", "api", "엔드포인트"],
  "repository": ["repository", "repositories", "repo", "저장소", "리포지토리"],
  "cache": ["cache", "caching", "캐시", "캐싱"],
  "timeout": ["timeout", "timeouts", "time limit", "제한 시간", "타임아웃"],
  "release-date": ["release date", "launch date", "출시일", "출시 날짜"],
  "rollback": ["rollback", "rollbacks", "roll back", "롤백하다"],
  "backup": ["backup", "backups", "백업하다", "백업본"],
  "database": ["database", "databases", "데이터 베이스"],
  "authentication": ["authentication", "authenticate", "사용자 인증하다", "본인 인증하다"],
  "login": ["sign in", "log in", "login", "로그인하다"],
  "encryption": ["encryption", "encrypt", "encrypted", "암호화하다"],
  "latency": ["latency", "response time", "응답 시간", "응답 지연", "지연 시간"],
  "keyboard-shortcut": ["keyboard shortcut", "keyboard shortcuts", "hotkey", "hotkeys", "단축키", "바로가기 키"],

  // Accessibility and formatting
  "accessibility": ["accessibility", "웹 접근성", "접근성"],
  "screen-reader": ["screen reader", "screen readers", "스크린 리더", "화면 낭독기"],
  "high-contrast": ["high contrast", "고대비", "높은 대비"],
  "color": ["color", "colour", "colors", "colours", "색상", "색깔"],
  "color-blindness": ["color blindness", "colour blindness", "colorblind", "colourblind", "색맹", "색각 이상"],
  "font": ["font", "fonts", "typeface", "typefaces", "글꼴", "폰트", "서체"],
  "dark-theme": ["dark mode", "dark theme", "다크 모드", "다크 테마", "어두운 테마"],
  "light-theme": ["light mode", "light theme", "라이트 모드", "라이트 테마", "밝은 테마"],
  "font-size": ["font size", "text size", "글꼴 크기", "글자 크기", "폰트 크기"],
  "line-spacing": ["line spacing", "줄 간격", "행 간격"],
  "boldface": ["boldface", "bold text", "bold font", "굵은 글씨", "굵은 글꼴", "볼드체"],
  "italics": ["italics", "italic", "이탤릭체", "기울임꼴"],
  "language": ["language", "languages", "언어"],
  "korean-language": ["in korean", "korean language", "한국어", "한국말"],
  "english-language": ["in english", "english language", "영어"],

  // Scheduling and people operations
  "email": ["email", "emails", "e mail", "이메일", "전자 우편"],
  "calendar": ["calendar", "calendars", "캘린더", "달력"],
  "meeting": ["meeting", "meetings", "회의하다", "미팅하다"],
  "meeting-minutes": ["meeting minutes", "meeting notes", "회의록", "회의 기록"],
  "videoconference": ["videoconference", "videoconferencing", "video meeting", "video conference", "화상 회의", "영상 회의"],
  "reminder": ["reminder", "reminders", "리마인더", "미리 알림"],
  "schedule": ["schedule", "schedules", "scheduling", "일정", "스케줄"],
  "appointment": ["appointment", "appointments", "방문 예약", "면담 예약"],
  "timezone": ["time zone", "timezone", "표준 시간대", "타임존"],
  "deadline": ["deadline", "deadlines", "due date", "due dates", "마감일", "마감 기한", "제출 기한"],
  "remote-work": ["remote work", "working remotely", "telecommuting", "재택 근무하다", "원격 근무하다"],
  "working-hours": ["working hours", "work hours", "근무 시간", "근로 시간"],
  "overtime": ["overtime", "초과 근무하다", "연장 근무하다", "야근하다"],
  "recruitment": ["hiring", "recruiting", "recruitment", "채용하다", "인력 모집"],
  "job-interview": ["job interview", "job interviews", "면접", "채용 면접"],
  "onboarding": ["onboarding", "온보딩", "입사 교육"],
  "payroll": ["payroll", "급여 계산", "급여 지급"],
  "sick-leave": ["sick leave", "병가"],
  "vacation": ["vacation", "vacations", "annual leave", "paid leave", "time off", "days off", "휴가", "연차 휴가", "쉬는 날"],
  "business-trip": ["business trip", "business trips", "business travel", "출장", "업무 출장"],

  // Accounting and agreements
  "accounting": ["accounting", "bookkeeping", "회계", "장부 기장"],
  "budget": ["budget", "budgets", "budgeting", "예산", "예산 편성"],
  "price": ["price", "prices", "pricing", "가격", "판매가"],
  "price-quote": ["price quote", "price quotes", "price quotation", "price quotations", "cost estimate", "sales quote", "sales quotation", "freight quote", "freight quotation", "freight quotations", "견적서", "가격 견적", "견적"],
  "invoice": ["invoice", "invoices", "invoicing", "청구서", "대금 청구서", "인보이스"],
  "receipt": ["receipt", "receipts", "영수증", "결제 영수증"],
  "reimbursement": ["reimbursement", "reimbursements", "경비 정산", "비용 정산"],
  "sales-tax": ["sales tax", "판매세"],
  "tax-invoice": ["tax invoice", "tax invoices", "세금 계산서"],
  "purchase-order": ["purchase order", "purchase orders", "발주서", "구매 주문서"],
  "contract": ["contract", "contracts", "계약하다", "계약서"],
  "renewal": ["contract renewal", "renew contract", "계약 갱신하다", "계약 연장하다"],
  "signature": ["signature", "signatures", "서명하다", "서명란"],
  "refund": ["refund", "refunds", "refunded", "환불하다"],

  // Shipping and inventory
  "shipping": ["shipping", "shipment", "shipments", "delivery", "deliveries", "배송하다", "배달하다", "발송하다"],
  "freight": ["freight", "cargo", "화물", "화물 운송"],
  "transportation": ["transportation", "transport", "운송하다", "수송하다"],
  "delivery-address": ["shipping address", "delivery address", "배송지", "배송 주소", "수령지"],
  "shipping-cost": ["shipping cost", "shipping fee", "delivery fee", "배송비", "배달비", "운송료"],
  "tracking-number": ["tracking number", "tracking code", "운송장 번호", "송장 번호", "배송 추적번호"],
  "warehouse": ["warehouse", "warehouses", "창고", "물류 창고"],
  "inventory": ["inventory", "stock level", "재고", "재고량"],
  "packaging": ["packaging", "포장하다", "포장재"],

  // Writing, travel and personal preferences
  "reply": ["reply", "replies", "대답하다", "답변하다"],
  "tone": ["tone", "writing style", "말투", "어조", "문체"],
  "summary": ["summary", "summaries", "summarize", "recap", "요약하다", "개요"],
  "pronunciation": ["pronunciation", "pronounce", "발음하다"],
  "airport": ["airport", "airports", "공항"],
  "flight": ["flight", "flights", "airfare", "항공편", "항공권"],
  "reservation": ["reservation", "reservations", "booking", "bookings", "예약하다", "예매하다"],
  "restaurant": ["restaurant", "restaurants", "식당", "음식점", "레스토랑"],
  "beverage": ["beverage", "beverages", "drink", "drinks", "음료", "음료수"],
  "coffee": ["coffee", "espresso", "커피", "에스프레소"],
  "meal": ["meal", "meals", "diet", "식사하다", "식단"],
  "allergy": ["allergies", "allergy", "allergic", "알레르기", "알러지"],
  "notification": ["notification", "notifications", "알림", "푸시 알림"],
  "translation": ["translate", "translating", "translation", "translations", "번역하다", "번역문"],
  "subtitles": ["subtitles", "closed captions", "자막"],
  "formal-speech": ["honorifics", "formal speech", "polite speech", "존댓말", "높임말", "경어체"],
  "casual-speech": ["casual speech", "informal speech", "반말", "반말체"],
  "bullet-list": ["bullet points", "bulleted list", "bullet list", "글머리 기호", "개조식"],
  "public-transit": ["public transit", "public transport", "public transportation", "대중 교통"],
  "lodging": ["lodging", "accommodation", "accommodations", "숙소", "숙박하다"],
  "hotel": ["hotel", "hotels", "호텔"],
  "vegetarian": ["vegetarian", "vegetarians", "vegetarianism", "채식", "채식주의자", "채식주의"],
  "vegan": ["vegan", "vegans", "veganism", "비건", "완전 채식"],
  "food-allergy": ["food allergy", "food allergies", "식품 알레르기", "음식 알레르기"],
  "decaf": ["decaf", "decaffeinated", "디카페인", "카페인 제거"],
  "fitness": ["workout", "workouts", "physical exercise", "fitness", "운동하다", "피트니스"],
};

const aliases = new Map<string, string>();
const verbs = new Map<string, string>();
const phraseStarts = new Set<string>();
for (const [id, terms] of Object.entries({ ...CONCEPTS, ...TOPIC_TERMS })) {
  for (const term of terms) {
    const stem = term.replace(/하다$/, "");
    if (stem.includes(" ")) phraseStarts.add(stem.slice(0, stem.indexOf(" ")));
    const forms = stem.includes(" ") && /[가-힣]/u.test(stem) ? [stem, stem.replace(" ", "")] : [stem];
    for (const form of forms) {
      aliases.set(form, id);
      if (term !== stem) verbs.set(form, id);
    }
  }
}

const PARTICLE = /(?:들(?:은|이|을|의|도|만|과)?|으로는?|로는?|에서만?|까지|부터|에는|에서는|은|는|이|가|을|를|의|에|도|만|와|과|이나|나|처럼|보다|입니다|이다|인가요|이에요|예요)$/u;
const ENDING = /(?:하(?:다|기|는|고|면|지|나요|도록|려면|려고|세요|지만|겠습니다)|해(?:서|요|도|야|줘|주세요)?|(?:했|됐|되었|하였)(?:다|던|어|어요|나요|습니다)|한|할|함|합니다|합시다|되다|되는|되면|된|될|됩니다)$/u;

function identify(phrase: string): string | undefined {
  const exact = aliases.get(phrase);
  if (exact || !/[가-힣]$/u.test(phrase)) return exact;
  return aliases.get(phrase.replace(PARTICLE, "")) ?? verbs.get(phrase.replace(ENDING, ""));
}

/** Exact words and adjacent two-word phrases, in order of first mention. */
export function memoryConcepts(text: string): string[] {
  const normalized = text.normalize("NFKC").toLowerCase();
  const result = new Set<string>();
  let previous = "";
  let end = 0;
  for (const match of normalized.matchAll(/[\p{L}\p{M}\p{N}_]+/gu)) {
    const word = match[0];
    const pair = phraseStarts.has(previous) && /^(?:[\p{Zs}\t]+|[‐-])$/u.test(normalized.slice(end, match.index))
      ? identify(`${previous} ${word}`) : undefined;
    const concept = pair ?? identify(previous);
    if (concept) result.add(concept);
    previous = pair ? "" : word;
    end = match.index + word.length;
  }
  const last = identify(previous);
  if (last) result.add(last);
  return [...result];
}

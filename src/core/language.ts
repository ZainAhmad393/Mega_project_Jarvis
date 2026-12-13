export type LanguagePreference = "auto" | "en" | "roman" | "ur" | "mix";
export type ResolvedReplyLanguage = "en" | "roman" | "ur" | "mixed";

const ARABIC_SCRIPT_GLOBAL = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/g;
const ARABIC_SCRIPT = /[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/;

// Unambiguous Roman Urdu / Pakistani conversational vocabulary (excludes common English words)
export const STRONG_ROMAN_URDU_WORDS = new Set<string>([
  "aap", "ap", "tum", "tumhe", "tumhein", "tumy", "tumhara", "tumhari", "tumhare",
  "mein", "mei", "mujhe", "mujy", "mujhy", "mera", "meri", "mere", "mery",
  "apna", "apni", "apne", "apny", "humein", "hamara", "hamari", "hamare",
  "kaise", "kese", "kesy", "kaisa", "kaisi", "kya", "kia", "kyun", "kyu", "kyn", "kyon",
  "kab", "kahan", "kidhar", "kaun", "koun", "kitna", "kitni", "kitne", "kitny",
  "haan", "han", "nahi", "nahin", "nhi", "nahe", "mat",
  "hai", "hei", "hy", "hain", "hen", "hoon", "hun", "hn", "tha", "thi", "the", "thy", "hoga", "hogi", "honge",
  "ho", "rha", "rhi", "rhy", "raha", "rahi", "rahe",
  "bhai", "bahi", "yaar", "yar", "dost", "janab", "sahib", "sahab",
  "theek", "thk", "thik", "bilkul", "sahi", "galat", "behtar", "mazay", "maza",
  "acha", "accha", "ache", "achha", "bohat", "bahut", "boht", "bht", "zyada", "ziyada", "kam", "thora", "thori",
  "karna", "krna", "karo", "kro", "kr", "kar", "kardo", "krdo", "karlo", "krlo", "karein", "karen", "karu", "karun", "kahu", "kahun",
  "sakta", "sakti", "sakte", "skta", "skti", "skty", "chahiye", "chahie", "chahta", "chahti", "chaho",
  "batao", "btao", "bata", "bataiye", "bataye", "sunao", "suna", "bolo", "kaho", "puch", "pooch", "pucho", "poocho", "pucha", "puchu",
  "dikhao", "dikha", "chalao", "chalo", "lagao", "kholo", "khol", "band", "ruko", "suno", "dekho", "dekh",
  "bhej", "bhejo", "likh", "likho", "padho", "parho", "samjho", "samajh",
  "kuch", "koi", "sab", "saath", "sath", "pehle", "pehly", "baad", "abhi", "phir", "fir",
  "aaj", "aj", "kal", "parso", "subah", "shaam", "sham", "raat", "din", "waqt",
  "ka", "ke", "ki", "ko", "se", "sy", "mein", "par", "pe", "tak", "liye", "lye", "wale", "wala", "wali",
  "aur", "bhi", "bih", "magar", "lekin", "agar", "toh", "woh", "wo", "yeh", "ye", "isko", "usko", "uska", "uski", "unka", "unke",
  "gaya", "gayi", "gaye", "aaya", "aayi", "aaye", "ja", "aa", "de", "le", "lo",
  "madad", "yaad", "bhool", "shukriya", "meharbani", "maazrat", "afsos", "masla", "kaam", "ghar", "khana", "neend", "chai", "paani",
  "mausam", "baarish", "garmi", "sardi", "haal", "khabar", "taaza", "baat", "baatein", "zara", "zaroor",
  "assalamualaikum", "assalam", "salam", "walaikum", "khuda", "allah", "hafiz", "inshallah", "mashallah",
  "rehne", "choro", "chhoro", "chhodo", "karwa", "banao", "bnao", "nikalo", "lao",
]);

// Words that are also English words; only count as Roman Urdu when paired with STRONG_ROMAN_URDU_WORDS
const CONTEXTUAL_ROMAN_URDU_WORDS = new Set<string>([
  "main", "hum", "to", "in", "is", "it", "he", "be", "or", "no", "so", "do", "go",
  "plan", "bus", "jam", "sir", "us", "un", "per",
]);

const ENGLISH_HINT_WORDS = new Set<string>([
  "the", "is", "are", "was", "were", "am", "what", "how", "why", "when", "where", "who", "which",
  "please", "could", "would", "should", "can", "will", "have", "has", "had", "with", "from", "about",
  "your", "you", "my", "this", "that", "these", "those", "today", "tomorrow", "yesterday",
  "debug", "error", "server", "code", "file", "email", "calendar", "meeting", "weather", "news",
  "check", "open", "create", "send", "make", "tell", "show", "read", "write", "explain", "help",
  "doing", "good", "great", "fine", "thanks", "thank", "morning", "evening", "afternoon", "night",
  "latency", "slow", "fast", "plan", "tasks", "schedule", "summary", "briefing",
]);

// Extensive Roman Urdu -> Urdu script map used ONLY for audio/TTS phonetics (never alters displayed Roman Urdu chat text)
export const ROMAN_TO_URDU_TTS_MAP: Record<string, string> = {
  assalamualaikum: "السلام علیکم",
  assalam: "السلام",
  salam: "سلام",
  walaikum: "وعلیکم",
  inshallah: "انشاءاللہ",
  mashallah: "ماشاءاللہ",
  khuda: "خدا",
  allah: "اللہ",
  hafiz: "حافظ",
  jarvis: "جاروس",
  sir: "سر",
  janab: "جناب",
  sahib: "صاحب",
  sahab: "صاحب",
  bhai: "بھائی",
  bahi: "بھائی",
  yaar: "یار",
  yar: "یار",
  dost: "دوست",
  aap: "آپ",
  ap: "آپ",
  tum: "تم",
  tumhe: "تمہیں",
  tumhein: "تمہیں",
  tumy: "تمہیں",
  tumhara: "تمہارا",
  tumhari: "تمہاری",
  tumhare: "تمہارے",
  main: "میں",
  mein: "میں",
  mei: "میں",
  mujhe: "مجھے",
  mujy: "مجھے",
  mujhy: "مجھے",
  mera: "میرا",
  meri: "میری",
  mere: "میرے",
  mery: "میرے",
  apna: "اپنا",
  apni: "اپنی",
  apne: "اپنے",
  apny: "اپنے",
  hum: "ہم",
  humein: "ہمیں",
  hamara: "ہمارا",
  hamari: "ہماری",
  hamare: "ہمارے",
  yeh: "یہ",
  ye: "یہ",
  woh: "وہ",
  wo: "وہ",
  isko: "اس کو",
  usko: "اس کو",
  uska: "اس کا",
  uski: "اس کی",
  unka: "ان کا",
  unke: "ان کے",
  kaise: "کیسے",
  kese: "کیسے",
  kesy: "کیسے",
  kaisa: "کیسا",
  kaisi: "کیسی",
  kya: "کیا",
  kia: "کیا",
  kyun: "کیوں",
  kyu: "کیوں",
  kyn: "کیوں",
  kyon: "کیوں",
  kab: "کب",
  kahan: "کہاں",
  kidhar: "کدھر",
  kaun: "کون",
  koun: "کون",
  kitna: "کتنا",
  kitni: "کتنی",
  kitne: "کتنے",
  haal: "حال",
  theek: "ٹھیک",
  thk: "ٹھیک",
  thik: "ٹھیک",
  bilkul: "بالکل",
  sahi: "صحیح",
  galat: "غلط",
  behtar: "بہتر",
  mazay: "مزے",
  maza: "مزہ",
  khush: "خوش",
  acha: "اچھا",
  accha: "اچھا",
  ache: "اچھے",
  achha: "اچھا",
  bohat: "بہت",
  bahut: "بہت",
  boht: "بہت",
  bht: "بہت",
  zyada: "زیادہ",
  ziyada: "زیادہ",
  thora: "تھوڑا",
  thori: "تھوڑی",
  hoon: "ہوں",
  hun: "ہوں",
  hn: "ہوں",
  hai: "ہے",
  hei: "ہے",
  hy: "ہے",
  hain: "ہیں",
  hen: "ہیں",
  ho: "ہو",
  tha: "تھا",
  thi: "تھی",
  the: "تھے",
  thy: "تھے",
  hoga: "ہوگا",
  hogi: "ہوگی",
  honge: "ہوں گے",
  raha: "رہا",
  rahi: "رہی",
  rahe: "رہے",
  rha: "رہا",
  rhi: "رہی",
  rhy: "رہے",
  haan: "ہاں",
  han: "ہاں",
  nahi: "نہیں",
  nahin: "نہیں",
  nhi: "نہیں",
  nahe: "نہیں",
  mat: "مت",
  ji: "جی",
  jee: "جی",
  karo: "کرو",
  kro: "کرو",
  kar: "کر",
  kr: "کر",
  karna: "کرنا",
  krna: "کرنا",
  kardo: "کر دو",
  krdo: "کر دو",
  karlo: "کر لو",
  krlo: "کر لو",
  karein: "کریں",
  karen: "کریں",
  karu: "کروں",
  karun: "کروں",
  kahu: "کہوں",
  kahun: "کہوں",
  sakta: "سکتا",
  sakti: "سکتی",
  sakte: "سکتے",
  skta: "سکتا",
  skti: "سکتی",
  chahiye: "چاہیے",
  chahie: "چاہیے",
  chahta: "چاہتا",
  chahti: "چاہتی",
  chaho: "چاہو",
  batao: "بتاؤ",
  btao: "بتاؤ",
  bata: "بتا",
  bataiye: "بتائیے",
  bataye: "بتائیں",
  sunao: "سناؤ",
  suna: "سنا",
  bolo: "بولو",
  kaho: "کہو",
  puch: "پوچھ",
  pooch: "پوچھ",
  pucho: "پوچھو",
  poocho: "پوچھو",
  pucha: "پوچھا",
  puchu: "پوچھوں",
  dikhao: "دکھاؤ",
  chalao: "چلاؤ",
  chalo: "چلو",
  chal: "چل",
  lagao: "لگاؤ",
  kholo: "کھولو",
  khol: "کھول",
  band: "بند",
  ruko: "رکو",
  suno: "سنو",
  dekho: "دیکھو",
  dekh: "دیکھ",
  bhej: "بھیج",
  bhejo: "بھیجو",
  likh: "لکھ",
  likho: "لکھو",
  samjho: "سمجھو",
  samajh: "سمجھ",
  rehne: "رہنے",
  choro: "چھوڑو",
  chhoro: "چھوڑو",
  banao: "بناؤ",
  bnao: "بناؤ",
  nikalo: "نکالو",
  kuch: "کچھ",
  koi: "کوئی",
  sab: "سب",
  saath: "ساتھ",
  sath: "ساتھ",
  pehle: "پہلے",
  pehly: "پہلے",
  baad: "بعد",
  abhi: "ابھی",
  ab: "اب",
  phir: "پھر",
  fir: "پھر",
  aaj: "آج",
  aj: "آج",
  kal: "کل",
  parso: "پرسوں",
  subah: "صبح",
  shaam: "شام",
  sham: "شام",
  raat: "رات",
  din: "دن",
  waqt: "وقت",
  der: "دیر",
  jaldi: "جلدی",
  ka: "کا",
  ke: "کے",
  ki: "کی",
  ko: "کو",
  se: "سے",
  sy: "سے",
  par: "پر",
  pe: "پہ",
  tak: "تک",
  liye: "لیے",
  lye: "لیے",
  wale: "والے",
  wala: "والا",
  wali: "والی",
  aur: "اور",
  bhi: "بھی",
  bih: "بھی",
  magar: "مگر",
  lekin: "لیکن",
  agar: "اگر",
  toh: "تو",
  to: "تو",
  gaya: "گیا",
  gayi: "گئی",
  gaye: "گئے",
  aaya: "آیا",
  aayi: "آئی",
  aaye: "آئے",
  ja: "جا",
  aa: "آ",
  madad: "مدد",
  yaad: "یاد",
  bhool: "بھول",
  shukriya: "شکریہ",
  meharbani: "مہربانی",
  maazrat: "معذرت",
  afsos: "افسوس",
  masla: "مسئلہ",
  kaam: "کام",
  ghar: "گھر",
  bahar: "باہر",
  khana: "کھانا",
  neend: "نیند",
  chai: "چائے",
  paani: "پانی",
  mausam: "موسم",
  baarish: "بارش",
  garmi: "گرمی",
  sardi: "سردی",
  khabar: "خبر",
  taaza: "تازہ",
  baat: "بات",
  baatein: "باتیں",
  zara: "ذرا",
  zaroor: "ضرور",
  naya: "نیا",
  nayi: "نئی",
  naye: "نئے",
  purana: "پرانا",
  kharab: "خراب",
  shandar: "شاندار",
  zabardast: "زبردست",
  hazir: "حاضر",
  tayyar: "تیار",
  fursat: "فرصت",
  masroof: "مصروف",
  thaka: "تھکا",
  bhook: "بھوک",
  dil: "دل",
  dimag: "دماغ",
  khayal: "خیال",
  ummeed: "امید",
  umeed: "امید",
  dua: "دعا",
  khairiyat: "خیریت",
  mubarak: "مبارک",
  alvida: "الوداع",
  ok: "اوکے",
  okay: "اوکے",
};

export function normalizeLanguagePreference(raw?: unknown): LanguagePreference {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "en" || s === "english") return "en";
  if (s === "roman" || s === "roman_urdu" || s === "roman-urdu" || s === "roman urdu") return "roman";
  if (s === "ur" || s === "urdu") return "ur";
  if (s === "mix" || s === "mixed") return "mix";
  return "auto";
}

export interface InputLanguageAnalysis {
  detected: ResolvedReplyLanguage;
  urduScriptChars: number;
  romanHits: number;
  englishHits: number;
  totalWords: number;
}

export function detectInputLanguageDetailed(userMessage: string): InputLanguageAnalysis {
  const text = String(userMessage || "").trim();
  const urduMatches = text.match(ARABIC_SCRIPT_GLOBAL) || [];
  const urduScriptChars = urduMatches.length;
  const latinWords = text.toLowerCase().match(/\b[a-z]+\b/g) || [];

  let strongRoman = 0;
  let contextualRoman = 0;
  let englishHits = 0;

  for (const w of latinWords) {
    if (STRONG_ROMAN_URDU_WORDS.has(w)) {
      strongRoman++;
    } else if (CONTEXTUAL_ROMAN_URDU_WORDS.has(w)) {
      contextualRoman++;
    }
    if (ENGLISH_HINT_WORDS.has(w)) {
      englishHits++;
    }
  }

  const romanHits = strongRoman > 0 ? strongRoman + contextualRoman : 0;

  if (urduScriptChars > 0) {
    if (latinWords.length >= 2 && (englishHits >= 1 || latinWords.length >= 3)) {
      return { detected: "mixed", urduScriptChars, romanHits, englishHits, totalWords: latinWords.length };
    }
    return { detected: "ur", urduScriptChars, romanHits, englishHits, totalWords: latinWords.length };
  }

  if (strongRoman >= 2 || (strongRoman === 1 && latinWords.length <= 4 && englishHits === 0)) {
    // User wrote in Roman Urdu — check if intentionally mixed with substantial English
    if (englishHits >= 2 && latinWords.length >= 5) {
      return { detected: "mixed", urduScriptChars, romanHits, englishHits, totalWords: latinWords.length };
    }
    return { detected: "roman", urduScriptChars, romanHits, englishHits, totalWords: latinWords.length };
  }

  return { detected: "en", urduScriptChars, romanHits, englishHits, totalWords: latinWords.length };
}

export function detectInputLanguage(userMessage: string): ResolvedReplyLanguage {
  return detectInputLanguageDetailed(userMessage).detected;
}

export function resolveReplyLanguage(
  preference: LanguagePreference | null | undefined,
  userMessage: string
): { replyLang: ResolvedReplyLanguage; detectedInput: ResolvedReplyLanguage; isForced: boolean } {
  const detectedInput = detectInputLanguage(userMessage);
  const pref = normalizeLanguagePreference(preference);
  if (pref === "en") return { replyLang: "en", detectedInput, isForced: true };
  if (pref === "roman") return { replyLang: "roman", detectedInput, isForced: true };
  if (pref === "ur") return { replyLang: "ur", detectedInput, isForced: true };
  if (pref === "mix") return { replyLang: "mixed", detectedInput, isForced: true };
  return { replyLang: detectedInput, detectedInput, isForced: false };
}

export function buildLanguageRule(
  replyLang: ResolvedReplyLanguage,
  detectedInput: ResolvedReplyLanguage,
  isForced: boolean
): string {
  const inputLabel =
    detectedInput === "roman"
      ? "Roman Urdu"
      : detectedInput === "ur"
        ? "Urdu script"
        : detectedInput === "mixed"
          ? "mixed English and Urdu/Roman Urdu"
          : "English";

  const comprehensionClause = `ALWAYS understand what the user asked in ${inputLabel} and answer their exact question directly.`;

  if (replyLang === "roman") {
    return `${comprehensionClause} User wrote in Roman Urdu (or Roman Urdu mode is active); reply naturally in conversational Roman Urdu using Latin letters ONLY (e.g. 'Main bilkul theek hoon Sir, aap sunao?'). Do NOT output Arabic/Urdu script and do NOT mention language settings.`;
  }
  if (replyLang === "mixed") {
    return `${comprehensionClause} User mixed English and Roman Urdu/Urdu; mirror their natural mix cleanly (Roman Urdu + English in Latin letters, or matching their script). Never mention language settings.`;
  }
  if (replyLang === "ur") {
    return `${comprehensionClause} Reply naturally in warm conversational Pakistani Urdu script (اردو). Write your name as 'جاروس' and address the user as 'سر' or 'جناب'. Never mention language settings.`;
  }
  if (isForced && detectedInput !== "en") {
    return `${comprehensionClause} Reply in natural, conversational British English while directly answering what they asked in ${inputLabel}. Never refuse, never reply with a system status report, and never mention language settings or 'as requested'.`;
  }
  return `${comprehensionClause} Reply in natural, conversational British English (always write 'Jarvis', never 'J.A.R.V.I.S.'). Never mention language settings.`;
}

export function containsUrduScript(text: string): boolean {
  return ARABIC_SCRIPT.test(text);
}

export function looksLikeRomanUrdu(text: string): boolean {
  const d = detectInputLanguageDetailed(text);
  return d.detected === "roman" || d.romanHits >= 2;
}

export function transliterateRomanUrduForTts(text: string): string {
  const keys = Object.keys(ROMAN_TO_URDU_TTS_MAP).map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`\\b(${keys.join("|")})\\b`, "gi");
  return text.replace(re, (m) => ROMAN_TO_URDU_TTS_MAP[m.toLowerCase()] || m);
}

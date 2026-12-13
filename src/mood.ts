export type Mood = "neutral" | "tired" | "stressed" | "happy" | "angry" | "rushed";

export const MOOD_STYLE: Record<Mood, string> = {
  neutral: "Calm, crisp, witty Tony Stark JARVIS tone with natural warmth.",
  tired: "User seems tired. Keep reply soft, soothing, concise, and low cognitive load.",
  stressed: "User sounds stressed or overwhelmed. Stay reassuring, structured, and propose ONE small clear next step.",
  happy: "User is in high spirits. Match their upbeat energy warmly while staying sharp.",
  angry: "User sounds frustrated or angry. Drop all jokes, stay respectful, and fix or answer directly in minimum words.",
  rushed: "User is in a hurry. Answer in one ultra-short direct sentence with key facts first.",
};

const ANGRY_RE =
  /\b(angry|furious|annoyed|useless|stupid|shut up|wtf|damn|hell|broken|terrible|worst|bakwas|ghatiya|gussa|pagal|kya bakwas|dimagh kharab|tang aa)\b|غصہ|بکواس|فضول|تنگ/i;
const STRESSED_RE =
  /\b(stressed|overwhelmed|anxious|panic|worried|deadline|failing|too much|cant handle|can't handle|tension|pareshaan|pareshan|mushkil|masla|samajh nahi|samajh nhi)\b|پریشان|ٹینشن|مشکل|مسئلہ/i;
const TIRED_RE =
  /\b(tired|exhausted|sleepy|drained|burnout|burnt out|fatigue|thak|thaka|thakan|neend|nind|sone ja|thak gaya|thak gayi|boriyat)\b|تھک|نیند|تھکاوٹ/i;
const RUSHED_RE =
  /\b(quick|quickly|asap|hurry|fast|urgent|in a rush|right now|jaldi|foran|fawran|abhi karo|tezi|bas jaldi)\b|جلدی|فوراً|ابھی/i;
const HAPPY_RE =
  /\b(happy|awesome|great|amazing|excited|woohoo|love it|fantastic|brilliant|shabash|zabardast|kamal|kamaal|khush|maza|shandar|wah)\b|خوش|زبردست|کمال|شاندار/i;

export function detectMood(text: string): Mood {
  const clean = (text || "").trim();
  if (!clean || clean.length < 3) return "neutral";
  if (ANGRY_RE.test(clean)) return "angry";
  if (STRESSED_RE.test(clean)) return "stressed";
  if (RUSHED_RE.test(clean)) return "rushed";
  if (TIRED_RE.test(clean)) return "tired";
  if (HAPPY_RE.test(clean)) return "happy";
  return "neutral";
}

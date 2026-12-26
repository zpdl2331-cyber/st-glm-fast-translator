import { extension_settings, getContext } from "../../../extensions.js";
import { POPUP_TYPE, callGenericPopup } from "../../../popup.js";
import {
  saveSettingsDebounced,
  eventSource,
  event_types,
  chat,
  messageFormatting,
} from "../../../../script.js";

const MODULE_NAME = "glm_fast_translator";

const DEFAULT_SETTINGS = {
  enabled: true,
  autoTranslate: true,
  showInWandMenu: true,
  showFloatingIcon: false,
  fabPosition: null,
  soundOnComplete: false,
  profileId: "",
  stream: true,
  parallel: false,
  bilingualDialogue: false,
  bilingualLang: "en",
  bilingualOrder: "en_first",
  bilingualBracket: "square",
  bilingualBracketEn: "",
  bilingualBracketJa: "",
  characterLangMap: {},
  translateUserInput: false,
  inputDisplayMode: "en",
  glossary: "",
  forbiddenWords: "",
  protectInfoBlocks: true,
  ignoreTags: "",
  glmFilter: true,
  geminiStylePatch: false,
  compressNarration: false,
  customRule: "",
  customRules: [],
  customRulesMigrated: false,
  pruneHistoryOnAdopt: false,
  useCustomPrompt: false,
  customPrompt: "",
  customPrompts: [],
  customPromptsMigrated: false,
};

const DEFAULT_THINKING_TAGS = ["think", "thought", "thinking", "reasoning", "antthinking"];
const MAX_TRANSLATION_HISTORY = 5;
const KO_CHAR_RE = /[가-힣]/;
const EN_CHAR_RE = /[A-Za-z]/;
const JA_CHAR_RE = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\u4E00-\u9FFF]/;

const activeControllers = new Map();

let sharedAudioCtx = null;

function playCompletionSound() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!sharedAudioCtx) {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === "suspended") {
      sharedAudioCtx.resume();
    }

    const now = sharedAudioCtx.currentTime;
    const notes = [1046.5, 1318.5]; // C6 -> E6 맑은 2음 차임
    notes.forEach((freq, idx) => {
      const osc = sharedAudioCtx.createOscillator();
      const gain = sharedAudioCtx.createGain();
      const start = now + idx * 0.08;

      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, start);

      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(0.12, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.28);

      osc.connect(gain);
      gain.connect(sharedAudioCtx.destination);
      osc.start(start);
      osc.stop(start + 0.3);
    });
  } catch {
    // 오디오 재생 불가 환경 무시
  }
}

function getCurrentCharacterInfo() {
  try {
    const ctx = getContext?.();
    if (!ctx) return { key: "", label: "" };

    if (ctx.groupId) {
      const grp = Array.isArray(ctx.groups)
        ? ctx.groups.find((g) => g && g.id === ctx.groupId)
        : null;
      return {
        key: `group:${ctx.groupId}`,
        label: String(grp?.name || "그룹 채팅").trim(),
      };
    }

    if (
      ctx.characterId !== undefined &&
      ctx.characterId !== null &&
      Array.isArray(ctx.characters) &&
      ctx.characters[ctx.characterId]
    ) {
      const char = ctx.characters[ctx.characterId];
      const name = String(char?.name || ctx.name2 || "").trim();
      const key = char?.avatar ? `char:${char.avatar}` : name ? `name:${name}` : "";
      return { key, label: name };
    }

    const fallbackName = String(ctx.name2 || "").trim();
    if (fallbackName) {
      return { key: `name:${fallbackName}`, label: fallbackName };
    }
  } catch {
    // 컨텍스트 읽기 실패 시 무시
  }
  return { key: "", label: "" };
}

function getCharacterLangOverride() {
  const { key } = getCurrentCharacterInfo();
  if (!key) return "";
  const map = extension_settings[MODULE_NAME]?.characterLangMap;
  const val = map && typeof map === "object" ? map[key] : "";
  return val === "ko" || val === "en" || val === "ja" ? val : "";
}

function setCharacterLangOverride(lang) {
  const { key } = getCurrentCharacterInfo();
  if (!key) return;
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  const prevMap = extension_settings[MODULE_NAME].characterLangMap;
  const map = prevMap && typeof prevMap === "object" ? { ...prevMap } : {};
  if (!lang || map[key] === lang) {
    delete map[key];
  } else {
    map[key] = lang;
  }
  extension_settings[MODULE_NAME].characterLangMap = map;
  saveSettingsDebounced();
}

function getSettings() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  const merged = Object.assign({}, DEFAULT_SETTINGS, extension_settings[MODULE_NAME]);
  const override = getCharacterLangOverride();
  if (override === "ko") {
    merged.bilingualDialogue = false;
  } else if (override === "en") {
    merged.bilingualDialogue = true;
    merged.bilingualLang = "en";
  } else if (override === "ja") {
    merged.bilingualDialogue = true;
    merged.bilingualLang = "ja";
  }
  if (merged.bilingualLang === "ja") {
    merged.bilingualBracket = merged.bilingualBracketJa || merged.bilingualBracket || "corner";
  } else {
    merged.bilingualBracket = merged.bilingualBracketEn || merged.bilingualBracket || "square";
  }
  return merged;
}

function syncBilingualControlsUI() {
  const effective = getSettings();
  const { key, label } = getCurrentCharacterInfo();
  const override = getCharacterLangOverride();

  const bilingualToggle = document.getElementById("glm_ft_bilingual");
  const bilingualLangSelect = document.getElementById("glm_ft_bilingual_lang");
  const bilingualOrderSelect = document.getElementById("glm_ft_bilingual_order");
  const bilingualBracketSelect = document.getElementById("glm_ft_bilingual_bracket");
  const bilingualOptions = document.getElementById("glm_ft_bilingual_options");

  if (bilingualToggle) {
    bilingualToggle.checked = Boolean(effective.bilingualDialogue);
  }
  if (bilingualLangSelect) {
    bilingualLangSelect.value = effective.bilingualLang || "en";
  }
  if (bilingualBracketSelect) {
    bilingualBracketSelect.value = effective.bilingualBracket || "square";
  }
  if (bilingualOptions) {
    bilingualOptions.style.display = effective.bilingualDialogue ? "flex" : "none";
  }
  if (bilingualLangSelect && bilingualOrderSelect) {
    const isJa = bilingualLangSelect.value === "ja";
    const optEnFirst = bilingualOrderSelect.querySelector('option[value="en_first"]');
    const optKoFirst = bilingualOrderSelect.querySelector('option[value="ko_first"]');
    if (optEnFirst) optEnFirst.textContent = isJa ? "일본어 → 한글" : "영어 → 한글";
    if (optKoFirst) optKoFirst.textContent = isJa ? "한글 → 일본어" : "한글 → 영어";
  }

  const charLabelEl = document.getElementById("glm_ft_char_lang_label");
  if (charLabelEl) {
    if (key) {
      charLabelEl.textContent = override ? `👤 ${label} · 자동` : `👤 ${label}`;
    } else {
      charLabelEl.textContent = "👤 캐릭터 채팅방에서 설정";
    }
  }

  document.querySelectorAll(".glm-ft-char-lang-btn").forEach((btn) => {
    btn.disabled = !key;
    btn.classList.toggle("active", Boolean(key && override === btn.dataset.lang));
  });
}

function updateSetting(key, value) {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  extension_settings[MODULE_NAME][key] = value;
  saveSettingsDebounced();
}

function getCustomRules() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  const stored = extension_settings[MODULE_NAME];
  if (Array.isArray(stored.customRules)) {
    return stored.customRules;
  }
  if (!stored.customRulesMigrated && stored.customRule && String(stored.customRule).trim()) {
    const migrated = [
      {
        id: "rule_legacy",
        name: "기본 추가 지침",
        content: String(stored.customRule).trim(),
        enabled: true,
      },
    ];
    stored.customRules = migrated;
    stored.customRulesMigrated = true;
    saveSettingsDebounced();
    return migrated;
  }
  stored.customRules = [];
  stored.customRulesMigrated = true;
  return stored.customRules;
}

function saveCustomRules(rules) {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  extension_settings[MODULE_NAME].customRules = Array.isArray(rules) ? rules : [];
  extension_settings[MODULE_NAME].customRulesMigrated = true;
  saveSettingsDebounced();
}

function getCustomPrompts() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  const stored = extension_settings[MODULE_NAME];
  if (Array.isArray(stored.customPrompts)) {
    return stored.customPrompts;
  }
  if (!stored.customPromptsMigrated && stored.customPrompt && String(stored.customPrompt).trim()) {
    const migrated = [
      {
        id: "prompt_legacy",
        name: "기본 나만의 프롬프트",
        content: String(stored.customPrompt).trim(),
        enabled: true,
      },
    ];
    stored.customPrompts = migrated;
    stored.customPromptsMigrated = true;
    saveSettingsDebounced();
    return migrated;
  }
  stored.customPrompts = [];
  stored.customPromptsMigrated = true;
  return stored.customPrompts;
}

function saveCustomPrompts(prompts) {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  extension_settings[MODULE_NAME].customPrompts = Array.isArray(prompts) ? prompts : [];
  extension_settings[MODULE_NAME].customPromptsMigrated = true;
  saveSettingsDebounced();
}

function getActiveCustomPrompt() {
  const active = getCustomPrompts().find((p) => p.enabled && p.content?.trim());
  return active ? active.content.trim() : "";
}

function getBilingualBrackets(settings) {
  if (settings?.bilingualBracket === "round") {
    return {
      quoteOpen: '"',
      quoteClose: '"',
      open: "(",
      close: ")",
      re: /\([^)\n]+\)/,
      isCorner: false,
    };
  }
  if (settings?.bilingualBracket === "corner") {
    return {
      quoteOpen: "「",
      quoteClose: "」",
      open: "[",
      close: "]",
      re: /\[[^\]\n]+\]/,
      isCorner: true,
    };
  }
  return {
    quoteOpen: '"',
    quoteClose: '"',
    open: "[",
    close: "]",
    re: /\[[^\]\n]+\]/,
    isCorner: false,
  };
}

/**
 * 용어집 파싱 ("원문=번역" 또는 "원문: 번역" 형태)
 */
function parseGlossary(glossaryStr) {
  if (!glossaryStr) return [];
  return glossaryStr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const sepIdx = line.includes("=") ? line.indexOf("=") : line.indexOf(":");
      if (sepIdx === -1) return null;
      const src = line.slice(0, sepIdx).trim();
      const dst = line.slice(sepIdx + 1).trim();
      if (!src || !dst) return null;
      return { src, dst };
    })
    .filter(Boolean);
}

/**
 * 유저 인풋(한글 -> 영어) 전용 시스템 프롬프트
 */
function buildUserInputPrompt(settings) {
  const rules = [
    "Translate the Korean roleplay/novel user input into natural, vivid English.",
    "Preserve all Markdown formatting (*italics* for actions, \"quotes\" for dialogue, line breaks) and emotional nuance.",
    "Output ONLY the English translation. Never add explanations or notes.",
  ];

  const glossaryItems = parseGlossary(settings.glossary);
  if (glossaryItems.length > 0) {
    // 영->한 용어집을 반대 방향(한글->영어)으로 적용
    const pairs = glossaryItems
      .filter((item) => /[A-Za-z]/.test(item.src))
      .map((item) => `${item.dst} -> ${item.src}`);
    if (pairs.length > 0) {
      rules.push(`Glossary (MUST use these English names/terms): ${pairs.join(", ")}`);
    }
  }

  return rules.join("\n");
}
function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 띵킹 태그(기본 보호) + 사용자 지정 제외 태그(ignoreTags)를 번역 전에 떼어내어 원문 그대로 보존
 */
function extractProtectedInfoBlocks(text, settings) {
  if (!text) return { text, blocks: [] };

  const userTags = (settings.ignoreTags || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const mergedTags = [];
  const seenLower = new Set();
  for (const t of [...DEFAULT_THINKING_TAGS, ...userTags]) {
    const low = t.toLowerCase();
    if (!seenLower.has(low)) {
      seenLower.add(low);
      mergedTags.push(t);
    }
  }

  if (mergedTags.length === 0) {
    return { text, blocks: [] };
  }

  const blocks = [];
  let working = text;

  const preserveMatch = (regex) => {
    working = working.replace(regex, (match) => {
      const token = `__GLM_INFOBLOCK_${blocks.length}__`;
      blocks.push(match);
      return token;
    });
  };

  for (const tag of mergedTags) {
    const escaped = escapeRegex(tag);
    preserveMatch(
      new RegExp(`\\[\\[${escaped}\\]\\][\\s\\S]*?\\[\\[\\/${escaped}\\]\\]`, "gi")
    );
    preserveMatch(
      new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`, "gi")
    );
  }

  return { text: working, blocks };
}

function restoreInfoBlocks(text, blocks) {
  if (!text || !blocks || blocks.length === 0) return text;
  let restored = text;
  for (let i = 0; i < blocks.length; i++) {
    restored = restored.replaceAll(`__GLM_INFOBLOCK_${i}__`, blocks[i]);
  }
  return restored;
}

function cleanDashesInSegment(segment) {
  let cleaned = segment;
  cleaned = cleaned.replace(/[—–](?=["”'’\s]*(?:\n|$))/g, "...");
  cleaned = cleaned.replace(/\s*[—–]\s*([^—–\n]+?)\s*[—–]\s*/g, ", $1, ");
  cleaned = cleaned.replace(/\s*[—–]\s*/g, ", ");
  cleaned = cleaned.replace(/,\s*,+/g, ",");
  return cleaned;
}

function preprocessGlmText(text, settings) {
  if (!text || !settings.glmFilter) return text;

  // 한영병기 모드일 때는 큰따옴표("..." / “...”) 안의 영어 원문 대시는 그대로 보존하고 지문만 정리
  if (settings.bilingualDialogue) {
    return text.replace(/([^"“”]+)|("[^"]*"|“[^”]*”)/g, (match, narration, dialogue) => {
      if (dialogue) return dialogue;
      return cleanDashesInSegment(narration);
    });
  }

  return cleanDashesInSegment(text);
}

/**
 * 젬마(Gemma) 등 경량 모델에 최적화된 짧고 명확한 번역+윤문 시스템 프롬프트
 */
function buildSystemPrompt(settings, previousContext = "") {
  const rules = [];

  const activeCustomPrompt = settings.useCustomPrompt ? getActiveCustomPrompt() : "";
  if (activeCustomPrompt) {
    rules.push(activeCustomPrompt);
  } else {
    rules.push(
      "Translate the English roleplay/novel text into natural, modern, fluent Korean.",
      "Write like a skilled Korean novelist. Never translate English verbs or adjectives word-for-word when they sound awkward in Korean; choose vivid, natural Korean expressions that fit the scene.",
      "For dialogue, use natural everyday spoken Korean (구어체). NEVER use stiff/archaic translation endings like '~더군', '~보군', '~거군', '~않겠어', '~하네', '~로군' unless the character is explicitly elderly or historical.",
      "Keep speech levels (반말/존댓말) consistent within the response, and preserve Markdown formatting (*italics*, quotes, line breaks).",
      settings.bilingualDialogue
        ? settings.bilingualLang === "ja"
          ? "Output ONLY the translated text with Korean-Japanese bilingual dialogue. For narration outside quotation marks, use Korean only. Never leave English text in dialogue. Never add explanations, notes, or invent new narration, actions, or dialogue that do not exist in the source text."
          : "Output ONLY the translated text with bilingual dialogue. For narration outside quotation marks, use Korean only. Never add explanations, notes, or invent new narration, actions, or dialogue that do not exist in the source text."
        : "Output ONLY the Korean translation. Never add explanations, notes, or English text outside dialogue. NEVER invent or insert new narration, actions, or dialogue that do not exist in the source text."
    );

    if (settings.glmFilter) {
      rules.push(
        "NEVER use em-dashes (—) or en-dashes (–) in Korean text. Use natural Korean commas, periods, or '...' for interrupted speech. If an English sentence cuts off mid-clause (e.g. 'make me —'), phrase it smoothly so '...' lands naturally at the END of the Korean clause without leaving an awkward blank in the middle."
      );
      rules.push(
        "Do NOT translate English idioms, quirky metaphors, or roundabout sentences literally (e.g., avoid awkward literal phrases like 'doing that thing streets do' or 'listed terms and conditions'). Rewrite them into clear, natural Korean meaning so a Korean reader understands instantly without effort."
      );
    }

    if (settings.geminiStylePatch) {
      let rawUser = "";
      let rawChar = "";
      try {
        const ctx = getContext?.();
        rawUser = String(ctx?.name1 || "").trim();
        rawChar = String(ctx?.name2 || "").trim();
      } catch {
        // 컨텍스트 읽기 실패 시 무시
      }

      const patchGlossary = parseGlossary(settings.glossary);
      const resolveName = (raw) => {
        if (!raw) return "";
        const found = patchGlossary.find(
          (item) => item.src.toLowerCase() === raw.toLowerCase()
        );
        return found ? found.dst : raw;
      };

      const userDisplay = resolveName(rawUser);
      const charDisplay = resolveName(rawChar);

      const formatNameHint = (display, roleLabel) => {
        if (!display) return "";
        if (/^[가-힣]{3}$/.test(display)) {
          return `${roleLabel}: ${display} (지문에서 '${display.slice(1)}'와 자연스럽게 섞어 쓰기)`;
        }
        if (/[A-Za-z]/.test(display)) {
          return `${roleLabel}: ${display} (지문에서는 반드시 자연스러운 한글 표기로)`;
        }
        return `${roleLabel}: ${display}`;
      };

      const nameParts = [
        formatNameHint(userDisplay, "User"),
        formatNameHint(charDisplay, "Character"),
      ].filter(Boolean);
      const nameLine = nameParts.join(", ");

      const exChar = /^[가-힣]{3}$/.test(charDisplay)
        ? charDisplay.slice(1)
        : /[가-힣]/.test(charDisplay)
        ? charDisplay
        : "준호";
      const exUser = /^[가-힣]{3}$/.test(userDisplay)
        ? userDisplay.slice(1)
        : /[가-힣]/.test(userDisplay)
        ? userDisplay
        : "서연";

      rules.push(
        "[잼민이 패치 — 최우선 문체 지침] 번역기 티를 완전히 빼고, 한국인이 처음부터 쓴 자연스러운 한국 웹소설처럼 의역하세요."
      );
      rules.push(
        `1) 이름·대명사: 지문에서 '그/그의/그녀/그녀의/그것'을 반복하지 마세요(한 문단에 최대 1회 이하). 문단 첫 문장이나 시점이 바뀔 때는 캐릭터·유저의 한글 이름을 자연스럽게 쓰고(영어 이름은 반드시 자연스러운 한글 표기로), 같은 문장 안에 이름과 '그/그녀'를 중복해 쓰지 마세요. 같은 인물의 연속 동작은 주어를 생략하고, '자신의' 대신 '제'를 자연스럽게 쓰세요.${nameLine ? ` (${nameLine})` : ""}`
      );
      rules.push(
        "2) 범용 의역·호흡: 영어식 신체·감정 관용 표현을 단어 그대로 직역하지 말고 한국 소설에서 실제로 쓰는 생생한 동작·표현으로 옮기세요. 영어식 명사형 마무리('~의 그것', '~의 표현')나 불필요한 지시어('그런 ~')를 빼고, 한국어 특유의 자연스러운 동사와 연결어미(~더니, ~고는, ~자마자)로 이어 쓰세요. 수식어가 긴 영어 문장은 두 문장으로 간결하게 끊으세요."
      );
      rules.push(
        "3) 대사·배경·사실 보존: 대사는 불필요한 주어('난 너를/나는 네가')를 줄이고 실제 한국인이 말하는 자연스러운 입말로 옮기되, 캐릭터 고유의 성격·어조·감정 강도는 임의로 바꾸지 마세요. 원문에 한국어가 섞여 있으면 어색한 표현만 자연스럽게 다듬으세요. 배경 문화권에 맞는 자연스러운 일상 어휘를 쓰되(한국 배경이면 한국 일상어, 외국 배경이면 원작 분위기 유지), 원문의 실제 동작과 사실은 절대 바꾸지 마세요."
      );
      rules.push(
        `4) 문체 호흡 참고 (단어 복붙 금지, 자연스러운 흐름만 참고):\n❌ "그가 그녀를 바라보았다. 그녀는 발끝을 모았다. 그는 그녀가 놀랄 정도로 강하게 그녀를 끌어당겼다."\n⭕ "${exChar}가 ${exUser}를 바라보았다. 발끝을 안으로 모은 채였다. 숨이 턱 막힐 만큼 거칠게 문 안쪽으로 끌어당겼다."`
      );
    }

    if (settings.compressNarration) {
      rules.push(
        "Keep all dialogue 100% intact, but trim redundant inner monologues and repetitive descriptions in narration by ~20% for brisk pacing."
      );
    }

    const activeRules = getCustomRules().filter((r) => r.enabled && r.content?.trim());
    if (activeRules.length > 0) {
      const ruleLines = activeRules.map((r) => `- ${r.content.trim()}`).join("\n");
      rules.push(`Additional style rules:\n${ruleLines}`);
    }
  }

  if (settings.protectInfoBlocks) {
    rules.push(
      "Preserve any __GLM_INFOBLOCK_N__ placeholder tokens EXACTLY as-is. If structured status/info blocks (like [[...]], <...>, or JSON) are present, keep all tag names, brackets, JSON keys, and existing Korean text exact, and translate ONLY English text values into concise Korean (do NOT apply bilingual dialogue formatting inside info blocks)."
    );
  }

  const glossaryItems = parseGlossary(settings.glossary);
  if (glossaryItems.length > 0) {
    const pairs = glossaryItems.map((item) => `${item.src} -> ${item.dst}`);
    rules.push(`Glossary / Tone (MUST follow strictly): ${pairs.join(", ")}`);
  }

  if (settings.forbiddenWords && settings.forbiddenWords.trim()) {
    rules.push(
      `FORBIDDEN Korean words/phrases (NEVER output any of these): ${settings.forbiddenWords.trim()}`
    );
  }

  if (previousContext) {
    rules.push(
      `[Context from immediately preceding paragraph for tone/pronoun continuity ONLY - DO NOT translate this context]:\n"""${previousContext}"""`
    );
  }

  if (settings.bilingualDialogue) {
    const { quoteOpen, quoteClose, open: openB, close: closeB } = getBilingualBrackets(settings);

    if (settings.bilingualLang === "ja") {
      const ex1 =
        settings.bilingualOrder === "ko_first"
          ? `${quoteOpen}내가 최강이니까. ${openB}俺が最強だからさ。${closeB}${quoteClose}`
          : `${quoteOpen}俺が最強だからさ。 ${openB}내가 최강이니까.${closeB}${quoteClose}`;
      const ex2 =
        settings.bilingualOrder === "ko_first"
          ? `${quoteOpen}진짜로? ${openB}マジで？${closeB}${quoteClose}`
          : `${quoteOpen}マジで？ ${openB}진짜로?${closeB}${quoteClose}`;
      const multiExample = `${ex1} 그는 웃었다. ${ex2}`;
      const orderDesc =
        settings.bilingualOrder === "ko_first"
          ? `the ENTIRE natural Korean translation of that quote first, followed by the ENTIRE natural spoken Japanese translation (matching the character's voice/tone) in ${openB}...${closeB}`
          : `the ENTIRE natural spoken Japanese translation (matching the character's voice/tone) first, followed by its ENTIRE natural Korean translation in ${openB}...${closeB}`;

      rules.push(
        `CRITICAL KOREAN-JAPANESE BILINGUAL DIALOGUE MODE (NEVER SKIP 2ND/3RD QUOTES): Keep narration (outside dialogue) in Korean only. Even though the source text is in English, for EVERY spoken quote in the message (including the 2nd, 3rd, and final quotes in the same paragraph), translate it into BOTH natural spoken Japanese AND natural spoken Korean, wrapped in ${quoteOpen}...${quoteClose} with ${orderDesc}. NEVER output Korean-only dialogue, NEVER leave English text in dialogue, NEVER repeat Korean twice inside one quote, and NEVER nest or leave unclosed brackets. Exact format (notice ALL quotes in a paragraph use it): ${multiExample}`
      );
      rules.push(
        "For the Japanese dialogue, NEVER use stiff textbook Japanese and NEVER mix Korean characters into the Japanese portion. Match each character's distinct voice, pronouns (e.g., 俺/僕/私, 君/お前), politeness level, sentence endings, hesitations, and roughness strictly to the scene and personality.",
        "Keep the emotional nuance, register (반말/존댓말), and intimacy of the Korean translation fully consistent with the Japanese line without flattening or exaggerating character tone."
      );
    } else {
      const ex1 =
        settings.bilingualOrder === "ko_first"
          ? `${quoteOpen}너 안 못생겼어. ${openB}You're not ugly.${closeB}${quoteClose}`
          : `${quoteOpen}You're not ugly. ${openB}너 안 못생겼어.${closeB}${quoteClose}`;
      const ex2 =
        settings.bilingualOrder === "ko_first"
          ? `${quoteOpen}평범하지도 않고. ${openB}You're not plain.${closeB}${quoteClose}`
          : `${quoteOpen}You're not plain. ${openB}평범하지도 않고.${closeB}${quoteClose}`;
      const multiExample = `${ex1} 그는 웃었다. ${ex2}`;
      const orderDesc =
        settings.bilingualOrder === "ko_first"
          ? `the ENTIRE Korean translation of that quote first, followed by the ENTIRE exact original English speech in ${openB}...${closeB}`
          : `the ENTIRE exact original English speech inside that quote first, followed by its ENTIRE Korean translation in ${openB}...${closeB}`;

      rules.push(
        `CRITICAL BILINGUAL DIALOGUE MODE (NEVER SKIP 2ND/3RD QUOTES): Keep narration (outside dialogue) in Korean only. For EVERY spoken quote in the message (including the 2nd, 3rd, and final quotes in the same paragraph), wrap it in ${quoteOpen}...${quoteClose} with ${orderDesc}. NEVER split sentence-by-sentence inside one quote, NEVER output Korean-only dialogue, NEVER repeat Korean twice inside one quote, and NEVER nest or leave unclosed brackets. Exact format (notice ALL quotes in a paragraph use it): ${multiExample}`
      );
    }
  }

  return rules.join("\n");
}

/**
 * 장문을 문단 기준으로 최대 3등분 (병렬 번역용)
 */
function splitIntoChunks(text, maxChunks = 3) {
  const paragraphs = text.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  if (paragraphs.length < 3 || text.length < 1500) {
    return [text];
  }

  const chunkCount = Math.min(maxChunks, paragraphs.length);
  const totalLen = text.length;
  const targetLen = Math.ceil(totalLen / chunkCount);

  const chunks = [];
  let current = [];
  let currentLen = 0;

  for (let i = 0; i < paragraphs.length; i++) {
    const p = paragraphs[i];
    current.push(p);
    currentLen += p.length;

    const remainingParagraphs = paragraphs.length - 1 - i;
    const remainingSlots = chunkCount - 1 - chunks.length;

    if (
      remainingSlots > 0 &&
      currentLen >= targetLen &&
      remainingParagraphs >= remainingSlots
    ) {
      chunks.push(current.join("\n\n"));
      current = [];
      currentLen = 0;
    }
  }

  if (current.length > 0) {
    chunks.push(current.join("\n\n"));
  }

  return chunks;
}

function getTailContext(text, maxChars = 180) {
  if (!text) return "";
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return "..." + trimmed.slice(-maxChars);
}

/**
 * 응답 객체에서 텍스트 추출
 */
function extractTextChunk(item) {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  return (
    item.text ??
    item.content ??
    item.delta ??
    item.message?.content ??
    item.choices?.[0]?.delta?.content ??
    item.choices?.[0]?.message?.content ??
    ""
  );
}

function get402FallbackMaxTokens(err, currentMaxTokens) {
  const parts = [err?.message, err?.cause?.message, err?.statusText, String(err || "")].filter(Boolean);
  const msg = parts.join(" ");
  const is402 =
    err?.status === 402 ||
    /\b402\b|payment required|insufficient credit|can only afford|fewer max_tokens|more credits/i.test(msg);
  if (!is402) return null;

  const affordMatch = msg.match(/can only afford\s+(\d+)|afford\s+(\d+)/i);
  const rawAfford = affordMatch ? Number(affordMatch[1] || affordMatch[2]) : 0;
  if (rawAfford > 0 && Number.isFinite(rawAfford)) {
    return Math.max(256, Math.floor(rawAfford * 0.92));
  }
  if (currentMaxTokens > 2048) return 2048;
  if (currentMaxTokens > 1024) return 1024;
  return 512;
}

/**
 * 실리태번 ConnectionManagerRequestService를 통해 연결 프로필로 요청
 */
async function callConnectionProfile({
  profileId,
  systemPrompt,
  userText,
  stream,
  signal,
  temperature = 0.2,
  onDelta,
  maxTokensOverride = null,
  _retried402 = false,
}) {
  const context = getContext();
  const service = context.ConnectionManagerRequestService;

  if (!service || typeof service.sendRequest !== "function") {
    throw new Error(
      "실리태번 ConnectionManagerRequestService를 찾을 수 없습니다. 실리태번 버전을 확인해 주세요."
    );
  }

  const messages = [
    { role: "system", content: systemPrompt },
    { role: "user", content: userText },
  ];

  const settings = getSettings();
  const baseMaxTokens = settings.bilingualDialogue
    ? Math.max(2048, Math.min(16384, userText.length * 4))
    : Math.max(1536, Math.min(12288, userText.length * 3));
  const maxTokens = maxTokensOverride
    ? Math.max(256, Math.min(baseMaxTokens, Math.floor(maxTokensOverride)))
    : baseMaxTokens;

  let response;
  let fullText = "";

  try {
    response = await service.sendRequest(
      profileId,
      messages,
      maxTokens,
      {
        stream: Boolean(stream),
        signal,
        extractData: true,
        includePreset: false,
        includeInstruct: false,
      },
      { temperature }
    );

    // 일부 실리태번 버전은 스트림 제너레이터 함수를 반환함
    if (typeof response === "function") {
      response = response();
    }

    // 스트리밍(AsyncIterable) 응답 처리
    if (response && typeof response === "object" && Symbol.asyncIterator in response) {
      for await (const chunk of response) {
        if (signal?.aborted) break;
        const piece = extractTextChunk(chunk);
        if (!piece) continue;

        if (fullText && piece.length >= fullText.length && piece.startsWith(fullText)) {
          fullText = piece;
        } else {
          fullText += piece;
        }
        if (onDelta) onDelta(fullText);
      }

      if (fullText.trim()) {
        return fullText;
      }

      // 스트리밍 결과가 비었으면 비스트리밍으로 1회 자동 폴백
      if (stream && !signal?.aborted) {
        console.warn("[GLM Fast Translator] Empty stream result, falling back to non-stream.");
        return callConnectionProfile({
          profileId,
          systemPrompt,
          userText,
          stream: false,
          signal,
          temperature,
          onDelta,
          maxTokensOverride,
          _retried402,
        });
      }
      return fullText;
    }
  } catch (err) {
    if (!fullText.trim() && !_retried402 && !signal?.aborted) {
      const fallbackTokens = get402FallbackMaxTokens(err, maxTokens);
      if (fallbackTokens && fallbackTokens < maxTokens) {
        console.warn(
          `[GLM Fast Translator] HTTP 402 detected (maxTokens=${maxTokens}). Retrying once with ${fallbackTokens}.`
        );
        return callConnectionProfile({
          profileId,
          systemPrompt,
          userText,
          stream,
          signal,
          temperature,
          onDelta,
          maxTokensOverride: fallbackTokens,
          _retried402: true,
        });
      }
    }
    throw err;
  }

  // 비스트리밍 응답 처리
  const content = extractTextChunk(response);
  if (!content && stream && !signal?.aborted) {
    console.warn("[GLM Fast Translator] Unexpected stream response shape, falling back:", response);
    return callConnectionProfile({
      profileId,
      systemPrompt,
      userText,
      stream: false,
      signal,
      temperature,
      onDelta,
      maxTokensOverride,
      _retried402,
    });
  }

  if (onDelta && content) onDelta(content);
  return content;
}

function splitBracketParts(inner, openB, closeB) {
  const trimmed = String(inner || "").trim();
  if (!trimmed.endsWith(closeB)) return null;
  let depth = 0;
  let openIdx = -1;
  for (let i = trimmed.length - 1; i >= 0; i--) {
    const ch = trimmed[i];
    if (ch === closeB) depth++;
    else if (ch === openB) {
      depth--;
      if (depth === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx <= 0) return null;
  const outerPart = trimmed.slice(0, openIdx).trim();
  const innerPart = trimmed.slice(openIdx + 1, trimmed.length - 1).trim();
  if (!outerPart || !innerPart) return null;
  return { outerPart, innerPart };
}

function extractDialogueQuotes(text, includeCorner = false) {
  if (!text) return [];
  const re = includeCorner
    ? /「([^」\n]+)」|"([^"\n]+)"|“([^”\n]+)”/g
    : /"([^"\n]+)"|“([^”\n]+)”/g;
  return String(text).match(re) || [];
}

function isValidBilingualInner(qInner, settings) {
  const { open: openB, close: closeB, re: bracketRe, isCorner } = getBilingualBrackets(settings);
  const isJa = settings.bilingualLang === "ja";
  const foreignRe = isJa ? JA_CHAR_RE : EN_CHAR_RE;

  if (isCorner && (qInner.includes("「") || qInner.includes("」"))) return false;
  const openCount = qInner.split(openB).length - 1;
  const closeCount = qInner.split(closeB).length - 1;
  if (openCount !== closeCount || openCount === 0) return false;

  const parts = splitBracketParts(qInner, openB, closeB);
  if (!parts) return false;

  const outerHasKo = KO_CHAR_RE.test(parts.outerPart);
  const innerHasKo = KO_CHAR_RE.test(parts.innerPart);
  const outerHasForeign = foreignRe.test(parts.outerPart);
  const innerHasForeign = foreignRe.test(parts.innerPart);

  // 앞뒤 한글 중복 또는 원어 누락 차단
  if (outerHasKo && innerHasKo) return false;
  if (isJa && !outerHasForeign && !innerHasForeign) return false;

  return (
    bracketRe.test(qInner) &&
    ((outerHasForeign && innerHasKo && !outerHasKo) ||
      (outerHasKo && innerHasForeign && !innerHasKo))
  );
}

function countValidBilingualQuotes(text, settings) {
  if (!text || !settings?.bilingualDialogue) return 0;
  const { isCorner } = getBilingualBrackets(settings);
  const quotes = extractDialogueQuotes(text, isCorner);
  let count = 0;
  for (const q of quotes) {
    if (isValidBilingualInner(q.slice(1, -1), settings)) count++;
  }
  return count;
}

function isMissingBilingual(sourceChunk, translatedChunk, settings) {
  if (!settings.bilingualDialogue || !translatedChunk) return false;
  // 원문에서 실제 문장형 대사(2단어 이상 또는 12자 이상, 직선/스마트 따옴표 모두 지원)만 추출해 검사
  const rawQuotes = sourceChunk.match(/"([^"\n]+)"|“([^”\n]+)”/g) || [];
  const sourceDialogues = rawQuotes.filter((q) => {
    const inner = q.slice(1, -1).trim();
    if (!inner || /__GLM_INFOBLOCK_\d+__/.test(inner)) return false;
    return /\s/.test(inner) || inner.length >= 12;
  });
  if (sourceDialogues.length === 0) return false;

  const { open: openB, close: closeB, isCorner } = getBilingualBrackets(settings);
  const isJa = settings.bilingualLang === "ja";
  const foreignRe = isJa ? JA_CHAR_RE : EN_CHAR_RE;

  const translatedQuotes = extractDialogueQuotes(translatedChunk, isCorner);
  let bilingualCount = 0;
  let koreanOnlyQuotes = 0;

  for (const q of translatedQuotes) {
    const qInner = q.slice(1, -1);
    const openCount = qInner.split(openB).length - 1;
    const closeCount = qInner.split(closeB).length - 1;

    // 괄호 짝이 맞지 않거나, 낫표 모드에서 안쪽에 「/」가 중첩된 경우 단 1개라도 즉시 재시도
    if (openCount !== closeCount) return true;
    if (isCorner && (qInner.includes("「") || qInner.includes("」"))) return true;

    const parts = splitBracketParts(qInner, openB, closeB);
    if (parts) {
      const outerHasKo = KO_CHAR_RE.test(parts.outerPart);
      const innerHasKo = KO_CHAR_RE.test(parts.innerPart);
      const outerHasForeign = foreignRe.test(parts.outerPart);
      const innerHasForeign = foreignRe.test(parts.innerPart);

      // 한글[한글] 또는 한국어 「일본어 「한국어」 형태(앞뒤 한글 중복) 단 1개라도 즉시 재시도
      if (outerHasKo && innerHasKo) {
        return true;
      }
      // 한일병기 모드인데 일본어 없이 영어만 남아있는 경우(영어[한글]) 단 1개라도 즉시 재시도
      if (isJa && !outerHasForeign && !innerHasForeign && (EN_CHAR_RE.test(parts.outerPart) || EN_CHAR_RE.test(parts.innerPart))) {
        return true;
      }
    } else if (isJa && !JA_CHAR_RE.test(qInner) && EN_CHAR_RE.test(qInner)) {
      return true;
    } else if (openCount === 0 && KO_CHAR_RE.test(qInner) && !foreignRe.test(qInner)) {
      koreanOnlyQuotes++;
    }

    if (isValidBilingualInner(qInner, settings)) {
      bilingualCount++;
    }
  }

  if (bilingualCount === 0) return true;
  if (translatedQuotes.length > sourceDialogues.length && koreanOnlyQuotes > 0) return true;
  if (sourceDialogues.length >= 2 && bilingualCount < Math.ceil(sourceDialogues.length * 0.85)) {
    return true;
  }
  return false;
}

/**
 * 모델이 한영/한일병기 순서 또는 낫표 따옴표를 어긴 경우 설정된 형식으로 자동 교정
 */
function normalizeBilingualOrder(text, settings) {
  if (!settings?.bilingualDialogue || !text) return text;
  const { quoteOpen, quoteClose, open: openB, close: closeB, isCorner } = getBilingualBrackets(settings);
  const foreignRe = settings.bilingualLang === "ja" ? JA_CHAR_RE : EN_CHAR_RE;

  let working = text;
  if (isCorner) {
    // "「...」" 처럼 낫표 바깥에 큰따옴표가 한 번 더 씌워진 경우 정리
    working = working.replace(/(["“])\s*(「[^」\n]+」)\s*(["”])/g, "$2");
  }

  return working.replace(/(「)([^」\n]+)(」)|(["“])([^"”\n]+)(["”])/g, (full, cO, cInner, cC, qO, qInner, qC) => {
    const openQ = cO || qO;
    const inner = cO ? cInner : qInner;
    const closeQ = cC || qC;

    const parts = splitBracketParts(inner, openB, closeB);
    if (!parts) return full;

    let { outerPart, innerPart } = parts;
    const outerHasKo = KO_CHAR_RE.test(outerPart);
    const innerHasKo = KO_CHAR_RE.test(innerPart);
    const outerHasForeign = foreignRe.test(outerPart);
    const innerHasForeign = foreignRe.test(innerPart);

    const shouldFlipToForeignFirst =
      settings.bilingualOrder !== "ko_first" &&
      outerHasKo &&
      !innerHasKo &&
      innerHasForeign;
    const shouldFlipToKoFirst =
      settings.bilingualOrder === "ko_first" &&
      !outerHasKo &&
      outerHasForeign &&
      innerHasKo;

    if (shouldFlipToForeignFirst || shouldFlipToKoFirst) {
      const tmp = outerPart;
      outerPart = innerPart;
      innerPart = tmp;
    }

    const useCornerQuote = isCorner && ((KO_CHAR_RE.test(outerPart) && foreignRe.test(innerPart)) || (foreignRe.test(outerPart) && KO_CHAR_RE.test(innerPart)));
    const finalOpenQ = useCornerQuote ? quoteOpen : openQ;
    const finalCloseQ = useCornerQuote ? quoteClose : closeQ;

    return `${finalOpenQ}${outerPart} ${openB}${innerPart}${closeB}${finalCloseQ}`;
  });
}

function getMessageElement(mesId) {
  return document.querySelector(`#chat .mes[mesid="${mesId}"]`);
}

/**
 * 스트리밍 중 브라우저 버벅거림 없이 대사(<q>)·기울임(*)만 0.1ms 만에 가볍게 색칠
 */
function formatStreamingPreview(rawText) {
  const escaped = rawText
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  return escaped
    .replace(/"([^"\n]+)"/g, '<q>"$1"</q>')
    .replace(/\*([^*\n]+)\*/g, "<em>$1</em>")
    .replace(/\n/g, "<br>");
}

function renderMessageText(mesId, rawText, isStreaming = false) {
  const mesEl = getMessageElement(mesId);
  if (!mesEl) return;

  const textEl = mesEl.querySelector(".mes_text");
  if (!textEl) return;

  textEl.style.whiteSpace = "";
  if (isStreaming) {
    textEl.innerHTML = formatStreamingPreview(rawText);
    return;
  }

  const msg = chat[mesId];
  const formatted = messageFormatting(
    rawText,
    msg?.name || "",
    Boolean(msg?.is_system),
    Boolean(msg?.is_user),
    mesId
  );
  textEl.innerHTML = formatted;
}

function ensureMessageControls(mesId) {
  const msg = chat[mesId];
  if (!msg || msg.is_user) return;

  const mesEl = getMessageElement(mesId);
  if (!mesEl) return;

  const textEl = mesEl.querySelector(".mes_text");
  if (!textEl) return;

  let bar = mesEl.querySelector(".glm-ft-msg-bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "glm-ft-msg-bar";
    textEl.insertAdjacentElement("afterend", bar);
  }

  const hasTranslation = Boolean(msg.extra?.glm_translation);
  const showOriginal = Boolean(msg.extra?.glm_show_original);
  const isRunning = activeControllers.has(mesId);

  bar.innerHTML = "";

  if (isRunning) {
    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "glm-ft-pill-btn";
    stopBtn.textContent = "⏹ 번역 중지";
    stopBtn.addEventListener("click", () => {
      const ctrl = activeControllers.get(mesId);
      if (ctrl) ctrl.abort();
    });
    bar.appendChild(stopBtn);

    const badge = document.createElement("span");
    badge.className = "glm-ft-streaming-badge";
    badge.textContent = "💎 번역 중...";
    bar.appendChild(badge);
    return;
  }

  if (hasTranslation) {
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = `glm-ft-pill-btn ${!showOriginal ? "active" : ""}`;
    toggleBtn.textContent = showOriginal ? "🇰🇷 번역 보기" : "🇺🇸 원문 보기";
    toggleBtn.addEventListener("click", () => {
      const nextShowOriginal = !msg.extra.glm_show_original;
      setStoredTranslation(msg, msg.extra.glm_translation, nextShowOriginal, {
        mode: "toggle",
      });
      const textToShow = nextShowOriginal
        ? msg.mes
        : msg.extra.glm_translation;
      renderMessageText(mesId, textToShow, false);
      ensureMessageControls(mesId);
      getContext().saveChat?.();
    });
    bar.appendChild(toggleBtn);
  }

  const history = hasTranslation ? getSwipeHistory(msg) : [];
  if (history.length >= 2) {
    const drawerBtn = document.createElement("button");
    drawerBtn.type = "button";
    drawerBtn.className = "glm-ft-pill-btn";
    drawerBtn.textContent = `🗂️ 보관함 (${history.length})`;
    drawerBtn.addEventListener("click", () => {
      openTranslationDrawerPopup(mesId);
    });
    bar.appendChild(drawerBtn);
  } else {
    const retranslateBtn = document.createElement("button");
    retranslateBtn.type = "button";
    retranslateBtn.className = "glm-ft-pill-btn";
    retranslateBtn.textContent = hasTranslation ? "🔄 재번역" : "💎 번역하기";
    retranslateBtn.addEventListener("click", () => {
      translateMessage(mesId, true);
    });
    bar.appendChild(retranslateBtn);
  }

  if (hasTranslation) {
    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "glm-ft-pill-btn";
    editBtn.textContent = "✏️ 수정";
    editBtn.addEventListener("click", () => {
      openTranslationEditor(mesId);
    });
    bar.appendChild(editBtn);

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "glm-ft-pill-btn";
    deleteBtn.textContent = "🗑️ 번역 지우기";
    deleteBtn.addEventListener("click", () => {
      deleteStoredTranslation(msg);
      renderMessageText(mesId, msg.mes, false);
      ensureMessageControls(mesId);
      getContext().saveChat?.();
    });
    bar.appendChild(deleteBtn);
  }
}

/**
 * 번역본 전용 수정 팝업 (영어 원문은 건드리지 않음)
 */
async function openTranslationEditor(mesId) {
  const msg = chat[mesId];
  if (!msg || !msg.extra?.glm_translation) return;

  const wrap = document.createElement("div");
  wrap.style.textAlign = "left";
  wrap.style.display = "flex";
  wrap.style.flexDirection = "column";
  wrap.style.gap = "8px";

  const quickRow = document.createElement("div");
  quickRow.style.display = "flex";
  quickRow.style.gap = "6px";
  quickRow.style.alignItems = "center";

  const findInput = document.createElement("input");
  findInput.type = "text";
  findInput.className = "text_pole";
  findInput.style.flex = "1";
  findInput.style.minWidth = "0";
  findInput.placeholder = "찾을 단어";

  const replaceInput = document.createElement("input");
  replaceInput.type = "text";
  replaceInput.className = "text_pole";
  replaceInput.style.flex = "1";
  replaceInput.style.minWidth = "0";
  replaceInput.placeholder = "바꿀 단어";

  const replaceBtn = document.createElement("button");
  replaceBtn.type = "button";
  replaceBtn.className = "menu_button";
  replaceBtn.textContent = "바꾸기";
  replaceBtn.style.whiteSpace = "nowrap";
  replaceBtn.style.flex = "0 0 auto";
  replaceBtn.style.width = "auto";

  quickRow.appendChild(findInput);
  quickRow.appendChild(replaceInput);
  quickRow.appendChild(replaceBtn);

  const textarea = document.createElement("textarea");
  textarea.className = "text_pole";
  textarea.rows = 10;
  textarea.style.width = "100%";
  textarea.style.maxHeight = "50vh";
  textarea.style.lineHeight = "1.5";
  textarea.value = msg.extra.glm_translation;

  replaceBtn.addEventListener("click", () => {
    const target = findInput.value;
    if (!target) return;
    textarea.value = textarea.value.replaceAll(target, replaceInput.value);
    findInput.value = "";
    replaceInput.value = "";
  });

  wrap.appendChild(quickRow);
  wrap.appendChild(textarea);

  const confirmed = await callGenericPopup(wrap, POPUP_TYPE.CONFIRM, "", {
    wide: true,
    allowVerticalScrolling: true,
    okButton: "저장",
    cancelButton: "취소",
  });

  if (confirmed) {
    const updated = textarea.value.trim();
    if (updated) {
      setStoredTranslation(msg, updated, false, { mode: "replaceCurrent" });
      renderMessageText(mesId, updated, false);
      ensureMessageControls(mesId);
      getContext().saveChat?.();
    }
  }
}

function ensureSwipeHistory(saved, fallbackText = "") {
  if (!saved || typeof saved !== "object") {
    return { history: [], activeIdx: 0 };
  }
  let history = Array.isArray(saved.history)
    ? saved.history
        .filter((h) => h && typeof h.text === "string" && h.text.trim())
        .map((h) => ({ text: h.text, ts: h.ts || Date.now() }))
    : [];
  const baseText = saved.translation || fallbackText;
  if (history.length === 0 && baseText) {
    history = [{ text: baseText, ts: Date.now() }];
  }
  let activeIdx = Number.isInteger(saved.activeIdx) ? saved.activeIdx : history.length - 1;
  if (activeIdx < 0 || activeIdx >= history.length) {
    activeIdx = Math.max(0, history.length - 1);
  }
  return { history, activeIdx };
}

function getSwipeHistory(msg) {
  if (!msg?.extra) return [];
  const key = getSwipeTranslationKey(msg.mes);
  const saved = msg.extra.glm_translations_map?.[key];
  const { history } = ensureSwipeHistory(saved, msg.extra.glm_translation || "");
  return history;
}

function getSwipeActiveIdx(msg) {
  if (!msg?.extra) return 0;
  const key = getSwipeTranslationKey(msg.mes);
  const saved = msg.extra.glm_translations_map?.[key];
  const { activeIdx } = ensureSwipeHistory(saved, msg.extra.glm_translation || "");
  return activeIdx;
}

function adoptTranslationHistory(msg, idx, pruneOthers = false) {
  if (!msg?.extra) return null;
  const key = getSwipeTranslationKey(msg.mes);
  const map = msg.extra.glm_translations_map;
  if (!map || !map[key]) return null;
  const { history } = ensureSwipeHistory(map[key], msg.extra.glm_translation || "");
  if (idx < 0 || idx >= history.length) return null;

  const chosen = history[idx];
  const nextHistory = pruneOthers ? [{ text: chosen.text, ts: chosen.ts || Date.now() }] : history;
  const nextIdx = pruneOthers ? 0 : idx;

  map[key] = {
    translation: chosen.text,
    showOriginal: false,
    history: nextHistory,
    activeIdx: nextIdx,
  };
  msg.extra.glm_translation = chosen.text;
  msg.extra.glm_show_original = false;
  msg.extra.glm_source_text = msg.mes;
  return chosen.text;
}

function clearOtherTranslationHistory(msg) {
  if (!msg?.extra) return false;
  const key = getSwipeTranslationKey(msg.mes);
  const map = msg.extra.glm_translations_map;
  if (!map || !map[key]) return false;
  const { history, activeIdx } = ensureSwipeHistory(map[key], msg.extra.glm_translation || "");
  if (history.length <= 1) return false;
  const current = history[activeIdx] || history[history.length - 1];
  map[key] = {
    translation: current.text,
    showOriginal: Boolean(map[key].showOriginal),
    history: [{ text: current.text, ts: current.ts || Date.now() }],
    activeIdx: 0,
  };
  msg.extra.glm_translation = current.text;
  return true;
}

async function openTranslationDrawerPopup(mesId) {
  const msg = chat[mesId];
  if (!msg) return;
  const history = getSwipeHistory(msg);
  if (history.length === 0) return;

  const activeIdx = getSwipeActiveIdx(msg);
  let viewIdx = activeIdx;
  const settings = getSettings();

  const box = document.createElement("div");
  box.className = "glm-ft-drawer-popup";
  box.innerHTML = `
    <div class="glm-ft-drawer-header">
      <div class="glm-ft-drawer-title-wrap">
        <span>🗂️ 재번역 보관함</span>
        <span class="glm-ft-drawer-count" id="glm_ft_drawer_count"></span>
        <span class="glm-ft-drawer-active-badge" id="glm_ft_drawer_badge" style="display:none;">✅ 적용 중</span>
      </div>
      <div class="glm-ft-drawer-head-btns">
        <button type="button" class="menu_button" id="glm_ft_drawer_retrans">🔄 새 재번역</button>
        <button type="button" class="menu_button" id="glm_ft_drawer_clear">🧹 나머지 비우기</button>
      </div>
    </div>
    <div class="glm-ft-drawer-nav" id="glm_ft_drawer_nav"></div>
    <div class="glm-ft-drawer-viewer" id="glm_ft_drawer_viewer"></div>
    <div class="glm-ft-drawer-footer">
      <label class="glm-ft-drawer-prune-label">
        <input type="checkbox" id="glm_ft_drawer_prune" />
        <span>채택 시 나머지 정리</span>
      </label>
      <button type="button" class="menu_button glm-ft-drawer-adopt-btn" id="glm_ft_drawer_adopt">✅ 채택</button>
    </div>
  `;

  const countEl = box.querySelector("#glm_ft_drawer_count");
  const badgeEl = box.querySelector("#glm_ft_drawer_badge");
  const navEl = box.querySelector("#glm_ft_drawer_nav");
  const viewerEl = box.querySelector("#glm_ft_drawer_viewer");
  const pruneCb = box.querySelector("#glm_ft_drawer_prune");
  const adoptBtn = box.querySelector("#glm_ft_drawer_adopt");
  const retransBtn = box.querySelector("#glm_ft_drawer_retrans");
  const clearBtn = box.querySelector("#glm_ft_drawer_clear");

  pruneCb.checked = Boolean(settings.pruneHistoryOnAdopt);
  pruneCb.addEventListener("change", () => {
    updateSetting("pruneHistoryOnAdopt", pruneCb.checked);
  });

  const closeCurrentPopup = () => {
    const dialog = box.closest("dialog.popup, .popup");
    const okBtn = dialog?.querySelector?.(".popup-button-ok");
    if (okBtn) okBtn.click();
    else dialog?.close?.();
  };

  const renderView = () => {
    const curHistory = getSwipeHistory(msg);
    const curActive = getSwipeActiveIdx(msg);
    if (viewIdx < 0) viewIdx = 0;
    if (viewIdx >= curHistory.length) viewIdx = Math.max(0, curHistory.length - 1);

    countEl.textContent = `${viewIdx + 1} / ${curHistory.length}`;
    badgeEl.style.display = viewIdx === curActive ? "inline-block" : "none";

    navEl.innerHTML = "";
    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "menu_button";
    prevBtn.textContent = "◀";
    prevBtn.disabled = viewIdx <= 0;
    prevBtn.addEventListener("click", () => {
      if (viewIdx > 0) {
        viewIdx--;
        renderView();
      }
    });
    navEl.appendChild(prevBtn);

    curHistory.forEach((_, idx) => {
      const tabBtn = document.createElement("button");
      tabBtn.type = "button";
      tabBtn.className = `menu_button glm-ft-drawer-tab ${idx === viewIdx ? "active" : ""}`;
      tabBtn.textContent = idx === curActive ? `${idx + 1}★` : `${idx + 1}`;
      tabBtn.addEventListener("click", () => {
        viewIdx = idx;
        renderView();
      });
      navEl.appendChild(tabBtn);
    });

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "menu_button";
    nextBtn.textContent = "▶";
    nextBtn.disabled = viewIdx >= curHistory.length - 1;
    nextBtn.addEventListener("click", () => {
      if (viewIdx < curHistory.length - 1) {
        viewIdx++;
        renderView();
      }
    });
    navEl.appendChild(nextBtn);

    const item = curHistory[viewIdx];
    viewerEl.innerHTML = messageFormatting(
      item?.text || "",
      msg?.name || "",
      Boolean(msg?.is_system),
      Boolean(msg?.is_user),
      mesId
    );
    viewerEl.scrollTop = 0;

    adoptBtn.textContent =
      viewIdx === curActive && pruneCb.checked
        ? "✅ 유지·정리"
        : "✅ 채택";
  };

  pruneCb.addEventListener("change", renderView);

  retransBtn.addEventListener("click", () => {
    closeCurrentPopup();
    translateMessage(mesId, true);
  });

  clearBtn.addEventListener("click", () => {
    if (clearOtherTranslationHistory(msg)) {
      renderMessageText(mesId, msg.extra.glm_translation, false);
      ensureMessageControls(mesId);
      getContext().saveChat?.();
      toastr?.info?.("현재 적용 중인 번역만 남기고 나머지 기록을 비웠어요.", "💎 베녜 번역기");
    }
    closeCurrentPopup();
  });

  adoptBtn.addEventListener("click", () => {
    const chosenText = adoptTranslationHistory(msg, viewIdx, pruneCb.checked);
    if (chosenText) {
      renderMessageText(mesId, chosenText, false);
      ensureMessageControls(mesId);
      getContext().saveChat?.();
      toastr?.success?.(`${viewIdx + 1}번 번역을 채택했어요!`, "💎 베녜 번역기");
    }
    closeCurrentPopup();
  });

  renderView();

  await callGenericPopup(box, POPUP_TYPE.TEXT, "", {
    wide: true,
    allowVerticalScrolling: true,
    okButton: "닫기",
  });
}

function getSwipeTranslationKey(text) {
  const s = String(text || "");
  let h1 = 2166136261;
  let h2 = 5381;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 16777619);
    h2 = ((h2 << 5) + h2) ^ c;
  }
  return `k_${s.length}_${(h1 >>> 0).toString(36)}_${(h2 >>> 0).toString(36)}`;
}

function setStoredTranslation(msg, translation, showOriginal = false, options = {}) {
  if (!msg) return;
  if (!msg.extra) msg.extra = {};
  if (!msg.extra.glm_translations_map || typeof msg.extra.glm_translations_map !== "object") {
    msg.extra.glm_translations_map = {};
  }
  const key = getSwipeTranslationKey(msg.mes);
  const prevEntry = msg.extra.glm_translations_map[key];
  const { history, activeIdx } = ensureSwipeHistory(
    prevEntry,
    msg.extra.glm_source_text === msg.mes ? msg.extra.glm_translation : ""
  );
  const mode = options?.mode || "push";

  if (mode === "toggle") {
    msg.extra.glm_translations_map[key] = {
      translation,
      showOriginal: Boolean(showOriginal),
      history,
      activeIdx,
    };
  } else if (mode === "replaceCurrent") {
    const nextHistory = history.length ? [...history] : [{ text: translation, ts: Date.now() }];
    const targetIdx = Math.min(Math.max(0, activeIdx), nextHistory.length - 1);
    nextHistory[targetIdx] = { text: translation, ts: Date.now() };
    msg.extra.glm_translations_map[key] = {
      translation,
      showOriginal: Boolean(showOriginal),
      history: nextHistory,
      activeIdx: targetIdx,
    };
  } else {
    const nextHistory = [...history];
    const dupIdx = nextHistory.findIndex((h) => h.text === translation);
    let nextActiveIdx;
    if (dupIdx !== -1) {
      nextHistory[dupIdx] = { text: translation, ts: Date.now() };
      nextActiveIdx = dupIdx;
    } else {
      nextHistory.push({ text: translation, ts: Date.now() });
      while (nextHistory.length > MAX_TRANSLATION_HISTORY) {
        nextHistory.shift();
      }
      nextActiveIdx = nextHistory.length - 1;
    }
    msg.extra.glm_translations_map[key] = {
      translation,
      showOriginal: Boolean(showOriginal),
      history: nextHistory,
      activeIdx: nextActiveIdx,
    };
  }

  msg.extra.glm_translation = translation;
  msg.extra.glm_show_original = Boolean(showOriginal);
  msg.extra.glm_source_text = msg.mes;
}

function deleteStoredTranslation(msg) {
  if (!msg?.extra) return;
  const key = getSwipeTranslationKey(msg.mes);
  if (msg.extra.glm_translations_map && typeof msg.extra.glm_translations_map === "object") {
    delete msg.extra.glm_translations_map[key];
  }
  delete msg.extra.glm_translation;
  delete msg.extra.glm_show_original;
  delete msg.extra.glm_source_text;
}

function clearAllStoredTranslations(msg) {
  if (!msg?.extra) return false;
  const hadAny =
    msg.extra.glm_translation !== undefined ||
    msg.extra.glm_show_original !== undefined ||
    msg.extra.glm_source_text !== undefined ||
    (msg.extra.glm_translations_map && Object.keys(msg.extra.glm_translations_map).length > 0);
  delete msg.extra.glm_translation;
  delete msg.extra.glm_show_original;
  delete msg.extra.glm_source_text;
  delete msg.extra.glm_translations_map;
  return hadAny;
}

/**
 * 현재 화면에 표시 중인 스와이프(msg.mes)에 맞는 번역본을 보관함(glm_translations_map)과 동기화.
 * 다른 스와이프의 번역은 절대 삭제하지 않고 보존함.
 */
function syncActiveSwipeTranslation(msg) {
  if (!msg?.extra) return false;

  // 구버전 단일 저장 데이터도 보관함으로 자동 이관
  if (msg.extra.glm_translation && msg.extra.glm_source_text) {
    if (!msg.extra.glm_translations_map || typeof msg.extra.glm_translations_map !== "object") {
      msg.extra.glm_translations_map = {};
    }
    const oldKey = getSwipeTranslationKey(msg.extra.glm_source_text);
    if (!msg.extra.glm_translations_map[oldKey]) {
      msg.extra.glm_translations_map[oldKey] = {
        translation: msg.extra.glm_translation,
        showOriginal: Boolean(msg.extra.glm_show_original),
      };
    }
  }

  const curKey = getSwipeTranslationKey(msg.mes);
  const saved = msg.extra.glm_translations_map?.[curKey];
  if (saved?.translation) {
    msg.extra.glm_translation = saved.translation;
    msg.extra.glm_show_original = Boolean(saved.showOriginal);
    msg.extra.glm_source_text = msg.mes;
    return true;
  }

  // 현재 스와이프와 다른 원문의 번역이 활성 슬롯에 남아있다면 활성 슬롯만 비움 (보관함은 유지)
  if (msg.extra.glm_source_text && msg.extra.glm_source_text !== msg.mes) {
    delete msg.extra.glm_translation;
    delete msg.extra.glm_show_original;
    delete msg.extra.glm_source_text;
    return false;
  }

  return Boolean(msg.extra.glm_translation);
}

function hasValidCachedTranslation(msg) {
  return syncActiveSwipeTranslation(msg);
}

function isMostlyKoreanText(rawText, settings) {
  if (!rawText) return false;
  const { text: withoutBlocks } = extractProtectedInfoBlocks(rawText, settings);
  const cleaned = withoutBlocks
    .replace(/__GLM_INFOBLOCK_\d+__/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/https?:\/\/\S+/gi, " ");
  const koCount = (cleaned.match(/[가-힣]/g) || []).length;
  const foreignCount = (cleaned.match(/[A-Za-z\u3040-\u309F\u30A0-\u30FF]/g) || []).length;
  const total = koCount + foreignCount;
  return total >= 10 && koCount / total >= 0.7;
}

async function translateMessage(mesId, force = false) {
  const settings = getSettings();
  if (!settings.enabled) return;

  const msg = chat[mesId];
  if (!msg || msg.is_user || !msg.mes?.trim()) return;

  if (!force && hasValidCachedTranslation(msg)) {
    renderMessageText(
      mesId,
      msg.extra.glm_show_original ? msg.mes : msg.extra.glm_translation,
      false
    );
    ensureMessageControls(mesId);
    return;
  }

  if (!force && isMostlyKoreanText(msg.mes, settings)) {
    ensureMessageControls(mesId);
    return;
  }

  if (!settings.profileId) {
    if (force) {
      toastr?.warning?.(
        "확장 설정에서 번역용 연결 프로필을 먼저 선택해 주세요.",
        "GLM Fast Translator"
      );
    }
    ensureMessageControls(mesId);
    return;
  }

  if (activeControllers.has(mesId)) {
    activeControllers.get(mesId).abort();
  }

  const controller = new AbortController();
  activeControllers.set(mesId, controller);
  const isCurrentRun = () => activeControllers.get(mesId) === controller;
  ensureMessageControls(mesId);

  const mesEl = getMessageElement(mesId);
  const textEl = mesEl?.querySelector(".mes_text");
  if (textEl) {
    const prevHeight = textEl.offsetHeight;
    if (prevHeight > 0) {
      textEl.style.minHeight = `${prevHeight}px`;
    }
    textEl.classList.add("glm-ft-streaming-lock");
  }

  const { text: protectedText, blocks: infoBlocks } = extractProtectedInfoBlocks(
    msg.mes,
    settings
  );
  const preprocessed = preprocessGlmText(protectedText, settings);
  if (infoBlocks.length > 0 && !preprocessed.replace(/__GLM_INFOBLOCK_\d+__/g, "").trim()) {
    const restoredOnly = restoreInfoBlocks(preprocessed, infoBlocks);
    setStoredTranslation(msg, restoredOnly, false);
    renderMessageText(mesId, restoredOnly, false);
    if (textEl) {
      textEl.style.minHeight = "";
      textEl.classList.remove("glm-ft-streaming-lock");
    }
    activeControllers.delete(mesId);
    ensureMessageControls(mesId);
    getContext().saveChat?.();
    return;
  }
  const chunks = settings.parallel ? splitIntoChunks(preprocessed, 3) : [preprocessed];

  let lastRenderTime = 0;
  let hasScrolledToTop = false;
  const results = new Array(chunks.length).fill("");
  const chunkDone = new Array(chunks.length).fill(false);

  const scheduleRender = (forceNow = false) => {
    const now = performance.now();
    if (!forceNow && now - lastRenderTime < 260) return;
    lastRenderTime = now;

    // 병렬 모드에서도 화면에는 1번 -> 2번 -> 3번 순서대로만 노출해 글자 출렁임 방지
    const visibleParts = [];
    for (let i = 0; i < chunks.length; i++) {
      if (results[i]) visibleParts.push(results[i]);
      if (!chunkDone[i]) break;
    }

    // 스트리밍 중에는 무거운 상태창 HTML 복원 대신 순수 번역문만 가볍게 표시하고, 완료 후 한 번에 복원
    const streamPreviewText = visibleParts
      .join("\n\n")
      .replace(/__GLM_INFOBLOCK_\d+__/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (streamPreviewText) {
      if (!isCurrentRun() || controller.signal.aborted) return;
      if (!hasScrolledToTop && mesEl) {
        hasScrolledToTop = true;
        const chatEl = document.getElementById("chat");
        if (chatEl && chatEl.scrollHeight > chatEl.clientHeight + 5) {
          const chatRect = chatEl.getBoundingClientRect();
          const mesRect = mesEl.getBoundingClientRect();
          if (mesRect.top < chatRect.top + 10) {
            const targetTop = chatEl.scrollTop + (mesRect.top - chatRect.top) - 8;
            chatEl.scrollTo({ top: Math.max(0, targetTop), behavior: "smooth" });
          }
        }
      }
      renderMessageText(mesId, streamPreviewText, true);
    }
  };

  const { quoteOpen, quoteClose, open: openB, close: closeB } = getBilingualBrackets(settings);
  const BILINGUAL_RETRY_NOTE =
    settings.bilingualLang === "ja"
      ? `\n[RETRY WARNING: Your previous output skipped 2nd/3rd quotes in a paragraph, repeated Korean twice, left unclosed brackets, or left English in dialogue. This time, EVERY SINGLE spoken quote (including the 2nd and 3rd quotes in each paragraph) MUST be ${quoteOpen}Japanese ${openB}Korean${closeB}${quoteClose} (or reverse if configured), with NO duplicate Korean and NO unclosed brackets.]`
      : `\n[RETRY WARNING: Your previous output skipped 2nd/3rd quotes in a paragraph, repeated Korean twice, or left unclosed brackets. This time, EVERY SINGLE spoken quote (including the 2nd and 3rd quotes in each paragraph) MUST be ${quoteOpen}English ${openB}Korean${closeB}${quoteClose} (or reverse if configured), with NO duplicate Korean and NO unclosed brackets.]`;

  try {
    const temp = force ? 0.35 : 0.2;
    const retryTemp = Math.min(temp + 0.15, 0.6);
    if (chunks.length === 1) {
      const systemPrompt = buildSystemPrompt(settings);
      const finalText = await callConnectionProfile({
        profileId: settings.profileId,
        systemPrompt,
        userText: chunks[0],
        stream: settings.stream,
        signal: controller.signal,
        temperature: temp,
        onDelta: (partial) => {
          if (!isCurrentRun() || controller.signal.aborted) return;
          results[0] = partial;
          scheduleRender(false);
        },
      });
      if (isMissingBilingual(chunks[0], finalText, settings) && !controller.signal.aborted && isCurrentRun()) {
        const retried = await callConnectionProfile({
          profileId: settings.profileId,
          systemPrompt: systemPrompt + BILINGUAL_RETRY_NOTE,
          userText: chunks[0],
          stream: false,
          signal: controller.signal,
          temperature: retryTemp,
        });
        if (
          retried &&
          (!isMissingBilingual(chunks[0], retried, settings) ||
            countValidBilingualQuotes(retried, settings) >
              countValidBilingualQuotes(finalText, settings))
        ) {
          results[0] = retried;
        } else {
          results[0] = finalText;
        }
      } else {
        results[0] = finalText;
      }
      chunkDone[0] = true;
    } else {
      await Promise.all(
        chunks.map(async (chunk, idx) => {
          const prevContext = idx > 0 ? getTailContext(chunks[idx - 1]) : "";
          const systemPrompt = buildSystemPrompt(settings, prevContext);
          let doneText = await callConnectionProfile({
            profileId: settings.profileId,
            systemPrompt,
            userText: chunk,
            stream: settings.stream,
            signal: controller.signal,
            temperature: temp,
            onDelta: (partial) => {
              if (!isCurrentRun() || controller.signal.aborted) return;
              results[idx] = partial;
              scheduleRender(false);
            },
          });

          if (isMissingBilingual(chunk, doneText, settings) && !controller.signal.aborted && isCurrentRun()) {
            const retried = await callConnectionProfile({
              profileId: settings.profileId,
              systemPrompt: systemPrompt + BILINGUAL_RETRY_NOTE,
              userText: chunk,
              stream: false,
              signal: controller.signal,
              temperature: retryTemp,
            });
            if (
              retried &&
              (!isMissingBilingual(chunk, retried, settings) ||
                countValidBilingualQuotes(retried, settings) >
                  countValidBilingualQuotes(doneText, settings))
            ) {
              doneText = retried;
            }
          }

          results[idx] = doneText;
          chunkDone[idx] = true;
          scheduleRender(true);
        })
      );
    }

    if (!isCurrentRun() || controller.signal.aborted) return;

    const rawJoined = results.join("\n\n").trim();
    const normalized = normalizeBilingualOrder(rawJoined, settings);
    const translated = restoreInfoBlocks(normalized, infoBlocks);
    if (translated) {
      setStoredTranslation(msg, translated, false);
      renderMessageText(mesId, translated, false);
      getContext().saveChat?.();
      if (settings.soundOnComplete) {
        playCompletionSound();
      }
    } else if (!controller.signal.aborted) {
      toastr?.warning?.(
        "번역 결과가 비어 있습니다. (연결 프로필 모델의 응답을 확인해 주세요)",
        "GLM Fast Translator"
      );
      renderMessageText(mesId, msg.mes, false);
    }
  } catch (err) {
    if (!isCurrentRun()) return;
    if (err.name === "AbortError" && controller.signal.aborted) {
      // 사용자가 직접 중지 버튼을 누른 경우
      renderMessageText(mesId, msg.mes, false);
    } else {
      console.error("[GLM Fast Translator]", err);
      toastr?.error?.(err.message || "번역 중 오류가 발생했습니다.", "GLM Fast Translator");
      renderMessageText(mesId, msg.mes, false);
    }
  } finally {
    if (isCurrentRun()) {
      if (textEl) {
        textEl.style.minHeight = "";
        textEl.classList.remove("glm-ft-streaming-lock");
      }
      activeControllers.delete(mesId);
      ensureMessageControls(mesId);
    }
  }
}

function ensureUserMessageControls(mesId) {
  const msg = chat[mesId];
  if (!msg || !msg.is_user || !msg.extra?.glm_user_original) return;

  const mesEl = getMessageElement(mesId);
  if (!mesEl) return;

  const textEl = mesEl.querySelector(".mes_text");
  if (!textEl) return;

  let bar = mesEl.querySelector(".glm-ft-msg-bar");
  if (!bar) {
    bar = document.createElement("div");
    bar.className = "glm-ft-msg-bar";
    textEl.insertAdjacentElement("afterend", bar);
  }

  const showOriginal = Boolean(msg.extra.glm_user_show_original);
  bar.innerHTML = "";

  const toggleBtn = document.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = `glm-ft-pill-btn ${!showOriginal ? "active" : ""}`;
  toggleBtn.textContent = showOriginal ? "🇺🇸 영문 보기" : "🇰🇷 한글 보기";
  toggleBtn.addEventListener("click", () => {
    msg.extra.glm_user_show_original = !msg.extra.glm_user_show_original;
    const textToShow = msg.extra.glm_user_show_original
      ? msg.extra.glm_user_original
      : msg.mes;
    renderMessageText(mesId, textToShow, false);
    ensureUserMessageControls(mesId);
    getContext().saveChat?.();
  });
  bar.appendChild(toggleBtn);
}

function refreshAllMessages() {
  const settings = getSettings();
  if (!settings.enabled || !Array.isArray(chat)) return;

  for (let i = 0; i < chat.length; i++) {
    const msg = chat[i];
    if (!msg) continue;
    if (msg.is_user) {
      if (msg.extra?.glm_user_original) {
        const textToShow = msg.extra.glm_user_show_original
          ? msg.extra.glm_user_original
          : msg.mes;
        renderMessageText(i, textToShow, false);
        ensureUserMessageControls(i);
      }
      continue;
    }
    if (hasValidCachedTranslation(msg)) {
      renderMessageText(
        i,
        msg.extra.glm_show_original ? msg.mes : msg.extra.glm_translation,
        false
      );
    } else if (msg.mes) {
      renderMessageText(i, msg.mes, false);
    }
    ensureMessageControls(i);
  }
}

/**
 * 실리태번 generate_interceptor: 유저 한글 인풋을 AI 전송 직전에 영어로 번역
 */
globalThis.glmFtInterceptor = window.glmFtInterceptor = async function (
  chatArray,
  _contextSize,
  _abort,
  type
) {
  const settings = getSettings();
  if (!settings.enabled || !settings.translateUserInput || !settings.profileId) return;
  if (type === "quiet" || type === "impersonate") return;
  if (!Array.isArray(chatArray) || chatArray.length === 0) return;

  const lastIdx = chatArray.length - 1;
  const lastMsg = chatArray[lastIdx];
  if (!lastMsg || !lastMsg.is_user || !lastMsg.mes) return;
  if (lastMsg.extra?.glm_user_translated) return;
  if (lastMsg.mes.trim().startsWith("/")) return;
  if (!/[가-힣]/.test(lastMsg.mes)) return;

  const originalKo = lastMsg.mes;
  if (!lastMsg.extra) lastMsg.extra = {};
  lastMsg.extra.glm_user_original = originalKo;

  // 실제 화면/저장용 chat 배열의 마지막 유저 메시지도 함께 동기화
  const liveIdx = Array.isArray(chat) ? chat.length - 1 : -1;
  const liveMsg = liveIdx >= 0 && chat[liveIdx]?.is_user ? chat[liveIdx] : null;
  if (liveMsg && !liveMsg.extra) liveMsg.extra = {};
  if (liveMsg) liveMsg.extra.glm_user_original = originalKo;

  const targetDomIdx = liveMsg ? liveIdx : lastIdx;
  const mesEl = getMessageElement(targetDomIdx);
  const textEl = mesEl?.querySelector(".mes_text");
  let bar = mesEl?.querySelector(".glm-ft-msg-bar");
  if (textEl && !bar) {
    bar = document.createElement("div");
    bar.className = "glm-ft-msg-bar";
    textEl.insertAdjacentElement("afterend", bar);
  }
  if (bar) {
    bar.innerHTML = '<span class="glm-ft-streaming-badge">🇺🇸 영어로 번역 중...</span>';
  }

  try {
    const translatedEn = await callConnectionProfile({
      profileId: settings.profileId,
      systemPrompt: buildUserInputPrompt(settings),
      userText: originalKo,
      stream: false,
      temperature: 0.2,
    });

    const cleanEn = String(translatedEn || "").trim();
    if (cleanEn) {
      const showOriginal = settings.inputDisplayMode === "ko";
      lastMsg.mes = cleanEn;
      lastMsg.extra.glm_user_translated = true;
      lastMsg.extra.glm_user_show_original = showOriginal;

      if (liveMsg && liveMsg !== lastMsg) {
        liveMsg.mes = cleanEn;
        liveMsg.extra.glm_user_translated = true;
        liveMsg.extra.glm_user_show_original = showOriginal;
      }

      const textToShow = showOriginal ? originalKo : cleanEn;
      renderMessageText(targetDomIdx, textToShow, false);
      ensureUserMessageControls(targetDomIdx);
      getContext().saveChat?.();
    } else {
      toastr?.warning?.("유저 인풋 번역 결과가 비어 있습니다.", "💎 베녜 번역기");
      ensureUserMessageControls(targetDomIdx);
    }
  } catch (err) {
    console.error("[GLM Fast Translator] User input translation failed:", err);
    toastr?.error?.(
      err.message || "유저 인풋 번역 중 오류가 발생했습니다.",
      "💎 베녜 번역기"
    );
    if (bar) bar.innerHTML = "";
  }
};

/**
 * 실리태번에 저장된 연결 프로필 목록을 드롭다운에 채우기
 */
function populateProfileDropdown() {
  const selectEl = document.getElementById("glm_ft_profile");
  if (!selectEl) return;

  const settings = getSettings();
  const profiles = extension_settings?.connectionManager?.profiles || [];

  selectEl.innerHTML = '<option value="">-- 연결 프로필 선택 --</option>';

  for (const profile of profiles) {
    if (!profile?.id) continue;
    const opt = document.createElement("option");
    opt.value = profile.id;
    opt.textContent = profile.name || profile.id;
    if (profile.id === settings.profileId) {
      opt.selected = true;
    }
    selectEl.appendChild(opt);
  }
}

function getExtensionFolderName() {
  try {
    const parts = new URL(".", import.meta.url).pathname.split("/").filter(Boolean);
    const tpIdx = parts.lastIndexOf("third-party");
    if (tpIdx !== -1 && parts[tpIdx + 1]) {
      return `third-party/${parts[tpIdx + 1]}`;
    }
    return parts[parts.length - 1] || "third-party/st-glm-fast-translator";
  } catch {
    return "third-party/st-glm-fast-translator";
  }
}

async function selfUpdateExtension() {
  const statusEl = document.getElementById("glm_ft_status");
  if (statusEl) statusEl.textContent = "업데이트 확인 중...";

  const headers =
    typeof getContext().getRequestHeaders === "function"
      ? getContext().getRequestHeaders()
      : { "Content-Type": "application/json" };

  const extName = getExtensionFolderName();
  const candidates = [extName, extName.replace(/^third-party\//, "")];

  try {
    let lastError = "";
    for (const candidate of candidates) {
      const res = await fetch("/api/extensions/update", {
        method: "POST",
        headers,
        body: JSON.stringify({ extensionName: candidate, global: false }),
      });

      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }

      const data = await res.json().catch(() => ({}));
      if (data?.isUpToDate) {
        if (statusEl) statusEl.textContent = "이미 최신 버전입니다!";
        toastr?.info?.("이미 최신 버전입니다!", "GLM Fast Translator");
        return;
      }

      if (statusEl) statusEl.textContent = "업데이트 완료! 잠시 후 새로고침합니다...";
      toastr?.success?.("업데이트 완료! 새로고침합니다.", "GLM Fast Translator");
      setTimeout(() => location.reload(), 900);
      return;
    }

    throw new Error(lastError || "업데이트 요청 실패");
  } catch (err) {
    console.error("[GLM Fast Translator] Self-update failed:", err);
    if (statusEl) statusEl.textContent = `업데이트 실패: ${err.message}`;
    toastr?.error?.(
      "자동 업데이트에 실패했습니다. 확장 관리 또는 터먹스에서 업데이트해 주세요.",
      "GLM Fast Translator"
    );
  }
}

async function testConnection() {
  const settings = getSettings();
  const statusEl = document.getElementById("glm_ft_status");

  if (!settings.profileId) {
    if (statusEl) statusEl.textContent = "연결 프로필을 먼저 선택하세요.";
    return;
  }

  if (statusEl) statusEl.textContent = "테스트 중...";
  const start = performance.now();

  try {
    const out = await callConnectionProfile({
      profileId: settings.profileId,
      systemPrompt: "Translate to natural Korean. Output only the translation.",
      userText: "The bayou rain tapped softly against the window.",
      stream: settings.stream,
    });
    const elapsed = ((performance.now() - start) / 1000).toFixed(2);
    const trimmed = String(out || "").trim();
    if (statusEl) {
      statusEl.textContent = trimmed
        ? `성공 (${elapsed}초): ${trimmed}`
        : `응답이 비어 있음 (${elapsed}초) - 스트리밍 끄고 다시 테스트해 보세요`;
    }
  } catch (err) {
    console.error("[GLM Fast Translator] Test failed:", err);
    if (statusEl) statusEl.textContent = `실패: ${err.message}`;
  }
}

async function openSettingsModal() {
  syncBilingualControlsUI();
  const cardsWrap = document.getElementById("glm_ft_cards_wrap");
  const drawerContent = document.querySelector(".glm-ft-settings .inline-drawer-content");
  if (!cardsWrap || !drawerContent) return;

  const holder = document.createElement("div");
  holder.style.textAlign = "left";
  holder.appendChild(cardsWrap);

  setTimeout(() => {
    const dialog = holder.closest("dialog.popup");
    if (dialog) {
      dialog.addEventListener("click", (e) => {
        if (e.target === dialog) {
          const okBtn = dialog.querySelector(".popup-button-ok");
          if (okBtn) okBtn.click();
          else dialog.close();
        }
      });
    }
  }, 0);

  try {
    await callGenericPopup(holder, POPUP_TYPE.TEXT, "", {
      wide: true,
      large: true,
      allowVerticalScrolling: true,
      okButton: "닫기",
    });
  } finally {
    drawerContent.appendChild(cardsWrap);
  }
}

function clampFabPosition(x, y) {
  const maxX = Math.max(8, window.innerWidth - 50);
  const maxY = Math.max(8, window.innerHeight - 50);
  return {
    x: Math.min(Math.max(8, x), maxX),
    y: Math.min(Math.max(8, y), maxY),
  };
}

function syncFloatingIcon() {
  const settings = getSettings();
  const existing = document.getElementById("glm_ft_floating_btn");

  if (!settings.showFloatingIcon) {
    existing?.remove();
    return;
  }

  if (existing) return;

  const fab = document.createElement("div");
  fab.id = "glm_ft_floating_btn";
  fab.className = "glm-ft-fab";
  fab.title = "💎 베녜 번역기 설정 열기 (드래그해서 이동)";
  fab.textContent = "💎";

  const defaultPos = {
    x: Math.max(12, window.innerWidth - 62),
    y: Math.max(70, Math.round(window.innerHeight * 0.65)),
  };
  const saved = settings.fabPosition || defaultPos;
  const pos = clampFabPosition(saved.x, saved.y);
  fab.style.left = `${pos.x}px`;
  fab.style.top = `${pos.y}px`;

  let isDragging = false;
  let moved = false;
  let startX = 0;
  let startY = 0;
  let origLeft = pos.x;
  let origTop = pos.y;

  fab.addEventListener("pointerdown", (e) => {
    isDragging = true;
    moved = false;
    startX = e.clientX;
    startY = e.clientY;
    origLeft = parseFloat(fab.style.left) || pos.x;
    origTop = parseFloat(fab.style.top) || pos.y;
    fab.setPointerCapture?.(e.pointerId);
  });

  fab.addEventListener("pointermove", (e) => {
    if (!isDragging) return;
    const dx = e.clientX - startX;
    const dy = e.clientY - startY;
    if (!moved && Math.hypot(dx, dy) > 6) {
      moved = true;
    }
    if (moved) {
      const next = clampFabPosition(origLeft + dx, origTop + dy);
      fab.style.left = `${next.x}px`;
      fab.style.top = `${next.y}px`;
    }
  });

  const finishDrag = (e) => {
    if (!isDragging) return;
    isDragging = false;
    if (fab.hasPointerCapture?.(e.pointerId)) {
      fab.releasePointerCapture(e.pointerId);
    }
    if (moved) {
      updateSetting("fabPosition", {
        x: parseFloat(fab.style.left) || pos.x,
        y: parseFloat(fab.style.top) || pos.y,
      });
    } else {
      openSettingsModal();
    }
  };

  fab.addEventListener("pointerup", finishDrag);
  fab.addEventListener("pointercancel", finishDrag);

  if (!window.__glmFtFabResizeBound) {
    window.__glmFtFabResizeBound = true;
    window.addEventListener("resize", () => {
      const el = document.getElementById("glm_ft_floating_btn");
      if (!el) return;
      const clamped = clampFabPosition(
        parseFloat(el.style.left) || 0,
        parseFloat(el.style.top) || 0
      );
      el.style.left = `${clamped.x}px`;
      el.style.top = `${clamped.y}px`;
    });
  }

  document.body.appendChild(fab);
}

function syncWandMenuButton() {
  const settings = getSettings();
  const existing = document.getElementById("glm_ft_wand_btn");

  if (!settings.showInWandMenu) {
    existing?.remove();
    return;
  }

  if (existing) return;

  const menu = document.getElementById("extensionsMenu");
  if (!menu) return;

  const item = document.createElement("div");
  item.id = "glm_ft_wand_btn";
  item.className = "list-group-item flex-container flexGap5 interactable";
  item.innerHTML = '<div style="width:1.25em; text-align:center;">💎</div><span>베녜 번역기</span>';
  item.addEventListener("click", () => {
    if (typeof jQuery !== "undefined") {
      jQuery("#extensionsMenu").hide();
    } else {
      menu.style.display = "none";
    }
    openSettingsModal();
  });

  menu.appendChild(item);
}

async function loadSettingsUI() {
  const settingsUrl = new URL("./settings.html", import.meta.url);
  const html = await fetch(settingsUrl, { cache: "no-store" }).then((r) => r.text());

  const container =
    document.getElementById("extensions_settings2") ||
    document.getElementById("extensions_settings");
  if (!container) return;

  container.insertAdjacentHTML("beforeend", html);

  const settings = getSettings();

  const bindCheckbox = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.checked = Boolean(settings[key]);
    el.addEventListener("change", () => updateSetting(key, el.checked));
  };

  bindCheckbox("glm_ft_enabled", "enabled");
  bindCheckbox("glm_ft_auto", "autoTranslate");
  bindCheckbox("glm_ft_wand_menu", "showInWandMenu");
  bindCheckbox("glm_ft_sound", "soundOnComplete");
  bindCheckbox("glm_ft_fab", "showFloatingIcon");
  document.getElementById("glm_ft_sound")?.addEventListener("change", (e) => {
    if (e.target.checked) playCompletionSound();
  });
  document.getElementById("glm_ft_fab")?.addEventListener("change", syncFloatingIcon);
  bindCheckbox("glm_ft_stream", "stream");
  bindCheckbox("glm_ft_parallel", "parallel");
  bindCheckbox("glm_ft_input_translate", "translateUserInput");
  bindCheckbox("glm_ft_glm_filter", "glmFilter");
  bindCheckbox("glm_ft_gemini_patch", "geminiStylePatch");
  bindCheckbox("glm_ft_compress", "compressNarration");
  bindCheckbox("glm_ft_use_custom_prompt", "useCustomPrompt");

  const bindSelect = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = settings[key] || el.options[0]?.value || "";
    el.addEventListener("change", () => updateSetting(key, el.value));
  };
  bindSelect("glm_ft_bilingual_order", "bilingualOrder");
  bindSelect("glm_ft_input_display", "inputDisplayMode");

  const bilingualBracketSelect = document.getElementById("glm_ft_bilingual_bracket");
  if (bilingualBracketSelect) {
    bilingualBracketSelect.addEventListener("change", () => {
      const val = bilingualBracketSelect.value;
      const curLang = getSettings().bilingualLang;
      if (curLang === "ja") {
        updateSetting("bilingualBracketJa", val);
      } else {
        updateSetting("bilingualBracketEn", val);
      }
      updateSetting("bilingualBracket", val);
    });
  }

  const bilingualToggle = document.getElementById("glm_ft_bilingual");
  const bilingualLangSelect = document.getElementById("glm_ft_bilingual_lang");

  bilingualToggle?.addEventListener("change", () => {
    if (getCharacterLangOverride()) {
      setCharacterLangOverride("");
    }
    updateSetting("bilingualDialogue", bilingualToggle.checked);
    syncBilingualControlsUI();
  });

  bilingualLangSelect?.addEventListener("change", () => {
    if (getCharacterLangOverride()) {
      setCharacterLangOverride("");
    }
    updateSetting("bilingualLang", bilingualLangSelect.value);
    syncBilingualControlsUI();
  });

  document.querySelectorAll(".glm-ft-char-lang-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      setCharacterLangOverride(btn.dataset.lang || "");
      syncBilingualControlsUI();
    });
  });

  syncBilingualControlsUI();

  const inputToggle = document.getElementById("glm_ft_input_translate");
  const inputOptions = document.getElementById("glm_ft_input_options");
  const syncInputUI = () => {
    if (inputOptions) {
      inputOptions.style.display = inputToggle?.checked ? "flex" : "none";
    }
  };
  syncInputUI();
  inputToggle?.addEventListener("change", syncInputUI);

  const glossaryEl = document.getElementById("glm_ft_glossary");
  if (glossaryEl) {
    glossaryEl.value = settings.glossary || "";
    glossaryEl.addEventListener("input", () =>
      updateSetting("glossary", glossaryEl.value)
    );
  }

  const forbiddenEl = document.getElementById("glm_ft_forbidden");
  if (forbiddenEl) {
    forbiddenEl.value = settings.forbiddenWords || "";
    forbiddenEl.addEventListener("input", () =>
      updateSetting("forbiddenWords", forbiddenEl.value.trim())
    );
  }

  const rulesListEl = document.getElementById("glm_ft_custom_rules_list");
  const addRuleBtn = document.getElementById("glm_ft_add_rule_btn");

  const openRuleEditorPopup = async (existingRule = null) => {
    const wrap = document.createElement("div");
    wrap.style.display = "flex";
    wrap.style.flexDirection = "column";
    wrap.style.gap = "8px";
    wrap.style.textAlign = "left";

    const nameLabel = document.createElement("label");
    nameLabel.className = "glm-ft-field-label";
    nameLabel.textContent = "규칙 이름";
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "text_pole";
    nameInput.placeholder = "예: 사극체, 건조체, 반말 고정";
    nameInput.value = existingRule?.name || "";

    const contentLabel = document.createElement("label");
    contentLabel.className = "glm-ft-field-label";
    contentLabel.textContent = "문체 지침 내용";
    const contentInput = document.createElement("textarea");
    contentInput.className = "text_pole";
    contentInput.rows = 4;
    contentInput.placeholder = "예: 차갑고 건조한 문체로, 말줄임표(...) 남발 금지";
    contentInput.value = existingRule?.content || "";

    wrap.appendChild(nameLabel);
    wrap.appendChild(nameInput);
    wrap.appendChild(contentLabel);
    wrap.appendChild(contentInput);

    const confirmed = await callGenericPopup(wrap, POPUP_TYPE.CONFIRM, "", {
      wide: true,
      okButton: "저장",
      cancelButton: "취소",
    });
    if (!confirmed) return;

    const name = nameInput.value.trim() || "새 문체 규칙";
    const content = contentInput.value.trim();
    if (!content) {
      toastr?.warning?.("문체 지침 내용을 입력해 주세요.", "💎 베녜 번역기");
      return;
    }

    const rules = [...getCustomRules()];
    if (existingRule) {
      const idx = rules.findIndex((r) => r.id === existingRule.id);
      if (idx !== -1) {
        rules[idx] = { ...rules[idx], name, content };
      }
    } else {
      rules.push({
        id: `rule_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        content,
        enabled: true,
      });
    }
    saveCustomRules(rules);
    renderCustomRulesList();
  };

  const renderCustomRulesList = () => {
    if (!rulesListEl) return;
    const rules = getCustomRules();
    rulesListEl.innerHTML = "";

    if (rules.length === 0) {
      const empty = document.createElement("div");
      empty.className = "glm-ft-rules-empty";
      empty.textContent = "+ 추가 버튼으로 만들어 두면 켜고 끌 수 있어요!";
      rulesListEl.appendChild(empty);
      return;
    }

    for (const rule of rules) {
      const item = document.createElement("div");
      item.className = "glm-ft-rule-item";

      const info = document.createElement("div");
      info.className = "glm-ft-rule-info";
      const nameEl = document.createElement("div");
      nameEl.className = "glm-ft-rule-name";
      nameEl.textContent = rule.name || "문체 규칙";
      const prevEl = document.createElement("div");
      prevEl.className = "glm-ft-rule-preview";
      prevEl.textContent = rule.content || "";
      info.appendChild(nameEl);
      info.appendChild(prevEl);

      const actions = document.createElement("div");
      actions.className = "glm-ft-rule-actions";

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "glm-ft-icon-btn";
      editBtn.title = "수정";
      editBtn.textContent = "✏️";
      editBtn.addEventListener("click", () => openRuleEditorPopup(rule));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "glm-ft-icon-btn";
      delBtn.title = "삭제";
      delBtn.textContent = "🗑️";
      delBtn.addEventListener("click", () => {
        const next = getCustomRules().filter((r) => r.id !== rule.id);
        saveCustomRules(next);
        renderCustomRulesList();
      });

      const swLabel = document.createElement("label");
      swLabel.className = "glm-ft-switch";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = Boolean(rule.enabled);
      cb.addEventListener("change", () => {
        const next = getCustomRules().map((r) =>
          r.id === rule.id ? { ...r, enabled: cb.checked } : r
        );
        saveCustomRules(next);
      });
      const slider = document.createElement("span");
      slider.className = "glm-ft-slider";
      swLabel.appendChild(cb);
      swLabel.appendChild(slider);

      actions.appendChild(editBtn);
      actions.appendChild(delBtn);
      actions.appendChild(swLabel);

      item.appendChild(info);
      item.appendChild(actions);
      rulesListEl.appendChild(item);
    }
  };

  renderCustomRulesList();
  addRuleBtn?.addEventListener("click", () => openRuleEditorPopup(null));

  const useCustomPromptToggle = document.getElementById("glm_ft_use_custom_prompt");
  const customPromptBox = document.getElementById("glm_ft_custom_prompt_box");
  const syncCustomPromptUI = () => {
    if (customPromptBox) {
      customPromptBox.style.display = useCustomPromptToggle?.checked ? "flex" : "none";
    }
  };
  syncCustomPromptUI();
  useCustomPromptToggle?.addEventListener("change", syncCustomPromptUI);

  const promptsListEl = document.getElementById("glm_ft_custom_prompts_list");
  const addPromptBtn = document.getElementById("glm_ft_add_prompt_btn");

  const openPromptEditorPopup = async (existingPrompt = null) => {
    const wrap = document.createElement("div");
    wrap.style.display = "flex";
    wrap.style.flexDirection = "column";
    wrap.style.gap = "8px";
    wrap.style.textAlign = "left";

    const nameLabel = document.createElement("label");
    nameLabel.className = "glm-ft-field-label";
    nameLabel.textContent = "프롬프트 이름";
    const nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "text_pole";
    nameInput.placeholder = "예: 내 전용 1번, 사극 전용";
    nameInput.value = existingPrompt?.name || "";

    const contentLabel = document.createElement("label");
    contentLabel.className = "glm-ft-field-label";
    contentLabel.textContent = "프롬프트 내용";
    const contentInput = document.createElement("textarea");
    contentInput.className = "text_pole";
    contentInput.rows = 5;
    contentInput.placeholder = "직접 사용할 번역 프롬프트 전체를 입력해 주세요";
    contentInput.value = existingPrompt?.content || "";

    wrap.appendChild(nameLabel);
    wrap.appendChild(nameInput);
    wrap.appendChild(contentLabel);
    wrap.appendChild(contentInput);

    const confirmed = await callGenericPopup(wrap, POPUP_TYPE.CONFIRM, "", {
      wide: true,
      okButton: "저장",
      cancelButton: "취소",
    });
    if (!confirmed) return;

    const name = nameInput.value.trim() || "새 프롬프트";
    const content = contentInput.value.trim();
    if (!content) {
      toastr?.warning?.("프롬프트 내용을 입력해 주세요.", "💎 베녜 번역기");
      return;
    }

    let prompts = [...getCustomPrompts()];
    if (existingPrompt) {
      const idx = prompts.findIndex((p) => p.id === existingPrompt.id);
      if (idx !== -1) {
        prompts[idx] = { ...prompts[idx], name, content };
      }
    } else {
      prompts = prompts.map((p) => ({ ...p, enabled: false }));
      prompts.push({
        id: `prompt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        content,
        enabled: true,
      });
    }
    saveCustomPrompts(prompts);
    renderCustomPromptsList();
  };

  const renderCustomPromptsList = () => {
    if (!promptsListEl) return;
    const prompts = getCustomPrompts();
    promptsListEl.innerHTML = "";

    if (prompts.length === 0) {
      const empty = document.createElement("div");
      empty.className = "glm-ft-rules-empty";
      empty.textContent = "+ 추가 버튼으로 만들어 두면 골라 쓸 수 있어요!";
      promptsListEl.appendChild(empty);
      return;
    }

    for (const promptItem of prompts) {
      const item = document.createElement("div");
      item.className = "glm-ft-rule-item";

      const info = document.createElement("div");
      info.className = "glm-ft-rule-info";
      const nameEl = document.createElement("div");
      nameEl.className = "glm-ft-rule-name";
      nameEl.textContent = promptItem.name || "나만의 프롬프트";
      const prevEl = document.createElement("div");
      prevEl.className = "glm-ft-rule-preview";
      prevEl.textContent = promptItem.content || "";
      info.appendChild(nameEl);
      info.appendChild(prevEl);

      const actions = document.createElement("div");
      actions.className = "glm-ft-rule-actions";

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "glm-ft-icon-btn";
      editBtn.title = "수정";
      editBtn.textContent = "✏️";
      editBtn.addEventListener("click", () => openPromptEditorPopup(promptItem));

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "glm-ft-icon-btn";
      delBtn.title = "삭제";
      delBtn.textContent = "🗑️";
      delBtn.addEventListener("click", () => {
        const next = getCustomPrompts().filter((p) => p.id !== promptItem.id);
        saveCustomPrompts(next);
        renderCustomPromptsList();
      });

      const swLabel = document.createElement("label");
      swLabel.className = "glm-ft-switch";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = Boolean(promptItem.enabled);
      cb.addEventListener("change", () => {
        const next = getCustomPrompts().map((p) =>
          p.id === promptItem.id
            ? { ...p, enabled: cb.checked }
            : cb.checked
            ? { ...p, enabled: false }
            : p
        );
        saveCustomPrompts(next);
        renderCustomPromptsList();
      });
      const slider = document.createElement("span");
      slider.className = "glm-ft-slider";
      swLabel.appendChild(cb);
      swLabel.appendChild(slider);

      actions.appendChild(editBtn);
      actions.appendChild(delBtn);
      actions.appendChild(swLabel);

      item.appendChild(info);
      item.appendChild(actions);
      promptsListEl.appendChild(item);
    }
  };

  renderCustomPromptsList();
  addPromptBtn?.addEventListener("click", () => openPromptEditorPopup(null));

  populateProfileDropdown();

  const profileSelect = document.getElementById("glm_ft_profile");
  profileSelect?.addEventListener("change", () => {
    updateSetting("profileId", profileSelect.value);
  });

  document
    .getElementById("glm_ft_refresh_profiles")
    ?.addEventListener("click", () => {
      populateProfileDropdown();
      const statusEl = document.getElementById("glm_ft_status");
      if (statusEl) statusEl.textContent = "프로필 목록을 새로고침했습니다.";
    });

function clearCurrentChatTranslations() {
  if (!Array.isArray(chat)) return;

  let clearedCount = 0;
  for (let i = 0; i < chat.length; i++) {
    const msg = chat[i];
    if (!msg || !msg.extra) continue;
    if (clearAllStoredTranslations(msg)) {
      clearedCount++;
      if (!msg.is_user && msg.mes) {
        renderMessageText(i, msg.mes, false);
      }
    }
    ensureMessageControls(i);
  }

  getContext().saveChat?.();

  const statusEl = document.getElementById("glm_ft_status");
  if (statusEl) {
    statusEl.textContent = `현재 채팅 번역 캐시 ${clearedCount}건을 삭제했습니다.`;
  }
  toastr?.info?.(
    `현재 채팅 번역 캐시 ${clearedCount}건을 삭제했습니다.`,
    "GLM Fast Translator"
  );
}

  document
    .getElementById("glm_ft_wand_menu")
    ?.addEventListener("change", syncWandMenuButton);

  syncWandMenuButton();
  syncFloatingIcon();

  document
    .getElementById("glm_ft_test_btn")
    ?.addEventListener("click", testConnection);
  document
    .getElementById("glm_ft_clear_cache")
    ?.addEventListener("click", clearCurrentChatTranslations);
  document
    .getElementById("glm_ft_self_update")
    ?.addEventListener("click", selfUpdateExtension);
}

jQuery(async () => {
  await loadSettingsUI();

  eventSource.on(event_types.CHARACTER_MESSAGE_RENDERED, (mesId) => {
    const settings = getSettings();
    if (!settings.enabled) return;

    if (settings.autoTranslate) {
      translateMessage(mesId, false);
    } else {
      ensureMessageControls(mesId);
    }
  });

  eventSource.on(event_types.CHAT_CHANGED, () => {
    syncBilingualControlsUI();
    setTimeout(refreshAllMessages, 100);
  });

  eventSource.on(event_types.MESSAGE_UPDATED, (mesId) => {
    const msg = chat[mesId];
    if (!msg) return;
    if (msg.is_user) {
      if (msg.extra?.glm_user_original) {
        const textToShow = msg.extra.glm_user_show_original
          ? msg.extra.glm_user_original
          : msg.mes;
        renderMessageText(mesId, textToShow, false);
        ensureUserMessageControls(mesId);
      }
      return;
    }

    // 스와이프 변경 또는 외부 확장이 원문(msg.mes)을 바꾼 경우: 보관함에 있으면 즉시 복원, 없으면 필요 시 새로 번역
    if (syncActiveSwipeTranslation(msg)) {
      renderMessageText(
        mesId,
        msg.extra.glm_show_original ? msg.mes : msg.extra.glm_translation,
        false
      );
      ensureMessageControls(mesId);
      return;
    }

    const settings = getSettings();
    if (settings.enabled && settings.autoTranslate && msg.mes?.trim() && !activeControllers.has(mesId)) {
      translateMessage(mesId, false);
      return;
    }
    if (msg.mes) renderMessageText(mesId, msg.mes, false);
    ensureMessageControls(mesId);
  });

  if (event_types.MESSAGE_SWIPED) {
    eventSource.on(event_types.MESSAGE_SWIPED, (mesId) => {
      setTimeout(() => {
        if (activeControllers.has(mesId)) return;
        const msg = chat[mesId];
        if (!msg || msg.is_user || !msg.mes?.trim()) return;
        if (syncActiveSwipeTranslation(msg)) {
          renderMessageText(
            mesId,
            msg.extra.glm_show_original ? msg.mes : msg.extra.glm_translation,
            false
          );
          ensureMessageControls(mesId);
          return;
        }
        const settings = getSettings();
        if (settings.enabled && settings.autoTranslate) {
          translateMessage(mesId, false);
        } else {
          renderMessageText(mesId, msg.mes, false);
          ensureMessageControls(mesId);
        }
      }, 60);
    });
  }

  if (event_types.MORE_MESSAGES_LOADED) {
    eventSource.on(event_types.MORE_MESSAGES_LOADED, () => {
      setTimeout(refreshAllMessages, 50);
    });
  }

  // 위로 스크롤해서 옛날 메시지가 DOM에 추가될 때도 자동으로 번역 버튼 달기
  const chatEl = document.getElementById("chat");
  if (chatEl) {
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (!(node instanceof HTMLElement)) continue;
          const mesEl = node.classList?.contains("mes")
            ? node
            : node.querySelector?.(".mes");
          if (!mesEl) continue;
          const mesIdAttr = mesEl.getAttribute("mesid");
          if (mesIdAttr === null) continue;
          const mesId = Number(mesIdAttr);
          const msg = chat[mesId];
          if (!msg) continue;
          if (msg.is_user) {
            if (msg.extra?.glm_user_original) {
              const textToShow = msg.extra.glm_user_show_original
                ? msg.extra.glm_user_original
                : msg.mes;
              renderMessageText(mesId, textToShow, false);
              ensureUserMessageControls(mesId);
            }
            continue;
          }
          if (hasValidCachedTranslation(msg)) {
            renderMessageText(
              mesId,
              msg.extra.glm_show_original ? msg.mes : msg.extra.glm_translation,
              false
            );
          } else if (msg.mes) {
            renderMessageText(mesId, msg.mes, false);
          }
          ensureMessageControls(mesId);
        }
      }
    });
    observer.observe(chatEl, { childList: true });
  }

  setTimeout(refreshAllMessages, 300);
});

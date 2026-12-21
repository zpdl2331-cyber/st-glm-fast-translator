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
  bilingualOrder: "en_first",
  bilingualBracket: "square",
  translateUserInput: false,
  inputDisplayMode: "en",
  glossary: "",
  forbiddenWords: "",
  protectInfoBlocks: true,
  ignoreTags: "",
  glmFilter: true,
  compressNarration: false,
  customRule: "",
  useCustomPrompt: false,
  customPrompt: "",
};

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

function getSettings() {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  return Object.assign({}, DEFAULT_SETTINGS, extension_settings[MODULE_NAME]);
}

function updateSetting(key, value) {
  if (!extension_settings[MODULE_NAME]) {
    extension_settings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }
  extension_settings[MODULE_NAME][key] = value;
  saveSettingsDebounced();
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
 * 사용자 지정 제외 태그(ignoreTags)만 번역 전에 떼어내어 원문 그대로 보존
 */
function extractProtectedInfoBlocks(text, settings) {
  if (!text) return { text, blocks: [] };

  const customTags = (settings.ignoreTags || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  if (customTags.length === 0) {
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

  for (const tag of customTags) {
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

  if (settings.useCustomPrompt && settings.customPrompt?.trim()) {
    rules.push(settings.customPrompt.trim());
  } else {
    rules.push(
      "Translate the English roleplay/novel text into natural, modern, fluent Korean.",
      "Write like a skilled Korean novelist. Never translate English verbs or adjectives word-for-word when they sound awkward in Korean; choose vivid, natural Korean expressions that fit the scene.",
      "For dialogue, use natural everyday spoken Korean (구어체). NEVER use stiff/archaic translation endings like '~더군', '~보군', '~거군', '~않겠어', '~하네', '~로군' unless the character is explicitly elderly or historical.",
      "Keep speech levels (반말/존댓말) consistent within the response, and preserve Markdown formatting (*italics*, quotes, line breaks).",
      settings.bilingualDialogue
        ? "Output ONLY the translated text with bilingual dialogue. For narration outside quotation marks, use Korean only. Never add explanations, notes, or invent new narration, actions, or dialogue that do not exist in the source text."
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

    if (settings.compressNarration) {
      rules.push(
        "Keep all dialogue 100% intact, but trim redundant inner monologues and repetitive descriptions in narration by ~20% for brisk pacing."
      );
    }

    if (settings.customRule && settings.customRule.trim()) {
      rules.push(`Additional style rule: ${settings.customRule.trim()}`);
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
    const openB = settings.bilingualBracket === "round" ? "(" : "[";
    const closeB = settings.bilingualBracket === "round" ? ")" : "]";
    const example =
      settings.bilingualOrder === "ko_first"
        ? `"너 안 못생겼어. 평범하지도 않고. ${openB}You're not ugly. You're not plain.${closeB}"`
        : `"You're not ugly. You're not plain. ${openB}너 안 못생겼어. 평범하지도 않고.${closeB}"`;
    const orderDesc =
      settings.bilingualOrder === "ko_first"
        ? `the ENTIRE Korean translation of that quote first, followed by the ENTIRE exact original English speech in ${openB}...${closeB}`
        : `the ENTIRE exact original English speech inside that quote first, followed by its ENTIRE Korean translation in ${openB}...${closeB}`;

    rules.push(
      `CRITICAL BILINGUAL DIALOGUE MODE (DO NOT SKIP ANY SPOKEN QUOTE): Keep narration (outside quotes) in Korean only. For EVERY pair of quotation marks ("..."), even when multiple quotes appear in the same paragraph or a quote is long, put ${orderDesc} inside the quotes. NEVER split or interleave translations sentence-by-sentence inside one quote, and NEVER output Korean-only dialogue. Follow this exact format: ${example}`
    );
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
  const maxTokens = settings.bilingualDialogue
    ? Math.max(2048, Math.min(16384, userText.length * 4))
    : Math.max(1536, Math.min(12288, userText.length * 3));

  let response = await service.sendRequest(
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
    let fullText = "";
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
      });
    }
    return fullText;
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
    });
  }

  if (onDelta && content) onDelta(content);
  return content;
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

  const bracketRe =
    settings.bilingualBracket === "round"
      ? /\([^)\n]+\)/
      : /\[[^\]\n]+\]/;
  const translatedQuotes = translatedChunk.match(/"([^"\n]+)"|“([^”\n]+)”/g) || [];
  const bilingualCount = translatedQuotes.filter((q) => {
    const inner = q.slice(1, -1);
    return bracketRe.test(inner) && /[가-힣]/.test(inner) && /[A-Za-z]/.test(inner);
  }).length;

  if (bilingualCount === 0) return true;
  if (sourceDialogues.length >= 2 && bilingualCount < Math.ceil(sourceDialogues.length * 0.6)) {
    return true;
  }
  return false;
}

/**
 * 모델이 한영병기 순서를 반대로 출력한 경우 설정된 순서(영어>한글 / 한글>영어)로 자동 교정
 */
function normalizeBilingualOrder(text, settings) {
  if (!settings?.bilingualDialogue || !text) return text;
  const openB = settings.bilingualBracket === "round" ? "(" : "[";
  const closeB = settings.bilingualBracket === "round" ? ")" : "]";

  return text.replace(/(["“])([^"”\n]+)(["”])/g, (full, openQ, inner, closeQ) => {
    const trimmed = inner.trim();
    if (!trimmed.endsWith(closeB)) return full;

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
    if (openIdx <= 0) return full;

    const outerPart = trimmed.slice(0, openIdx).trim();
    const innerPart = trimmed.slice(openIdx + 1, trimmed.length - 1).trim();
    if (!outerPart || !innerPart) return full;

    const outerHasKo = /[가-힣]/.test(outerPart);
    const outerHasEn = /[A-Za-z]/.test(outerPart);
    const innerHasKo = /[가-힣]/.test(innerPart);
    const innerHasEn = /[A-Za-z]/.test(innerPart);

    const shouldFlipToEnFirst =
      settings.bilingualOrder !== "ko_first" &&
      outerHasKo &&
      !innerHasKo &&
      innerHasEn;
    const shouldFlipToKoFirst =
      settings.bilingualOrder === "ko_first" &&
      !outerHasKo &&
      outerHasEn &&
      innerHasKo;

    if (shouldFlipToEnFirst || shouldFlipToKoFirst) {
      return `${openQ}${innerPart} ${openB}${outerPart}${closeB}${closeQ}`;
    }
    return full;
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
      setStoredTranslation(msg, msg.extra.glm_translation, nextShowOriginal);
      const textToShow = nextShowOriginal
        ? msg.mes
        : msg.extra.glm_translation;
      renderMessageText(mesId, textToShow, false);
      ensureMessageControls(mesId);
      getContext().saveChat?.();
    });
    bar.appendChild(toggleBtn);
  }

  const retranslateBtn = document.createElement("button");
  retranslateBtn.type = "button";
  retranslateBtn.className = "glm-ft-pill-btn";
  retranslateBtn.textContent = hasTranslation ? "🔄 재번역" : "💎 번역하기";
  retranslateBtn.addEventListener("click", () => {
    translateMessage(mesId, true);
  });
  bar.appendChild(retranslateBtn);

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
      setStoredTranslation(msg, updated, false);
      renderMessageText(mesId, updated, false);
      ensureMessageControls(mesId);
      getContext().saveChat?.();
    }
  }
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

function setStoredTranslation(msg, translation, showOriginal = false) {
  if (!msg) return;
  if (!msg.extra) msg.extra = {};
  if (!msg.extra.glm_translations_map || typeof msg.extra.glm_translations_map !== "object") {
    msg.extra.glm_translations_map = {};
  }
  const key = getSwipeTranslationKey(msg.mes);
  msg.extra.glm_translations_map[key] = {
    translation,
    showOriginal: Boolean(showOriginal),
  };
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

  const BILINGUAL_RETRY_NOTE =
    "\n[RETRY WARNING: Your previous output missed bilingual English+Korean formatting on one or more dialogue quotes. This time, you MUST include BOTH the original English speech AND Korean translation inside EVERY SINGLE dialogue quote.]";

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
        if (retried && !isMissingBilingual(chunks[0], retried, settings)) {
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
            if (retried && !isMissingBilingual(chunk, retried, settings)) {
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
  bindCheckbox("glm_ft_bilingual", "bilingualDialogue");
  bindCheckbox("glm_ft_input_translate", "translateUserInput");
  bindCheckbox("glm_ft_glm_filter", "glmFilter");
  bindCheckbox("glm_ft_compress", "compressNarration");
  bindCheckbox("glm_ft_use_custom_prompt", "useCustomPrompt");

  const bindSelect = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = settings[key] || el.options[0]?.value || "";
    el.addEventListener("change", () => updateSetting(key, el.value));
  };
  bindSelect("glm_ft_bilingual_order", "bilingualOrder");
  bindSelect("glm_ft_bilingual_bracket", "bilingualBracket");
  bindSelect("glm_ft_input_display", "inputDisplayMode");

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

  const bilingualToggle = document.getElementById("glm_ft_bilingual");
  const bilingualOptions = document.getElementById("glm_ft_bilingual_options");
  const syncBilingualUI = () => {
    if (bilingualOptions) {
      bilingualOptions.style.display = bilingualToggle?.checked ? "flex" : "none";
    }
  };
  syncBilingualUI();
  bilingualToggle?.addEventListener("change", syncBilingualUI);

  const customRuleEl = document.getElementById("glm_ft_custom_rule");
  if (customRuleEl) {
    customRuleEl.value = settings.customRule || "";
    customRuleEl.addEventListener("input", () =>
      updateSetting("customRule", customRuleEl.value.trim())
    );
  }

  const useCustomPromptToggle = document.getElementById("glm_ft_use_custom_prompt");
  const customPromptBox = document.getElementById("glm_ft_custom_prompt_box");
  const syncCustomPromptUI = () => {
    if (customPromptBox) {
      customPromptBox.style.display = useCustomPromptToggle?.checked ? "flex" : "none";
    }
  };
  syncCustomPromptUI();
  useCustomPromptToggle?.addEventListener("change", syncCustomPromptUI);

  const customPromptEl = document.getElementById("glm_ft_custom_prompt");
  if (customPromptEl) {
    customPromptEl.value = settings.customPrompt || "";
    customPromptEl.addEventListener("input", () =>
      updateSetting("customPrompt", customPromptEl.value)
    );
  }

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

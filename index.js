import { extension_settings, getContext } from "../../../extensions.js";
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
  profileId: "",
  stream: true,
  parallel: false,
  bilingualDialogue: false,
  bilingualOrder: "en_first",
  bilingualBracket: "square",
  protectInfoBlocks: true,
  ignoreTags: "",
  removeDashes: true,
  toneDownMetaphors: true,
  compressNarration: false,
  customRule: "",
};

const activeControllers = new Map();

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
 * 1차 전처리: GLM 특유의 대시(—, –) 남발을 0.001초 만에 정리
 */
const BUILTIN_INFO_TAGS = [
  "RP_STATUS",
  "status",
  "info",
  "state",
  "hud",
  "details",
  "summary_box",
  "infobox",
];

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 인포블럭 추출:
 * - 사용자 지정 태그(ignoreTags)는 언어와 무관하게 무조건 원문 보존
 * - 기본 인포블럭([[TAG]]...[[/TAG]], <tag>...</tag>, ```json...```)은 한글이 포함되어 있으면 원문 보존
 */
function extractProtectedInfoBlocks(text, settings) {
  if (!text || !settings.protectInfoBlocks) {
    return { text, blocks: [] };
  }

  const blocks = [];
  const customTags = (settings.ignoreTags || "")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const allTags = Array.from(new Set([...BUILTIN_INFO_TAGS, ...customTags]));
  const customSet = new Set(customTags.map((t) => t.toLowerCase()));

  let working = text;

  const replaceIfMatch = (regex, alwaysPreserve = false) => {
    working = working.replace(regex, (match) => {
      const hasKorean = /[가-힣]/.test(match);
      if (!alwaysPreserve && !hasKorean) {
        return match; // 올 영어 인포블럭은 번역 모델에게 넘김
      }
      const token = `__GLM_INFOBLOCK_${blocks.length}__`;
      blocks.push(match);
      return token;
    });
  };

  // 1. [[TAG]]...[[/TAG]] 형태
  for (const tag of allTags) {
    const escaped = escapeRegex(tag);
    const isCustom = customSet.has(tag.toLowerCase());
    replaceIfMatch(
      new RegExp(`\\[\\[${escaped}\\]\\][\\s\\S]*?\\[\\[\\/${escaped}\\]\\]`, "gi"),
      isCustom
    );
    replaceIfMatch(
      new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`, "gi"),
      isCustom
    );
  }

  // 2. 그 외 [[ANY_TAG]]...[[/ANY_TAG]] 일반 형태 (한글 포함 시 보존)
  replaceIfMatch(/\[\[([A-Za-z0-9_-]+)\]\][\s\S]*?\[\[\/\1\]\]/g, false);

  // 3. ```json / ```yaml 등 코드블럭 상태창 (한글 포함 시 보존)
  replaceIfMatch(/```(?:json|yaml|yml|status|info)?\s*\n[\s\S]*?```/gi, false);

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
  if (!text || !settings.removeDashes) return text;

  // 한영병기 모드일 때는 큰따옴표("...") 안의 영어 원문 대시는 그대로 보존하고 지문만 정리
  if (settings.bilingualDialogue) {
    return text.replace(/([^"]+)|("[^"]*")/g, (match, narration, dialogue) => {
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
  const rules = [
    "Translate the English roleplay/novel text into natural, modern, fluent Korean.",
    "Write like a skilled Korean novelist. Never translate English verbs or adjectives word-for-word when they sound awkward in Korean; choose vivid, natural Korean expressions that fit the scene.",
    "For dialogue, use natural everyday spoken Korean (구어체). NEVER use stiff/archaic translation endings like '~더군', '~보군', '~않겠어', '~하네', '~로군' unless the character is explicitly elderly or historical.",
    "Keep speech levels (반말/존댓말) consistent within the response, and preserve Markdown formatting (*italics*, quotes, line breaks).",
    "Output ONLY the Korean translation. Never add explanations, notes, or English text outside dialogue. NEVER invent or insert new narration, actions, or dialogue that do not exist in the source text.",
  ];

  if (settings.bilingualDialogue) {
    const openB = settings.bilingualBracket === "round" ? "(" : "[";
    const closeB = settings.bilingualBracket === "round" ? ")" : "]";
    const example =
      settings.bilingualOrder === "ko_first"
        ? `"여섯 번이나 말했어. ${openB}Six times.${closeB}"`
        : `"Six times. ${openB}여섯 번이나 말했어.${closeB}"`;
    const orderDesc =
      settings.bilingualOrder === "ko_first"
        ? `Korean translation first, followed by the exact original English sentence in ${openB}...${closeB}`
        : `exact original English sentence first, followed by its Korean translation in ${openB}...${closeB}`;

    rules.push(
      `BILINGUAL DIALOGUE MODE: Keep narration (outside quotes) in Korean only. For every spoken dialogue inside quotation marks ("..."), output ${orderDesc} inside the quotes. Keep the original English untouched. Example: ${example}`
    );
  }

  if (settings.protectInfoBlocks) {
    rules.push(
      "Preserve any __GLM_INFOBLOCK_N__ placeholder tokens EXACTLY as-is without translating or altering them. If an English status/info block (like [[...]], <...>, or JSON) is present, keep all tag names, brackets, and JSON keys exact, and translate ONLY its English values into concise Korean (do NOT apply bilingual dialogue formatting inside info blocks)."
    );
  }

  if (settings.removeDashes) {
    rules.push(
      "NEVER use em-dashes (—) or en-dashes (–) in Korean text. Use natural Korean commas, periods, or '...' for interrupted speech. If an English sentence cuts off mid-clause (e.g. 'make me —'), phrase it smoothly so '...' lands naturally at the END of the Korean clause without leaving an awkward blank in the middle."
    );
  }

  if (settings.toneDownMetaphors) {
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

  if (previousContext) {
    rules.push(
      `[Context from immediately preceding paragraph for tone/pronoun continuity ONLY - DO NOT translate this context]:\n"""${previousContext}"""`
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
    ? Math.max(1500, Math.min(6144, userText.length * 3))
    : Math.max(1024, Math.min(4096, userText.length * 2));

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
      onDelta,
    });
  }

  if (onDelta && content) onDelta(content);
  return content;
}

function getMessageElement(mesId) {
  return document.querySelector(`#chat .mes[mesid="${mesId}"]`);
}

function renderMessageText(mesId, rawText, isStreaming = false) {
  const mesEl = getMessageElement(mesId);
  if (!mesEl) return;

  const textEl = mesEl.querySelector(".mes_text");
  if (!textEl) return;

  const msg = chat[mesId];
  if (isStreaming) {
    textEl.textContent = rawText;
    textEl.style.whiteSpace = "pre-wrap";
  } else {
    textEl.style.whiteSpace = "";
    const formatted = messageFormatting(
      rawText,
      msg?.name || "",
      Boolean(msg?.is_system),
      Boolean(msg?.is_user),
      mesId
    );
    textEl.innerHTML = formatted;
  }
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
    badge.textContent = "번역 중...";
    bar.appendChild(badge);
    return;
  }

  if (hasTranslation) {
    const toggleBtn = document.createElement("button");
    toggleBtn.type = "button";
    toggleBtn.className = `glm-ft-pill-btn ${!showOriginal ? "active" : ""}`;
    toggleBtn.textContent = showOriginal ? "🇰🇷 번역 보기" : "🇺🇸 원문 보기";
    toggleBtn.addEventListener("click", () => {
      msg.extra.glm_show_original = !msg.extra.glm_show_original;
      const textToShow = msg.extra.glm_show_original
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
  retranslateBtn.textContent = hasTranslation ? "🔄 재번역" : "⚡ 번역하기";
  retranslateBtn.addEventListener("click", () => {
    translateMessage(mesId, true);
  });
  bar.appendChild(retranslateBtn);
}

async function translateMessage(mesId, force = false) {
  const settings = getSettings();
  if (!settings.enabled) return;

  const msg = chat[mesId];
  if (!msg || msg.is_user || !msg.mes?.trim()) return;

  if (!force && msg.extra?.glm_translation) {
    if (!msg.extra.glm_show_original) {
      renderMessageText(mesId, msg.extra.glm_translation, false);
    }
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
  ensureMessageControls(mesId);

  const { text: protectedText, blocks: infoBlocks } = extractProtectedInfoBlocks(
    msg.mes,
    settings
  );
  const preprocessed = preprocessGlmText(protectedText, settings);
  const chunks = settings.parallel ? splitIntoChunks(preprocessed, 3) : [preprocessed];

  let lastRenderTime = 0;
  const results = new Array(chunks.length).fill("");

  const scheduleRender = (forceNow = false) => {
    const now = performance.now();
    if (!forceNow && now - lastRenderTime < 60) return;
    lastRenderTime = now;
    const combined = restoreInfoBlocks(results.filter(Boolean).join("\n\n"), infoBlocks);
    if (combined) {
      renderMessageText(mesId, combined, true);
    }
  };

  try {
    const temp = force ? 0.35 : 0.2;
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
          results[0] = partial;
          scheduleRender(false);
        },
      });
      results[0] = finalText;
    } else {
      await Promise.all(
        chunks.map((chunk, idx) => {
          const prevContext = idx > 0 ? getTailContext(chunks[idx - 1]) : "";
          const systemPrompt = buildSystemPrompt(settings, prevContext);
          return callConnectionProfile({
            profileId: settings.profileId,
            systemPrompt,
            userText: chunk,
            stream: settings.stream,
            signal: controller.signal,
            temperature: temp,
            onDelta: (partial) => {
              results[idx] = partial;
              scheduleRender(false);
            },
          }).then((doneText) => {
            results[idx] = doneText;
            scheduleRender(false);
          });
        })
      );
    }

    const translated = restoreInfoBlocks(results.join("\n\n").trim(), infoBlocks);
    if (translated) {
      if (!msg.extra) msg.extra = {};
      msg.extra.glm_translation = translated;
      msg.extra.glm_show_original = false;
      renderMessageText(mesId, translated, false);
      getContext().saveChat?.();
    } else if (!controller.signal.aborted) {
      toastr?.warning?.(
        "번역 결과가 비어 있습니다. (연결 프로필 모델의 응답을 확인해 주세요)",
        "GLM Fast Translator"
      );
      renderMessageText(mesId, msg.mes, false);
    }
  } catch (err) {
    if (err.name === "AbortError" && controller.signal.aborted) {
      // 사용자가 직접 중지 버튼을 누른 경우
      renderMessageText(mesId, msg.mes, false);
    } else {
      console.error("[GLM Fast Translator]", err);
      toastr?.error?.(err.message || "번역 중 오류가 발생했습니다.", "GLM Fast Translator");
      renderMessageText(mesId, msg.mes, false);
    }
  } finally {
    activeControllers.delete(mesId);
    ensureMessageControls(mesId);
  }
}

function refreshAllMessages() {
  const settings = getSettings();
  if (!settings.enabled || !Array.isArray(chat)) return;

  for (let i = 0; i < chat.length; i++) {
    const msg = chat[i];
    if (!msg || msg.is_user) continue;
    if (msg.extra?.glm_translation && !msg.extra?.glm_show_original) {
      renderMessageText(i, msg.extra.glm_translation, false);
    }
    ensureMessageControls(i);
  }
}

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
      userText: "The rain tapped softly against the window.",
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

async function loadSettingsUI() {
  const settingsUrl = new URL("./settings.html", import.meta.url);
  const html = await fetch(settingsUrl).then((r) => r.text());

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
  bindCheckbox("glm_ft_stream", "stream");
  bindCheckbox("glm_ft_parallel", "parallel");
  bindCheckbox("glm_ft_bilingual", "bilingualDialogue");
  bindCheckbox("glm_ft_protect_info", "protectInfoBlocks");
  bindCheckbox("glm_ft_remove_dashes", "removeDashes");
  bindCheckbox("glm_ft_tone_down", "toneDownMetaphors");
  bindCheckbox("glm_ft_compress", "compressNarration");

  const bindSelect = (id, key) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.value = settings[key] || el.options[0]?.value || "";
    el.addEventListener("change", () => updateSetting(key, el.value));
  };
  bindSelect("glm_ft_bilingual_order", "bilingualOrder");
  bindSelect("glm_ft_bilingual_bracket", "bilingualBracket");

  const bilingualToggle = document.getElementById("glm_ft_bilingual");
  const bilingualOptions = document.getElementById("glm_ft_bilingual_options");
  const syncBilingualUI = () => {
    if (bilingualOptions) {
      bilingualOptions.style.display = bilingualToggle?.checked ? "flex" : "none";
    }
  };
  syncBilingualUI();
  bilingualToggle?.addEventListener("change", syncBilingualUI);

  const ignoreTagsEl = document.getElementById("glm_ft_ignore_tags");
  if (ignoreTagsEl) {
    ignoreTagsEl.value = settings.ignoreTags || "";
    ignoreTagsEl.addEventListener("input", () =>
      updateSetting("ignoreTags", ignoreTagsEl.value.trim())
    );
  }

  const customRuleEl = document.getElementById("glm_ft_custom_rule");
  if (customRuleEl) {
    customRuleEl.value = settings.customRule || "";
    customRuleEl.addEventListener("input", () =>
      updateSetting("customRule", customRuleEl.value.trim())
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
    if (msg.extra.glm_translation !== undefined || msg.extra.glm_show_original !== undefined) {
      delete msg.extra.glm_translation;
      delete msg.extra.glm_show_original;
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
    .getElementById("glm_ft_test_btn")
    ?.addEventListener("click", testConnection);
  document
    .getElementById("glm_ft_clear_cache")
    ?.addEventListener("click", clearCurrentChatTranslations);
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
    if (!msg || msg.is_user) return;
    if (msg.extra?.glm_translation && !msg.extra?.glm_show_original) {
      renderMessageText(mesId, msg.extra.glm_translation, false);
    }
    ensureMessageControls(mesId);
  });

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
          if (!msg || msg.is_user) continue;
          if (msg.extra?.glm_translation && !msg.extra?.glm_show_original) {
            renderMessageText(mesId, msg.extra.glm_translation, false);
          }
          ensureMessageControls(mesId);
        }
      }
    });
    observer.observe(chatEl, { childList: true });
  }

  setTimeout(refreshAllMessages, 300);
});

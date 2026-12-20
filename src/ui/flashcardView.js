
import {
  applyAnswerToProgress,
  applyExposureToProgress,
} from "../core/stageEngine.js";

const DEFAULT_DECISION_COOLDOWN_MS = 220;

/**
 * 10개 단어 플래시카드 스와이프 숙지 화면을 렌더링합니다.
 * @param {HTMLElement} container - 렌더링 대상 컨테이너
 * @param {Object} params - 화면 파라미터
 * @param {import("../models/types.js").StageRecord} params.stage - 현재 스테이지
 * @param {import("../models/types.js").VocabularyItem[]} params.items - 스테이지 단어 목록
 * @param {import("../models/types.js").AppSettings} params.settings - 앱 설정
 * @param {Map<string, import("../models/types.js").WordProgress>} [params.progressMap] - 기존 단어별 진도
 * @param {import("../core/speechService.js").SpeechService} params.speechService - TTS 서비스
 * @param {number} [params.decisionCooldownMs] - 빠른 더블탭 방지 쿨다운(ms, 기본값 220)
 * @param {() => number} [params.nowFn] - 현재 시각(ms) 반환 함수
 * @param {Object} handlers - 액션 콜백
 * @param {() => Promise<void>} handlers.onComplete - 10개 모두 숙지 완료 콜백
 * @param {() => void} handlers.onStartQuizAfterComplete - 완료 직후 1차 퀴즈 시작 콜백
 * @param {() => void} handlers.onBackToMap - 스테이지 맵 복귀 콜백
 * @param {(message: string) => void} handlers.onSpeechWarning - TTS 오류/경고 알림 콜백
 * @param {(progressList: import("../models/types.js").WordProgress[]) => Promise<void>} [handlers.onRecordProgress] - 카드 결정 시 진도 저장 콜백
 * @returns {() => void} 키보드 리스너 등을 해제하는 정리 함수
 */
export function renderFlashcardView(container, params, handlers) {
  if (!(container instanceof HTMLElement)) {
    throw new TypeError("container는 HTMLElement여야 합니다.");
  }

  const {
    stage,
    items,
    settings,
    progressMap,
    speechService,
    decisionCooldownMs = DEFAULT_DECISION_COOLDOWN_MS,
    nowFn = () => performance.now(),
  } = params;

  if (!Array.isArray(items) || items.length === 0) {
    throw new RangeError("플래시카드에 표시할 단어가 없습니다.");
  }

  const totalCount = items.length;
  /** @type {import("../models/types.js").VocabularyItem[]} */
  const queue = [...items];
  /** @type {Set<string>} */
  const knownIds = new Set();
  /** @type {Map<string, import("../models/types.js").WordProgress>} */
  const workingProgress = new Map();
  if (progressMap instanceof Map) {
    for (const [id, prog] of progressMap.entries()) {
      workingProgress.set(id, { ...prog });
    }
  }
  const flashcardRecordMode = settings?.flashcardRecordMode ?? "exposure";

  let isFlipped = false;
  let hasCheckedMeaning = false;
  let autoSpeak = true;
  let isCompleted = false;
  let isProcessingDecision = false;
  let lastDecisionAt = -Infinity;
  /** @type {{ type: "decision", known: boolean } | { type: "complete" } | null} */
  let pendingRetryAction = null;

  container.innerHTML = "";

  const wrapper = document.createElement("section");
  wrapper.className = "card flashcard-stage-wrapper";

  // 상단 바
  const topbar = document.createElement("div");
  topbar.className = "view-topbar";
  topbar.style.width = "100%";

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.className = "btn btn-secondary";
  backBtn.textContent = "← 스테이지 맵";
  backBtn.addEventListener("click", () => {
    speechService.stop();
    handlers.onBackToMap();
  });

  const titleEl = document.createElement("strong");
  titleEl.textContent = `Stage ${stage.stageNumber} (Day #${stage.dayNumber}) · 카드 숙지`;

  const autoSpeakBtn = document.createElement("button");
  autoSpeakBtn.type = "button";
  autoSpeakBtn.className = "btn btn-secondary";
  autoSpeakBtn.textContent = "자동 발음: ON";
  autoSpeakBtn.addEventListener("click", () => {
    autoSpeak = !autoSpeak;
    autoSpeakBtn.textContent = autoSpeak ? "자동 발음: ON" : "자동 발음: OFF";
  });

  topbar.append(backBtn, titleEl, autoSpeakBtn);

  // 진행도 표시
  const progressInfo = document.createElement("div");
  progressInfo.style.width = "100%";
  progressInfo.style.display = "flex";
  progressInfo.style.justifyContent = "space-between";
  progressInfo.style.fontSize = "13px";
  progressInfo.style.color = "var(--text-secondary)";

  const progressText = document.createElement("span");
  const remainingText = document.createElement("span");
  progressInfo.append(progressText, remainingText);

  const track = document.createElement("div");
  track.className = "progress-track";
  const fill = document.createElement("div");
  fill.className = "progress-fill success";
  track.appendChild(fill);

  // 카드 영역
  const cardHost = document.createElement("div");
  cardHost.className = "flashcard-perspective";

  const controls = document.createElement("div");
  controls.className = "flashcard-controls";

  const unknownBtn = document.createElement("button");
  unknownBtn.type = "button";
  unknownBtn.id = "fc-unknown-btn";
  unknownBtn.className = "btn btn-danger-outline";
  unknownBtn.textContent = "← 몰라요 (다시 보기)";

  const flipBtn = document.createElement("button");
  flipBtn.type = "button";
  flipBtn.id = "fc-flip-btn";
  flipBtn.className = "btn btn-secondary btn-flip-center";
  flipBtn.textContent = "뜻 뒤집기 (Space)";

  const knownBtn = document.createElement("button");
  knownBtn.type = "button";
  knownBtn.id = "fc-known-btn";
  knownBtn.className = "btn btn-success";
  knownBtn.textContent = "외웠어요 →";
  knownBtn.disabled = true;
  knownBtn.title = "카드를 뒤집어 뜻을 먼저 확인해 주세요";

  controls.append(unknownBtn, flipBtn, knownBtn);

  const saveErrorBox = document.createElement("div");
  saveErrorBox.id = "flashcard-save-error";
  saveErrorBox.className = "error-banner";
  saveErrorBox.setAttribute("role", "alert");
  saveErrorBox.hidden = true;
  const saveErrorText = document.createElement("span");
  const saveRetryBtn = document.createElement("button");
  saveRetryBtn.type = "button";
  saveRetryBtn.id = "flashcard-save-retry-btn";
  saveRetryBtn.className = "btn btn-secondary";
  saveRetryBtn.textContent = "저장 다시 시도";
  saveErrorBox.append(saveErrorText, saveRetryBtn);

  const shortcutHint = document.createElement("div");
  shortcutHint.className = "shortcut-hint";
  shortcutHint.textContent =
    "마우스/손가락 좌우 드래그 또는 키보드 (Space: 뒤집기 · ←: 몰라요 · →: 외웠어요 · A: 발음 · E: 예문)";

  const cardLiveRegion = document.createElement("div");
  cardLiveRegion.id = "fc-aria-live";
  cardLiveRegion.className = "sr-only";
  cardLiveRegion.setAttribute("role", "status");
  cardLiveRegion.setAttribute("aria-live", "polite");
  cardLiveRegion.setAttribute("aria-atomic", "true");

  wrapper.append(
    topbar,
    progressInfo,
    track,
    cardHost,
    controls,
    saveErrorBox,
    shortcutHint,
    cardLiveRegion
  );
  container.appendChild(wrapper);

  /**
   * 현재 단어의 TTS 발음을 재생하고 오류 시 경고 콜백을 호출합니다.
   * @param {string} text - 재생할 영어 텍스트
   * @returns {void}
   */
  function playPronunciation(text) {
    const res = speechService.speak(text, {
      rate: settings.ttsRate,
      onError: (msg) => handlers.onSpeechWarning(msg),
    });
    if (!res.ok && res.status !== "UNSUPPORTED" && res.message) {
      handlers.onSpeechWarning(res.message);
    }
  }

  /**
   * 뜻 확인 여부에 따라 '외웠어요' 버튼 활성화 상태를 동기화합니다.
   * @returns {void}
   */
  function syncKnownAvailability() {
    knownBtn.disabled = !hasCheckedMeaning;
    knownBtn.title = hasCheckedMeaning
      ? "이 단어를 외웠어요"
      : "카드를 뒤집어 뜻을 먼저 확인해 주세요";
  }

  /**
   * 뜻을 확인하지 않고 '외웠어요'를 시도했을 때 안내를 표시합니다.
   * @returns {void}
   */
  function notifyMeaningCheckRequired() {
    if (typeof handlers.onSpeechWarning === "function") {
      handlers.onSpeechWarning(
        "카드를 뒤집어 뜻을 먼저 확인한 뒤 '외웠어요'를 선택해 주세요."
      );
    }
  }

  /**
   * 카드 뒤집기 상태를 전환합니다.
   * @returns {void}
   */
  function toggleFlip() {
    if (isCompleted || isProcessingDecision || queue.length === 0) {
      return;
    }
    isFlipped = !isFlipped;
    if (isFlipped) {
      hasCheckedMeaning = true;
      syncKnownAvailability();
      if (queue[0]) {
        cardLiveRegion.textContent = `${queue[0].english} 뜻: ${queue[0].korean}`;
      }
    } else if (queue[0]) {
      cardLiveRegion.textContent = `앞면: ${queue[0].english}`;
    }
    const cardEl = cardHost.querySelector(".flashcard-card");
    if (cardEl) {
      cardEl.classList.toggle("flipped", isFlipped);
    }
  }

  /**
   * 저장 실패 오류 배너를 숨깁니다.
   * @returns {void}
   */
  function hideSaveError() {
    saveErrorBox.hidden = true;
    saveErrorText.textContent = "";
  }

  /**
   * 저장 실패 오류 배너와 재시도 버튼을 표시합니다.
   * @param {string} message - 사용자에게 표시할 오류 메시지
   * @returns {void}
   */
  function showSaveError(message) {
    saveErrorText.textContent = message;
    saveErrorBox.hidden = false;
  }

  /**
   * 10개 숙지 완료 저장을 시도하고, 성공 시에만 완료 화면으로 전환합니다.
   * 실패 시 isCompleted를 false로 유지하고 재시도 버튼을 제공합니다.
   * @returns {Promise<void>}
   */
  async function performCompletion() {
    try {
      await handlers.onComplete();
    } catch (error) {
      console.error("[Flashcard Complete Save Error]", error);
      isCompleted = false;
      pendingRetryAction = { type: "complete" };
      showSaveError(
        `완료 저장 중 오류가 발생했습니다. 저장을 다시 시도해 주세요: ${error.message}`
      );
      return;
    }

    pendingRetryAction = null;
    hideSaveError();
    isCompleted = true;
    speechService.stop();
    renderCompleteScreen();
  }

  /**
   * 완료 저장 재시도를 처리합니다.
   * @returns {Promise<void>}
   */
  async function retryCompletion() {
    if (isProcessingDecision) {
      return;
    }
    isProcessingDecision = true;
    hideSaveError();
    try {
      await performCompletion();
    } catch (error) {
      console.error("[Flashcard Complete Retry Error]", error);
      pendingRetryAction = { type: "complete" };
      showSaveError(
        `완료 저장 중 오류가 발생했습니다. 저장을 다시 시도해 주세요: ${error.message}`
      );
    } finally {
      isProcessingDecision = false;
    }
  }

  /**
   * 카드 결정 처리의 Promise를 항상 catch해 unhandled rejection 없이 오류 UI를 표시합니다.
   * @param {boolean} known - 숙지 여부
   * @param {boolean} [skipCooldown] - 쿨다운 검사를 건너뛸지 여부(재시도용)
   * @returns {void}
   */
  function startDecision(known, skipCooldown = false) {
    void handleCardDecision(known, skipCooldown).catch((error) => {
      console.error("[Flashcard Decision Error]", error);
      pendingRetryAction = { type: "decision", known };
      showSaveError(
        `카드 처리 중 오류가 발생했습니다. 저장을 다시 시도해 주세요: ${error.message}`
      );
    });
  }

  /**
   * 현재 카드를 '외웠어요' 또는 '몰라요'로 처리하고 다음 카드를 표시합니다.
   * 빠른 더블탭 및 비동기 재진입으로 카드 2장이 한꺼번에 넘어가는 것을 방지합니다.
   * 단건 진도 저장 또는 완료 저장이 실패하면 카드/완료 상태를 진행시키지 않고
   * 오류 배너와 "저장 다시 시도" 버튼을 표시합니다.
   * @param {boolean} known - 숙지 여부 (true: 완료 처리, false: 대기열 뒤로 이동)
   * @param {boolean} [skipCooldown] - 쿨다운 검사를 건너뛸지 여부(재시도용)
   * @returns {Promise<void>}
   */
  async function handleCardDecision(known, skipCooldown = false) {
    if (isCompleted || isProcessingDecision || queue.length === 0) {
      return;
    }
    if (known && !hasCheckedMeaning) {
      notifyMeaningCheckRequired();
      return;
    }

    const now = nowFn();
    if (
      !skipCooldown &&
      decisionCooldownMs > 0 &&
      now - lastDecisionAt < decisionCooldownMs
    ) {
      return;
    }

    isProcessingDecision = true;
    lastDecisionAt = now;

    try {
      const current = queue[0];
      let updatedProgress = null;

      // 설정한 기록 방식에 따라 카드 결정을 진도에 반영합니다.
      if (
        flashcardRecordMode !== "off" &&
        typeof handlers.onRecordProgress === "function"
      ) {
        const before = workingProgress.get(current.id) ?? null;
        updatedProgress =
          flashcardRecordMode === "grade"
            ? applyAnswerToProgress(
                before,
                current.id,
                known,
                undefined,
                settings
              )
            : applyExposureToProgress(before, current.id);
        try {
          const savedList = await handlers.onRecordProgress([
            updatedProgress,
          ]);
          if (updatedProgress) {
            workingProgress.set(current.id, updatedProgress);
          }
          if (Array.isArray(savedList)) {
            for (const saved of savedList) {
              workingProgress.set(saved.itemId, saved);
            }
          }
        } catch (error) {
          console.error("[Flashcard Progress Save Error]", error);
          pendingRetryAction = { type: "decision", known };
          showSaveError(
            `학습 기록 저장 중 오류가 발생했습니다. 저장을 다시 시도해 주세요: ${error.message}`
          );
          return;
        }
      }

      pendingRetryAction = null;
      hideSaveError();

      queue.shift();
      if (known) {
        knownIds.add(current.id);
      } else {
        queue.push(current);
      }

      isFlipped = false;
      hasCheckedMeaning = false;
      syncKnownAvailability();

      if (queue.length === 0) {
        await performCompletion();
        return;
      }

      renderCurrentCard();
      if (autoSpeak) {
        playPronunciation(queue[0].english);
      }
    } finally {
      isProcessingDecision = false;
    }
  }

  /**
   * 10개 숙지 완료 화면을 렌더링합니다.
   * @returns {void}
   */
  function renderCompleteScreen() {
    progressText.textContent = `숙지 완료: ${totalCount} / ${totalCount}`;
    remainingText.textContent = "남은 카드: 0장";
    fill.style.width = "100%";

    controls.hidden = true;
    shortcutHint.hidden = true;
    cardHost.innerHTML = "";

    const doneBox = document.createElement("div");
    doneBox.className = "card empty-state";

    const h2 = document.createElement("h2");
    h2.textContent = `Stage ${stage.stageNumber} 단어 숙지 완료!`;

    const p = document.createElement("p");
    p.textContent = `${totalCount}개 단어와 관용구를 모두 확인했습니다. 이제 1차 퀴즈에 도전해 보세요!`;

    const btnRow = document.createElement("div");
    btnRow.className = "quiz-button-row";

    const quizBtn = document.createElement("button");
    quizBtn.type = "button";
    quizBtn.id = "fc-start-quiz-btn";
    quizBtn.className = "btn btn-primary";
    quizBtn.textContent = "바로 1차 퀴즈 시작!";
    quizBtn.addEventListener("click", () => {
      handlers.onStartQuizAfterComplete();
    });

    const mapBtn = document.createElement("button");
    mapBtn.type = "button";
    mapBtn.className = "btn btn-secondary";
    mapBtn.textContent = "스테이지 맵으로";
    mapBtn.addEventListener("click", () => {
      handlers.onBackToMap();
    });

    btnRow.append(quizBtn, mapBtn);
    doneBox.append(h2, p, btnRow);
    cardHost.appendChild(doneBox);
    cardLiveRegion.textContent = `Stage ${stage.stageNumber} 단어 숙지를 모두 완료했습니다.`;
  }

  /**
   * 대기열 맨 앞 카드를 화면에 렌더링하고 드래그/탭 스와이프를 연결합니다.
   * @returns {void}
   */
  function renderCurrentCard() {
    const item = queue[0];
    const percent = Math.round((knownIds.size / totalCount) * 100);
    progressText.textContent = `숙지 완료: ${knownIds.size} / ${totalCount}`;
    remainingText.textContent = `남은 카드: ${queue.length}장`;
    fill.style.width = `${percent}%`;

    cardHost.innerHTML = "";

    const card = document.createElement("div");
    card.className = "flashcard-card";
    if (isFlipped) {
      card.classList.add("flipped");
    }

    const leftStamp = document.createElement("div");
    leftStamp.className = "swipe-stamp left";
    leftStamp.textContent = "몰라요";

    const rightStamp = document.createElement("div");
    rightStamp.className = "swipe-stamp right";
    rightStamp.textContent = "외웠어요";

    // 앞면 (영어)
    const front = document.createElement("div");
    front.className = "flashcard-face flashcard-front";

    const frontTop = document.createElement("div");
    frontTop.className = "flashcard-face-top";

    const typeBadge = document.createElement("span");
    typeBadge.className =
      item.itemType === "idiom" ? "badge badge-idiom" : "badge badge-word";
    typeBadge.textContent = item.itemType === "idiom" ? "관용구" : "단어";

    const speakBtn = document.createElement("button");
    speakBtn.type = "button";
    speakBtn.className = "btn btn-secondary";
    speakBtn.textContent = "🔊 발음 듣기";
    speakBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    speakBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      playPronunciation(item.english);
    });

    frontTop.append(typeBadge, speakBtn);

    const frontMain = document.createElement("div");
    frontMain.className = "flashcard-main";

    const englishEl = document.createElement("h2");
    englishEl.className = "flashcard-english";
    englishEl.textContent = item.english;
    frontMain.appendChild(englishEl);

    if (item.phonetic) {
      const phoneticEl = document.createElement("div");
      phoneticEl.className = "flashcard-phonetic";
      phoneticEl.textContent = item.phonetic;
      frontMain.appendChild(phoneticEl);
    }

    const tapHint = document.createElement("div");
    tapHint.className = "shortcut-hint";
    tapHint.textContent = "카드를 클릭하거나 Space 키를 누르면 뜻이 보입니다";

    front.append(frontTop, frontMain, tapHint);

    // 뒷면 (한국어 뜻 + 예문)
    const back = document.createElement("div");
    back.className = "flashcard-face flashcard-back";

    const backTop = document.createElement("div");
    backTop.className = "flashcard-face-top";

    const backWordLabel = document.createElement("strong");
    backWordLabel.textContent = item.english;

    const backSpeakBtn = document.createElement("button");
    backSpeakBtn.type = "button";
    backSpeakBtn.className = "btn btn-secondary";
    backSpeakBtn.textContent = item.exampleEn ? "🔊 예문 듣기" : "🔊 단어 듣기";
    backSpeakBtn.addEventListener("pointerdown", (e) => e.stopPropagation());
    backSpeakBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      playPronunciation(item.exampleEn || item.english);
    });

    backTop.append(backWordLabel, backSpeakBtn);

    const backMain = document.createElement("div");
    backMain.className = "flashcard-main";

    const koreanEl = document.createElement("h2");
    koreanEl.className = "flashcard-korean";
    koreanEl.textContent = item.korean;
    backMain.appendChild(koreanEl);

    if (item.exampleEn) {
      const exBox = document.createElement("div");
      exBox.className = "flashcard-example";

      const exEn = document.createElement("div");
      exEn.textContent = item.exampleEn;
      exBox.appendChild(exEn);

      if (item.exampleKo) {
        const exKo = document.createElement("div");
        exKo.className = "flashcard-example-ko";
        exKo.textContent = item.exampleKo;
        exBox.appendChild(exKo);
      }

      backMain.appendChild(exBox);
    }

    const backFooter = document.createElement("div");
    backFooter.className = "shortcut-hint";
    backFooter.textContent = "왼쪽 스와이프: 몰라요 · 오른쪽 스와이프: 외웠어요";

    back.append(backTop, backMain, backFooter);
    card.append(leftStamp, rightStamp, front, back);

    // 포인터 드래그 스와이프 + 클릭 플립 처리
    let startX = 0;
    let currentDx = 0;
    let isPointerDown = false;
    let activePointerId = null;

    card.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 && e.pointerType === "mouse") {
        return;
      }
      isPointerDown = true;
      activePointerId = e.pointerId;
      startX = e.clientX;
      currentDx = 0;
      card.classList.add("dragging");
      if (typeof card.setPointerCapture === "function") {
        try {
          card.setPointerCapture(e.pointerId);
        } catch {
          // 일부 합성 테스트 이벤트에서는 setPointerCapture가 지원되지 않을 수 있음
        }
      }
    });

    card.addEventListener("pointermove", (e) => {
      if (!isPointerDown || e.pointerId !== activePointerId) {
        return;
      }
      currentDx = e.clientX - startX;
      const rotateDeg = Math.max(-14, Math.min(14, currentDx * 0.05));
      const baseTransform = isFlipped ? "rotateY(180deg) " : "";
      card.style.transform = `translateX(${currentDx}px) rotate(${rotateDeg}deg) ${baseTransform}`;

      const ratio = Math.min(1, Math.abs(currentDx) / 85);
      if (currentDx < -12) {
        leftStamp.style.opacity = String(ratio);
        rightStamp.style.opacity = "0";
      } else if (currentDx > 12 && hasCheckedMeaning) {
        rightStamp.style.opacity = String(ratio);
        leftStamp.style.opacity = "0";
      } else {
        leftStamp.style.opacity = "0";
        rightStamp.style.opacity = "0";
      }
    });

    const endDrag = (e) => {
      if (!isPointerDown || e.pointerId !== activePointerId) {
        return;
      }
      isPointerDown = false;
      activePointerId = null;
      card.classList.remove("dragging");
      card.style.transform = "";
      leftStamp.style.opacity = "0";
      rightStamp.style.opacity = "0";

      if (currentDx <= -85) {
        startDecision(false);
      } else if (currentDx >= 85) {
        startDecision(true);
      } else if (Math.abs(currentDx) < 10) {
        toggleFlip();
      }
    };

    card.addEventListener("pointerup", endDrag);
    card.addEventListener("pointercancel", endDrag);

    cardHost.appendChild(card);
    cardLiveRegion.textContent = `남은 카드 ${queue.length}장 중 현재 단어: ${item.english}`;
  }

  saveRetryBtn.addEventListener("click", () => {
    if (isProcessingDecision) {
      return;
    }
    const action = pendingRetryAction;
    if (!action) {
      hideSaveError();
      return;
    }
    if (action.type === "complete") {
      void retryCompletion();
    } else {
      startDecision(action.known, true);
    }
  });

  unknownBtn.addEventListener("click", () => startDecision(false));
  knownBtn.addEventListener("click", () => startDecision(true));
  flipBtn.addEventListener("click", () => toggleFlip());

  /**
   * 키보드 단축키(Space, 좌우 화살표, A, E)를 처리합니다. 키를 꾹 누른 반복 이벤트는 무시합니다.
   * @param {KeyboardEvent} event - 키보드 이벤트
   * @returns {void}
   */
  function handleKeyDown(event) {
    if (isCompleted || event.repeat) {
      return;
    }
    const targetTag = event.target?.tagName?.toUpperCase() ?? "";
    if (targetTag === "INPUT" || targetTag === "TEXTAREA") {
      return;
    }

    if (event.code === "Space") {
      // 버튼/링크 등 포커스된 대화형 요소의 기본 Space 동작(클릭)을 가로채지 않습니다.
      const target = event.target;
      const isInteractive =
        target &&
        typeof target.closest === "function" &&
        target.closest(
          "button, a, input, textarea, select, [role='button'], [contenteditable='true']"
        );
      if (isInteractive) {
        return;
      }
      event.preventDefault();
      toggleFlip();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      startDecision(false);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      startDecision(true);
    } else if (event.key.toLowerCase() === "a" && queue.length > 0) {
      event.preventDefault();
      playPronunciation(queue[0].english);
    } else if (event.key.toLowerCase() === "e" && queue.length > 0) {
      event.preventDefault();
      // 뒷면 '예문 듣기' 버튼과 동일하게, 예문이 없는 단어는 단어 발음으로 폴백합니다.
      playPronunciation(queue[0].exampleEn || queue[0].english);
    }
  }

  window.addEventListener("keydown", handleKeyDown);

  renderCurrentCard();
  if (autoSpeak && queue.length > 0) {
    playPronunciation(queue[0].english);
  }

  return () => {
    window.removeEventListener("keydown", handleKeyDown);
    speechService.stop();
  };
}


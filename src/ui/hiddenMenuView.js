
import {
  MAX_CSV_BYTES,
  SAMPLE_DECK_ITEM_COUNT,
  importCsvBytes,
} from "../core/csvImporter.js";
import {
  changeHiddenPin,
  getPinLockoutStatus,
  getPinSecurityWarning,
  isCryptoAvailable,
  isPinConfigured,
  setupHiddenPin,
  verifyHiddenPin,
} from "../core/hiddenAuth.js";
import { resolveCumulativeAllowedWrongCount } from "../core/stageEngine.js";
import { validateAppSettings } from "../models/types.js";
import { MAX_BACKUP_JSON_BYTES } from "../storage/db.js";

const CSV_TEMPLATE_TEXT = [
  "day,type,english,korean,phonetic,example_en,example_ko",
  "1,word,achieve,성취하다; 이루다,[əˈtʃiːv],She worked hard to achieve her goal.,그녀는 목표를 성취하기 위해 열심히 노력했다.",
  "1,idiom,take care of,~을 돌보다,,Please take care of my dog.,내 강아지를 돌봐 주세요.",
].join("\n");

/**
 * @typedef {Object} HiddenMenuNotice
 * @property {"settings" | "csv" | "unlock" | "data"} section - 알림을 표시할 섹션
 * @property {"success" | "warning" | "error"} type - 배너 유형
 * @property {string} message - 요약 메시지
 * @property {string[]} [details] - 추가 세부 목록 (경고/오류 행)
 */

/**
 * 히든 메뉴 진입 전 PIN 최초 설정 또는 암호 확인 모달을 엽니다.
 * 접근성을 위해 모달 내부 포커스 트랩(Tab/Shift+Tab 순환)과 닫힘 시 포커스 복원을 지원합니다.
 * @param {HTMLElement} modalRoot - 모달을 마운트할 컨테이너
 * @param {import("../models/types.js").AppSettings} settings - 현재 앱 설정
 * @param {Object} handlers - 모달 콜백
 * @param {(updatedSettings: import("../models/types.js").AppSettings) => Promise<void>} handlers.onPinSetup - 최초 PIN 등록 완료 콜백
 * @param {() => void} handlers.onUnlock - PIN 인증 통과 콜백
 * @param {() => void} handlers.onCancel - 모달 닫기 콜백
 * @returns {() => void} 모달 정리 함수
 */
export function openHiddenAuthModal(modalRoot, settings, handlers) {
  if (!(modalRoot instanceof HTMLElement)) {
    throw new TypeError("modalRoot는 HTMLElement여야 합니다.");
  }

  let currentSettings = { ...settings };
  const configured = isPinConfigured(currentSettings);
  const cryptoOk = isCryptoAvailable();
  const securityWarning = getPinSecurityWarning();
  const previouslyFocused =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

  modalRoot.innerHTML = "";

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-labelledby", "pin-modal-title");

  const dialog = document.createElement("div");
  dialog.className = "modal-dialog";

  const title = document.createElement("h2");
  title.id = "pin-modal-title";
  title.textContent = configured
    ? "부모님 히든 메뉴 잠금 해제"
    : "히든 메뉴 최초 암호 설정";

  const desc = document.createElement("p");
  desc.style.margin = "0";
  desc.style.fontSize = "13px";
  desc.style.color = "var(--text-secondary)";
  desc.textContent = configured
    ? "1차 퀴즈 해금 조건, 통과 기준, CSV 단어장 관리를 위해 암호를 입력해 주세요."
    : "부모님만 들어올 수 있도록 6~32자 암호를 먼저 등록하세요. 암호는 브라우저에 PBKDF2 단방향 해시로만 저장됩니다.";

  const warningBox = document.createElement("div");
  warningBox.id = "pin-insecure-warning";
  warningBox.className = "warning-banner";
  if (securityWarning) {
    warningBox.textContent = securityWarning;
    warningBox.hidden = false;
  } else {
    warningBox.hidden = true;
  }

  const errorBox = document.createElement("div");
  errorBox.id = "pin-modal-error";
  errorBox.className = "error-banner";
  errorBox.hidden = true;

  /**
   * 모달 오류를 표시합니다.
   * @param {string} msg - 오류 메시지
   * @returns {void}
   */
  function showModalError(msg) {
    errorBox.textContent = msg;
    errorBox.hidden = false;
  }

  /**
   * 모달과 키보드 리스너를 닫고 이전 포커스를 복원합니다.
   * @param {boolean} [restoreFocus] - 포커스 복원 여부
   * @returns {void}
   */
  function closeModal(restoreFocus = true) {
    window.removeEventListener("keydown", handleModalKeyDown);
    modalRoot.innerHTML = "";
    if (restoreFocus && previouslyFocused && previouslyFocused.isConnected) {
      previouslyFocused.focus();
    }
  }

  /**
   * 모달 내부 포커스 가능한 요소 목록을 조회합니다.
   * @returns {HTMLElement[]} 포커스 가능한 요소 배열
   */
  function getFocusableElements() {
    return Array.from(
      dialog.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
      )
    );
  }

  /**
   * Escape 닫기 및 Tab 포커스 트랩을 처리합니다.
   * @param {KeyboardEvent} e - 키보드 이벤트
   * @returns {void}
   */
  function handleModalKeyDown(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      closeModal(true);
      handlers.onCancel();
      return;
    }

    if (e.key === "Tab") {
      const focusables = getFocusableElements();
      if (focusables.length === 0) {
        e.preventDefault();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;

      if (e.shiftKey) {
        if (active === first || !dialog.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialog.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) {
      closeModal(true);
      handlers.onCancel();
    }
  });

  window.addEventListener("keydown", handleModalKeyDown);

  if (!cryptoOk) {
    showModalError(
      "이 브라우저 환경에서는 암호 인증에 필요한 난수 생성기(crypto.getRandomValues)를 사용할 수 없습니다."
    );
    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "btn btn-secondary";
    closeBtn.textContent = "닫기";
    closeBtn.addEventListener("click", () => {
      closeModal(true);
      handlers.onCancel();
    });
    dialog.append(title, desc, errorBox, closeBtn);
    backdrop.appendChild(dialog);
    modalRoot.appendChild(backdrop);
    closeBtn.focus();
    return () => closeModal(false);
  }

  const form = document.createElement("form");
  form.id = configured ? "pin-verify-form" : "pin-setup-form";
  form.className = "quiz-form";
  form.noValidate = true;

  const pinInput = document.createElement("input");
  pinInput.type = "password";
  pinInput.id = "pin-primary-input";
  pinInput.className = "field-input";
  pinInput.name = "hidden-pin";
  pinInput.placeholder = configured
    ? "등록한 암호 입력"
    : "새 암호 입력 (6~32자)";
  pinInput.setAttribute(
    "aria-label",
    configured ? "등록한 암호" : "새 암호 (6~32자)"
  );
  pinInput.autocomplete = "off";

  /** @type {HTMLInputElement | null} */
  let confirmInput = null;
  if (!configured) {
    confirmInput = document.createElement("input");
    confirmInput.type = "password";
    confirmInput.id = "pin-confirm-input";
    confirmInput.className = "field-input";
    confirmInput.name = "hidden-pin-confirm";
    confirmInput.placeholder = "새 암호 다시 입력";
    confirmInput.setAttribute("aria-label", "새 암호 확인");
    confirmInput.autocomplete = "off";
  }

  const btnRow = document.createElement("div");
  btnRow.className = "quiz-button-row";

  const submitBtn = document.createElement("button");
  submitBtn.type = "submit";
  submitBtn.id = "pin-submit-btn";
  submitBtn.className = "btn btn-primary";
  submitBtn.style.flex = "1";
  submitBtn.textContent = configured ? "잠금 해제" : "암호 등록 후 열기";

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.id = "pin-cancel-btn";
  cancelBtn.className = "btn btn-secondary";
  cancelBtn.textContent = "취소";
  cancelBtn.addEventListener("click", () => {
    closeModal(true);
    handlers.onCancel();
  });

  btnRow.append(submitBtn, cancelBtn);
  form.append(pinInput);
  if (confirmInput) {
    form.append(confirmInput);
  }
  form.append(btnRow);

  let forgotHint = null;
  if (configured) {
    forgotHint = document.createElement("p");
    forgotHint.className = "shortcut-hint";
    forgotHint.style.textAlign = "left";
    forgotHint.textContent =
      "암호를 잊으신 경우, 브라우저 개발자 도구 → Application → IndexedDB → vocaquest_db → app_settings 항목을 삭제한 뒤 새로고침하면 재설정할 수 있습니다.";
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorBox.hidden = true;
    submitBtn.disabled = true;

    try {
      if (!configured) {
        const first = pinInput.value;
        const second = confirmInput ? confirmInput.value : "";
        if (first !== second) {
          showModalError("두 암호 입력값이 서로 일치하지 않습니다.");
          confirmInput?.focus();
          return;
        }
        const updatedSettings = await setupHiddenPin(currentSettings, first);
        currentSettings = updatedSettings;
        await handlers.onPinSetup(updatedSettings);
        closeModal(false);
        handlers.onUnlock();
      } else {
        const verification = await verifyHiddenPin(
          currentSettings,
          pinInput.value
        );
        if (verification.updatedSettings) {
          currentSettings = verification.updatedSettings;
          const persistFn = handlers.onSettingsUpdate ?? handlers.onPinSetup;
          if (typeof persistFn === "function") {
            await persistFn(verification.updatedSettings);
          }
        }
        if (!verification.verified) {
          showModalError(verification.reason);
          pinInput.value = "";
          pinInput.focus();
          return;
        }
        closeModal(false);
        handlers.onUnlock();
      }
    } catch (error) {
      console.error("[HiddenAuth Modal Error]", error);
      showModalError(error.message);
    } finally {
      submitBtn.disabled = false;
    }
  });

  if (configured) {
    const initialLock = getPinLockoutStatus(currentSettings);
    if (initialLock.locked) {
      const sec = Math.max(1, Math.ceil(initialLock.remainingMs / 1000));
      showModalError(
        `암호 입력 오류 횟수를 초과해 잠겼습니다. ${sec}초 후 다시 시도해 주세요.`
      );
    }
  }

  dialog.append(title, desc, warningBox, errorBox, form);
  if (forgotHint) {
    dialog.appendChild(forgotHint);
  }
  backdrop.appendChild(dialog);
  modalRoot.appendChild(backdrop);

  pinInput.focus();
  return () => closeModal(false);
}

/**
 * 텍스트 콘텐츠를 브라우저 파일 다운로드로 저장합니다.
 * @param {string} filename - 저장할 파일명
 * @param {string} content - 파일 내용
 * @param {string} mimeType - MIME 타입
 * @returns {void}
 */
function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * 부모님 전용 히든 메뉴 관리 화면을 렌더링합니다.
 * @param {HTMLElement} container - 렌더링 대상 컨테이너
 * @param {Object} state - 현재 앱 상태
 * @param {import("../models/types.js").AppSettings} state.settings - 현재 앱 설정
 * @param {import("../models/types.js").StageRecord[]} state.stages - 전체 스테이지 배열
 * @param {import("../core/speechService.js").SpeechService} state.speechService - TTS 서비스
 * @param {HiddenMenuNotice | null} [state.initialNotice] - 재렌더링 직후 표시할 초기 알림
 * @param {Object} handlers - 액션 콜백
 * @param {(newSettings: import("../models/types.js").AppSettings) => Promise<void>} handlers.onSaveSettings - 설정 저장 콜백
 * @param {(items: import("../models/types.js").VocabularyItem[], stages: import("../models/types.js").StageRecord[], mode: "merge_by_day" | "replace_all", meta: { encoding: string, warnings: string[] }) => Promise<{ totalItems: number, totalStages: number }>} handlers.onImportCsv - CSV 적재 콜백
 * @param {(stageNumber: number) => Promise<void>} handlers.onUnlockStage - 스테이지 수동 해금 콜백
 * @param {() => Promise<string>} handlers.onExportBackup - 백업 JSON 생성 콜백
 * @param {(jsonText: string) => Promise<{ itemCount: number, stageCount: number, progressCount: number }>} handlers.onRestoreBackup - 백업 JSON 복원 콜백
 * @param {() => Promise<void>} handlers.onResetSample - 샘플 단어장으로 재설정 콜백
 * @param {() => Promise<void>} handlers.onClearAll - 전체 데이터 초기화 콜백
 * @param {() => void} handlers.onBackToMap - 스테이지 맵 복귀 콜백
 * @returns {() => void} 뷰 정리 함수
 */
export function renderHiddenMenuView(container, state, handlers) {
  if (!(container instanceof HTMLElement)) {
    throw new TypeError("container는 HTMLElement여야 합니다.");
  }

  let currentSettings = { ...state.settings };
  const {
    stages,
    speechService,
    initialNotice = null,
    existingDayNumbers = [],
    progressCountByDay = {},
    totalProgressCount,
    totalItemCount,
  } = state;
  /** @type {Set<number>} */
  const existingDayNumberSet = new Set(
    Array.isArray(existingDayNumbers) ? existingDayNumbers : []
  );
  /** @type {Record<number, number>} */
  const progressByDay =
    progressCountByDay && typeof progressCountByDay === "object"
      ? progressCountByDay
      : {};
  const currentProgressTotal = Number.isInteger(totalProgressCount)
    ? totalProgressCount
    : Object.values(progressByDay).reduce(
        (sum, count) => sum + (Number(count) || 0),
        0
      );
  const currentItemTotal = Number.isInteger(totalItemCount)
    ? totalItemCount
    : stages.reduce((sum, s) => sum + (s.itemIds?.length ?? 0), 0);
  const currentStageTotal = stages.length;
  let isMounted = true;

  container.innerHTML = "";

  const stack = document.createElement("div");
  stack.className = "hidden-menu-stack";

  // 상단 바
  const topCard = document.createElement("section");
  topCard.className = "card view-topbar";

  const backBtn = document.createElement("button");
  backBtn.type = "button";
  backBtn.id = "hidden-back-btn";
  backBtn.className = "btn btn-secondary";
  backBtn.textContent = "← 게임 화면으로 돌아가기";
  backBtn.addEventListener("click", () => {
    speechService.stop();
    handlers.onBackToMap();
  });

  const heading = document.createElement("strong");
  heading.textContent = "🔒 부모님 전용 히든 메뉴";

  topCard.append(backBtn, heading);
  stack.appendChild(topCard);

  // 1. 퀴즈 해금 조건 · 통과 기준 · 방향 · TTS 설정
  const settingsCard = document.createElement("section");
  settingsCard.className = "card hidden-section";

  const settingsTitle = document.createElement("h2");
  settingsTitle.textContent = "1. 학습 · 퀴즈 규칙 설정";

  const settingsStatus = document.createElement("div");
  settingsStatus.id = "hidden-settings-status";
  settingsStatus.hidden = true;

  const settingsForm = document.createElement("form");
  settingsForm.id = "hidden-settings-form";
  settingsForm.className = "hidden-section";
  settingsForm.noValidate = true;

  const unlockToggleLabel = document.createElement("label");
  unlockToggleLabel.className = "toggle-row";
  const unlockCheckbox = document.createElement("input");
  unlockCheckbox.type = "checkbox";
  unlockCheckbox.id = "setting-require-flashcard";
  unlockCheckbox.checked = currentSettings.requireFlashcardBeforeQuiz;
  const unlockToggleText = document.createElement("span");
  unlockToggleText.textContent =
    "1차 퀴즈 해금 조건: 플래시카드 10개 숙지 완료 필수 (해제 시 바로 1차 퀴즈 가능)";
  unlockToggleLabel.append(unlockCheckbox, unlockToggleText);

  const formGrid = document.createElement("div");
  formGrid.className = "form-grid";

  const firstPassField = createNumberField(
    "setting-first-pass",
    "1차 퀴즈 통과 기준 (%)",
    currentSettings.firstQuizPassPercent,
    1,
    100,
    1
  );
  const cumAllowedWrongField = createNumberField(
    "setting-cum-allowed-wrong",
    "누적 퀴즈 허용 오답 수 (문제)",
    resolveCumulativeAllowedWrongCount(
      currentSettings,
      currentSettings.cumulativeQuestionCount
    ),
    0,
    50,
    1
  );
  const cumCountField = createNumberField(
    "setting-cum-count",
    "누적 퀴즈 출제 문항 수",
    currentSettings.cumulativeQuestionCount,
    1,
    50,
    1
  );
  const weightField = createNumberField(
    "setting-weight-mult",
    "오답 가중치 배수 (0~10)",
    currentSettings.wrongWeightMultiplier,
    0,
    10,
    0.5
  );
  const selfApproveField = createNumberField(
    "setting-self-approve-limit",
    "유사 뜻 인정 횟수 (0=끄기, 퀴즈당)",
    currentSettings.selfApproveLimitPerQuiz,
    0,
    10,
    1
  );

  const directionGroup = document.createElement("div");
  directionGroup.className = "field-group";
  const directionLabel = document.createElement("label");
  directionLabel.setAttribute("for", "setting-quiz-direction");
  directionLabel.textContent = "퀴즈 출제 방향";
  const directionSelect = document.createElement("select");
  directionSelect.id = "setting-quiz-direction";
  directionSelect.className = "field-select";
  const dirOptions = [
    { value: "mixed", label: "한↔영 혼합 (추천)" },
    { value: "ko_to_en", label: "한글 뜻 → 영단어 타이핑만" },
    { value: "en_to_ko", label: "영단어 → 한글 뜻 타이핑만" },
  ];
  for (const opt of dirOptions) {
    const optionEl = document.createElement("option");
    optionEl.value = opt.value;
    optionEl.textContent = opt.label;
    if (opt.value === currentSettings.quizDirection) {
      optionEl.selected = true;
    }
    directionSelect.appendChild(optionEl);
  }
  directionGroup.append(directionLabel, directionSelect);

  const ttsField = createNumberField(
    "setting-tts-rate",
    "영어 발음(TTS) 속도 (0.5~1.5)",
    currentSettings.ttsRate,
    0.5,
    1.5,
    0.05
  );

  const graduationIntervalField = createNumberField(
    "setting-srs-graduation-interval",
    "졸업 간격 기준 (일)",
    currentSettings.srsGraduationIntervalDays ?? 35,
    7,
    90,
    1
  );
  const graduationStreakField = createNumberField(
    "setting-srs-graduation-streak",
    "졸업 연속 정답 수",
    currentSettings.srsGraduationStreak ?? 3,
    1,
    10,
    1
  );
  const maintenanceIntervalField = createNumberField(
    "setting-srs-maintenance-interval",
    "졸업 후 유지 복습 간격 (일)",
    currentSettings.srsMaintenanceIntervalDays ?? 60,
    14,
    180,
    1
  );
  const wrongRetryField = createNumberField(
    "setting-wrong-retry-days",
    "틀린 단어 재출제까지 (일)",
    currentSettings.wrongRetryIntervalDays ?? 1,
    0,
    7,
    1
  );

  const flashcardModeGroup = document.createElement("div");
  flashcardModeGroup.className = "field-group";
  const flashcardModeLabel = document.createElement("label");
  flashcardModeLabel.setAttribute("for", "setting-flashcard-record-mode");
  flashcardModeLabel.textContent = "플래시카드 기록 방식";
  const flashcardModeSelect = document.createElement("select");
  flashcardModeSelect.id = "setting-flashcard-record-mode";
  flashcardModeSelect.className = "field-select";
  const flashcardModeOptions = [
    { value: "exposure", label: "노출로만 기록" },
    { value: "grade", label: "정답·오답으로 기록" },
    { value: "off", label: "기록 안 함" },
  ];
  for (const opt of flashcardModeOptions) {
    const optionEl = document.createElement("option");
    optionEl.value = opt.value;
    optionEl.textContent = opt.label;
    if (opt.value === (currentSettings.flashcardRecordMode ?? "exposure")) {
      optionEl.selected = true;
    }
    flashcardModeSelect.appendChild(optionEl);
  }
  flashcardModeGroup.append(flashcardModeLabel, flashcardModeSelect);

  formGrid.append(
    firstPassField.group,
    cumCountField.group,
    cumAllowedWrongField.group,
    weightField.group,
    selfApproveField.group,
    directionGroup,
    ttsField.group,
    graduationIntervalField.group,
    graduationStreakField.group,
    maintenanceIntervalField.group,
    wrongRetryField.group,
    flashcardModeGroup
  );

  const settingsActions = document.createElement("div");
  settingsActions.className = "quiz-button-row";

  const saveSettingsBtn = document.createElement("button");
  saveSettingsBtn.type = "submit";
  saveSettingsBtn.id = "hidden-save-settings-btn";
  saveSettingsBtn.className = "btn btn-primary";
  saveSettingsBtn.textContent = "규칙 설정 저장";

  const ttsTestBtn = document.createElement("button");
  ttsTestBtn.type = "button";
  ttsTestBtn.className = "btn btn-secondary";
  ttsTestBtn.textContent = "🔊 설정 속도로 발음 테스트";
  ttsTestBtn.addEventListener("click", () => {
    const rate = Number.parseFloat(ttsField.input.value);
    try {
      const res = speechService.speak("Practice makes perfect.", {
        rate: Number.isNaN(rate) ? currentSettings.ttsRate : rate,
        onError: (msg) => setStatusBox(settingsStatus, "error", msg),
      });
      if (!res.ok) {
        setStatusBox(settingsStatus, "warning", res.message);
      }
    } catch (err) {
      setStatusBox(settingsStatus, "error", err.message);
    }
  });

  settingsActions.append(saveSettingsBtn, ttsTestBtn);
  settingsForm.append(unlockToggleLabel, formGrid, settingsActions);

  settingsForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    saveSettingsBtn.disabled = true;
    settingsStatus.hidden = true;

    try {
      const cumQuestionCountValue = Number.parseInt(
        cumCountField.input.value,
        10
      );
      const cumAllowedWrongValue = Number.parseInt(
        cumAllowedWrongField.input.value,
        10
      );
      // 구 백업·구 코드와의 호환을 위해 정답률 필드도 허용 오답 수에서 맞춰 함께 저장합니다.
      const cumPassPercentValue =
        Number.isInteger(cumQuestionCountValue) &&
        cumQuestionCountValue > 0 &&
        Number.isInteger(cumAllowedWrongValue)
          ? Math.min(
              100,
              Math.max(
                1,
                Math.round(
                  ((cumQuestionCountValue - cumAllowedWrongValue) /
                    cumQuestionCountValue) *
                    100
                )
              )
            )
          : currentSettings.cumulativeQuizPassPercent;

      const candidate = validateAppSettings({
        ...currentSettings,
        requireFlashcardBeforeQuiz: unlockCheckbox.checked,
        firstQuizPassPercent: Number.parseInt(firstPassField.input.value, 10),
        cumulativeQuizPassPercent: cumPassPercentValue,
        cumulativeAllowedWrongCount: cumAllowedWrongValue,
        cumulativeQuestionCount: cumQuestionCountValue,
        wrongWeightMultiplier: Number.parseFloat(weightField.input.value),
        selfApproveLimitPerQuiz: Number.parseInt(
          selfApproveField.input.value,
          10
        ),
        quizDirection: directionSelect.value,
        ttsRate: Number.parseFloat(ttsField.input.value),
        srsGraduationIntervalDays: Number.parseInt(
          graduationIntervalField.input.value,
          10
        ),
        srsGraduationStreak: Number.parseInt(
          graduationStreakField.input.value,
          10
        ),
        srsMaintenanceIntervalDays: Number.parseInt(
          maintenanceIntervalField.input.value,
          10
        ),
        wrongRetryIntervalDays: Number.parseInt(
          wrongRetryField.input.value,
          10
        ),
        flashcardRecordMode: flashcardModeSelect.value,
      });

      await handlers.onSaveSettings(candidate);
      currentSettings = candidate;
      if (isMounted) {
        setStatusBox(
          settingsStatus,
          "success",
          "설정이 저장되었습니다. 게임 화면에 즉시 반영됩니다."
        );
      }
    } catch (error) {
      console.error("[Save Hidden Settings Error]", error);
      if (isMounted) {
        setStatusBox(settingsStatus, "error", `설정 저장 실패: ${error.message}`);
      }
    } finally {
      if (isMounted) {
        saveSettingsBtn.disabled = false;
      }
    }
  });

  settingsCard.append(settingsTitle, settingsStatus, settingsForm);
  stack.appendChild(settingsCard);

  // 2. CSV 단어장 가져오기
  const csvCard = document.createElement("section");
  csvCard.className = "card hidden-section";

  const csvTitle = document.createElement("h2");
  csvTitle.textContent = "2. 단어장 CSV 가져오기 (능률VOCA 등 개인 학습용)";

  const csvHelp = document.createElement("p");
  csvHelp.style.margin = "0";
  csvHelp.style.fontSize = "13px";
  csvHelp.style.color = "var(--text-secondary)";
  csvHelp.textContent =
    "필수 컬럼: day, type(word 또는 idiom), english, korean / 선택 컬럼: phonetic, example_en, example_ko (UTF-8 권장, 엑셀 EUC-KR 지원)";

  const csvModeGroup = document.createElement("div");
  csvModeGroup.className = "field-group";
  const csvModeLabel = document.createElement("label");
  csvModeLabel.setAttribute("for", "csv-import-mode");
  csvModeLabel.textContent = "가져오기 방식";
  const csvModeSelect = document.createElement("select");
  csvModeSelect.id = "csv-import-mode";
  csvModeSelect.className = "field-select";

  const mergeOpt = document.createElement("option");
  mergeOpt.value = "merge_by_day";
  mergeOpt.textContent =
    "Day별 추가/업데이트 (기존 다른 Day 진도 유지 - 권장)";
  const replaceOpt = document.createElement("option");
  replaceOpt.value = "replace_all";
  replaceOpt.textContent = "전체 교체 (기존 단어·진도 모두 삭제 후 교체)";
  csvModeSelect.append(mergeOpt, replaceOpt);
  csvModeGroup.append(csvModeLabel, csvModeSelect);

  const csvControls = document.createElement("div");
  csvControls.className = "quiz-button-row";

  const csvFileInput = document.createElement("input");
  csvFileInput.type = "file";
  csvFileInput.id = "hidden-csv-file-input";
  csvFileInput.accept = ".csv,text/csv";
  csvFileInput.className = "field-input";
  csvFileInput.style.flex = "1";
  csvFileInput.setAttribute("aria-label", "CSV 파일 선택");

  const downloadTemplateBtn = document.createElement("button");
  downloadTemplateBtn.type = "button";
  downloadTemplateBtn.id = "hidden-csv-template-btn";
  downloadTemplateBtn.className = "btn btn-secondary";
  downloadTemplateBtn.textContent = "CSV 양식 다운로드";
  downloadTemplateBtn.addEventListener("click", () => {
    triggerDownload(
      "vocaquest_template.csv",
      `\uFEFF${CSV_TEMPLATE_TEXT}`,
      "text/csv;charset=utf-8"
    );
  });

  csvControls.append(csvFileInput, downloadTemplateBtn);

  const csvReportBox = document.createElement("div");
  csvReportBox.id = "hidden-csv-report";
  csvReportBox.hidden = true;

  const csvConfirmSlot = document.createElement("div");
  csvConfirmSlot.id = "hidden-csv-confirm-slot";
  csvConfirmSlot.hidden = true;

  csvFileInput.addEventListener("change", async () => {
    const file = csvFileInput.files?.[0];
    if (!file) {
      return;
    }

    csvReportBox.hidden = true;
    csvReportBox.innerHTML = "";

    try {
      if (file.size > MAX_CSV_BYTES) {
        setStatusBox(
          csvReportBox,
          "error",
          `CSV 파일 크기(${file.size}바이트)가 허용 상한(${MAX_CSV_BYTES}바이트)을 초과해 적재를 중단했습니다.`
        );
        return;
      }
      const buffer = await file.arrayBuffer();
      const report = importCsvBytes(buffer);

      if (report.errors.length > 0) {
        setStatusBox(
          csvReportBox,
          "error",
          `CSV 오류 ${report.errors.length}건으로 적재를 중단했습니다 (기존 데이터 유지됨):`,
          report.errors.slice(0, 15).map((e) => `${e.lineNumber}행: ${e.reason}`)
        );
        return;
      }

      const mode =
        csvModeSelect.value === "replace_all" ? "replace_all" : "merge_by_day";

      const doImport = async () => {
        try {
          const saved = await handlers.onImportCsv(
            report.items,
            report.stages,
            mode,
            { encoding: report.encoding, warnings: report.warnings }
          );

          if (!isMounted) {
            return;
          }

          const importedDayLabels = Array.from(
            new Set(report.items.map((item) => item.dayNumber))
          )
            .sort((a, b) => a - b)
            .map((dayNumber) => `Day #${dayNumber}`)
            .join(", ");
          setStatusBox(
            csvReportBox,
            report.warnings.length > 0 ? "warning" : "success",
            `가져오기 성공! (${report.encoding.toUpperCase()} 인코딩 · 가져온 ${importedDayLabels} · 이번 파일 ${report.items.length}개 항목 → 현재 전체 ${saved.totalItems}개 단어, ${saved.totalStages}개 스테이지)`,
            report.warnings
          );
        } catch (error) {
          console.error("[CSV Import UI Error]", error);
          if (isMounted) {
            setStatusBox(
              csvReportBox,
              "error",
              `CSV 파일 처리 중 오류가 발생했습니다: ${error.message}`
            );
          }
        }
      };

      // 전체 교체는 기존 데이터를 모두 삭제하므로 실행 전 공통 확인창으로 건수를 미리 확인합니다.
      const importedDays = Array.from(
        new Set(report.items.map((item) => item.dayNumber))
      ).sort((a, b) => a - b);
      if (mode === "replace_all") {
        const importedDaysText = importedDays.map((d) => `Day #${d}`).join(", ");
        showPreviewConfirm(csvConfirmSlot, {
          promptText:
            "전체 교체를 실행하면 기존 단어·스테이지·학습 진도가 모두 삭제됩니다. 계속할까요?",
          previewLines: [
            `현재 데이터 (삭제 예정): 단어 ${currentItemTotal}개 · 스테이지 ${currentStageTotal}개 · 진도 ${currentProgressTotal}건`,
            `새로 가져올 데이터 (${importedDaysText}): 단어 ${report.items.length}개 · 스테이지 ${report.stages.length}개`,
          ],
          onConfirm: doImport,
        });
        return;
      }

      // 이미 등록된 Day를 다시 가져오면 파일에 없는 단어의 진도가 삭제될 수 있어 먼저 확인합니다.
      const overlapDays = importedDays.filter((dayNumber) =>
        existingDayNumberSet.has(dayNumber)
      );
      if (overlapDays.length === 0) {
        await doImport();
      } else {
        const overlapProgress = overlapDays.reduce(
          (sum, dayNumber) => sum + (Number(progressByDay[dayNumber]) || 0),
          0
        );
        showPreviewConfirm(csvConfirmSlot, {
          promptText: `Day #${overlapDays.join(", #")}은(는) 이미 등록돼 있습니다. 다시 가져오면 동일한 단어의 진도 ${overlapProgress}건은 유지되지만, 파일에 없는 단어의 진도는 삭제되고 스테이지 구성이 바뀐 Day는 클리어 상태가 초기화될 수 있습니다. 계속할까요?`,
          previewLines: [
            `현재 데이터: 단어 ${currentItemTotal}개 · 스테이지 ${currentStageTotal}개 · 진도 ${currentProgressTotal}건`,
            `가져올 파일: 단어 ${report.items.length}개 · 스테이지 ${report.stages.length}개`,
          ],
          onConfirm: doImport,
        });
      }
    } catch (error) {
      console.error("[CSV Import UI Error]", error);
      if (isMounted) {
        setStatusBox(
          csvReportBox,
          "error",
          `CSV 파일 처리 중 오류가 발생했습니다: ${error.message}`
        );
      }
    } finally {
      csvFileInput.value = "";
    }
  });

  csvCard.append(
    csvTitle,
    csvHelp,
    csvModeGroup,
    csvControls,
    csvReportBox,
    csvConfirmSlot
  );
  stack.appendChild(csvCard);

  // 3. 스테이지 수동 해금
  const unlockStageCard = document.createElement("section");
  unlockStageCard.className = "card hidden-section";

  const unlockStageTitle = document.createElement("h2");
  unlockStageTitle.textContent = "3. 스테이지 수동 해금";

  const unlockStageStatus = document.createElement("div");
  unlockStageStatus.id = "hidden-unlock-status";
  unlockStageStatus.hidden = true;

  if (stages.length === 0) {
    const noStageMsg = document.createElement("p");
    noStageMsg.style.margin = "0";
    noStageMsg.style.fontSize = "13px";
    noStageMsg.style.color = "var(--text-secondary)";
    noStageMsg.textContent = "등록된 스테이지가 없습니다.";
    unlockStageCard.append(unlockStageTitle, unlockStageStatus, noStageMsg);
  } else {
    const row = document.createElement("div");
    row.className = "quiz-button-row";

    const stageSelect = document.createElement("select");
    stageSelect.id = "hidden-stage-select";
    stageSelect.className = "field-select";
    stageSelect.style.flex = "1";

    for (const st of stages) {
      const opt = document.createElement("option");
      opt.value = String(st.stageNumber);
      const stateLabel = st.isCleared
        ? "클리어"
        : st.isUnlocked
          ? "해금됨"
          : "잠김";
      opt.textContent = `Stage ${st.stageNumber} (Day #${st.dayNumber}) — ${stateLabel}`;
      stageSelect.appendChild(opt);
    }

    const unlockStageBtn = document.createElement("button");
    unlockStageBtn.type = "button";
    unlockStageBtn.id = "hidden-unlock-stage-btn";
    unlockStageBtn.className = "btn btn-secondary";
    unlockStageBtn.textContent = "선택 스테이지 해금";
    unlockStageBtn.addEventListener("click", async () => {
      unlockStageBtn.disabled = true;
      try {
        const targetNum = Number.parseInt(stageSelect.value, 10);
        await handlers.onUnlockStage(targetNum);
        if (isMounted) {
          setStatusBox(
            unlockStageStatus,
            "success",
            `Stage ${targetNum}을(를) 해금했습니다.`
          );
        }
      } catch (error) {
        console.error("[Manual Unlock Error]", error);
        if (isMounted) {
          setStatusBox(unlockStageStatus, "error", error.message);
        }
      } finally {
        if (isMounted) {
          unlockStageBtn.disabled = false;
        }
      }
    });

    row.append(stageSelect, unlockStageBtn);
    unlockStageCard.append(unlockStageTitle, unlockStageStatus, row);
  }
  stack.appendChild(unlockStageCard);

  // 4. 백업/복원 · 암호 변경 · 초기화
  const dataCard = document.createElement("section");
  dataCard.className = "card hidden-section danger-zone";

  const dataTitle = document.createElement("h2");
  dataTitle.textContent = "4. 데이터 백업 · 복원 · 암호 변경";

  const dataStatus = document.createElement("div");
  dataStatus.id = "hidden-data-status";
  dataStatus.hidden = true;

  const backupRow = document.createElement("div");
  backupRow.className = "quiz-button-row";

  const restoreConfirmSlot = document.createElement("div");
  restoreConfirmSlot.id = "hidden-restore-confirm-slot";
  restoreConfirmSlot.hidden = true;

  const exportBtn = document.createElement("button");
  exportBtn.type = "button";
  exportBtn.id = "hidden-export-json-btn";
  exportBtn.className = "btn btn-secondary";
  exportBtn.textContent = "JSON 전체 백업 다운로드";
  exportBtn.addEventListener("click", async () => {
    exportBtn.disabled = true;
    try {
      const jsonText = await handlers.onExportBackup();
      const dateStr = new Date().toISOString().slice(0, 10);
      triggerDownload(
        `vocaquest-backup-${dateStr}.json`,
        jsonText,
        "application/json;charset=utf-8"
      );
      if (isMounted) {
        /** @type {number | null} */
        let exportProgressCount = null;
        try {
          const parsedBackup = JSON.parse(jsonText);
          if (Array.isArray(parsedBackup.wordProgress)) {
            exportProgressCount = parsedBackup.wordProgress.length;
          }
        } catch {
          // 파싱할 수 없는 백업 문자열은 기존 성공 메시지를 유지합니다.
        }
        if (exportProgressCount === 0) {
          setStatusBox(
            dataStatus,
            "warning",
            "진도 기록이 0건입니다. 단어와 스테이지 상태만 백업됐으니, 이 파일로 복원하면 기존 진도가 삭제됩니다."
          );
        } else {
          setStatusBox(
            dataStatus,
            "success",
            "전체 단어와 학습 진도를 JSON 파일로 내보냈습니다."
          );
        }
      }
    } catch (error) {
      console.error("[Export Backup Error]", error);
      if (isMounted) {
        setStatusBox(dataStatus, "error", `백업 실패: ${error.message}`);
      }
    } finally {
      if (isMounted) {
        exportBtn.disabled = false;
      }
    }
  });

  const restoreBtn = document.createElement("button");
  restoreBtn.type = "button";
  restoreBtn.id = "hidden-restore-json-btn";
  restoreBtn.className = "btn btn-secondary";
  restoreBtn.textContent = "JSON 백업에서 복원";
  const restoreInput = document.createElement("input");
  restoreInput.type = "file";
  restoreInput.id = "hidden-restore-json-input";
  restoreInput.accept = ".json,application/json";
  restoreInput.hidden = true;
  restoreBtn.addEventListener("click", () => {
    restoreInput.click();
  });

  restoreInput.addEventListener("change", async () => {
    const file = restoreInput.files?.[0];
    if (!file) {
      return;
    }
    try {
      if (file.size > MAX_BACKUP_JSON_BYTES) {
        setStatusBox(
          dataStatus,
          "error",
          `백업 JSON 파일 크기(${file.size}바이트)가 허용 상한(${MAX_BACKUP_JSON_BYTES}바이트)을 초과해 복원을 중단했습니다.`
        );
        return;
      }
      const jsonText = await file.text();

      const doRestore = async () => {
        try {
          const summary = await handlers.onRestoreBackup(jsonText);
          if (isMounted) {
            if (summary.pinResetRequired) {
              setStatusBox(
                dataStatus,
                "warning",
                `복원 완료! (단어 ${summary.itemCount}개 · 스테이지 ${summary.stageCount}개 · 진도 ${summary.progressCount}건) — 보안상 백업에 암호가 제외되어 있으므로, 아래에서 히든 메뉴 암호를 다시 설정해 주세요.`
              );
            } else {
              setStatusBox(
                dataStatus,
                "success",
                `복원 완료! (단어 ${summary.itemCount}개 · 스테이지 ${summary.stageCount}개 · 진도 ${summary.progressCount}건)`
              );
            }
          }
        } catch (error) {
          console.error("[Restore Backup Error]", error);
          if (isMounted) {
            setStatusBox(
              dataStatus,
              "error",
              `복원 실패 (기존 데이터 유지됨): ${error.message}`
            );
          }
        }
      };

      // 복원 전 공통 확인창에서 현재 건수와 백업 파일 건수를 미리 보여줍니다.
      /** @type {Record<string, unknown> | null} */
      let parsedBackup = null;
      try {
        const candidate = JSON.parse(jsonText);
        if (candidate && typeof candidate === "object") {
          parsedBackup = candidate;
        }
      } catch {
        // 파싱 오류는 기존 복원 경로에서 검증 메시지로 처리합니다.
      }

      if (
        parsedBackup &&
        Array.isArray(parsedBackup.vocabularyItems) &&
        Array.isArray(parsedBackup.stages) &&
        Array.isArray(parsedBackup.wordProgress)
      ) {
        const backupItemCount = parsedBackup.vocabularyItems.length;
        const backupStageCount = parsedBackup.stages.length;
        const backupProgressCount = parsedBackup.wordProgress.length;
        const promptText =
          backupProgressCount === 0 && currentProgressTotal > 0
            ? `백업 파일의 진도가 0건입니다. 복원하면 현재 진도 ${currentProgressTotal}건이 모두 삭제됩니다. 계속할까요?`
            : "JSON 백업으로 복원하면 현재 데이터가 교체됩니다. 건수를 확인한 뒤 계속할까요?";

        showPreviewConfirm(restoreConfirmSlot, {
          promptText,
          previewLines: [
            `현재 데이터 (교체 예정): 단어 ${currentItemTotal}개 · 스테이지 ${currentStageTotal}개 · 진도 ${currentProgressTotal}건`,
            `백업 파일 데이터: 단어 ${backupItemCount}개 · 스테이지 ${backupStageCount}개 · 진도 ${backupProgressCount}건`,
          ],
          onConfirm: doRestore,
        });
      } else {
        await doRestore();
      }
    } catch (error) {
      console.error("[Restore Backup Error]", error);
      if (isMounted) {
        setStatusBox(
          dataStatus,
          "error",
          `복원 실패 (기존 데이터 유지됨): ${error.message}`
        );
      }
    } finally {
      restoreInput.value = "";
    }
  });

  backupRow.append(exportBtn, restoreBtn, restoreInput);

  // 암호 설정/변경 폼 (백업 복원 등으로 PIN 미설정 상태면 등록 모드로 동작)
  const pinSecurityWarning = getPinSecurityWarning();
  const pinWarningBanner = document.createElement("div");
  pinWarningBanner.id = "hidden-insecure-warning";
  pinWarningBanner.className = "warning-banner";
  if (pinSecurityWarning) {
    pinWarningBanner.textContent = pinSecurityWarning;
    pinWarningBanner.hidden = false;
  } else {
    pinWarningBanner.hidden = true;
  }

  const pinChangeForm = document.createElement("form");
  pinChangeForm.id = "hidden-change-pin-form";
  pinChangeForm.className = "hidden-section";
  pinChangeForm.noValidate = true;

  const pinGrid = document.createElement("div");
  pinGrid.className = "form-grid";

  const curPinGroup = createPasswordField("pin-current", "현재 암호");
  const newPinGroup = createPasswordField("pin-new", "새 암호 (6~32자)");
  const confirmPinGroup = createPasswordField("pin-new-confirm", "새 암호 확인");

  pinGrid.append(curPinGroup.group, newPinGroup.group, confirmPinGroup.group);

  const changePinBtn = document.createElement("button");
  changePinBtn.type = "submit";
  changePinBtn.id = "hidden-change-pin-btn";
  changePinBtn.className = "btn btn-secondary";
  changePinBtn.style.alignSelf = "flex-start";

  function syncPinFormMode() {
    const hasPin = isPinConfigured(currentSettings);
    curPinGroup.group.hidden = !hasPin;
    changePinBtn.textContent = hasPin
      ? "히든 메뉴 암호 변경"
      : "히든 메뉴 새 암호 설정";
  }
  syncPinFormMode();

  pinChangeForm.append(pinGrid, changePinBtn);

  pinChangeForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    changePinBtn.disabled = true;
    try {
      if (newPinGroup.input.value !== confirmPinGroup.input.value) {
        setStatusBox(dataStatus, "error", "새 암호 확인 값이 일치하지 않습니다.");
        return;
      }
      const hasPin = isPinConfigured(currentSettings);
      const updated = hasPin
        ? await changeHiddenPin(
            currentSettings,
            curPinGroup.input.value,
            newPinGroup.input.value
          )
        : await setupHiddenPin(currentSettings, newPinGroup.input.value);
      await handlers.onSaveSettings(updated);
      currentSettings = updated;
      syncPinFormMode();
      if (isMounted) {
        curPinGroup.input.value = "";
        newPinGroup.input.value = "";
        confirmPinGroup.input.value = "";
        setStatusBox(
          dataStatus,
          "success",
          hasPin
            ? "히든 메뉴 암호가 변경되었습니다."
            : "히든 메뉴 암호가 새로 등록되었습니다."
        );
      }
    } catch (error) {
      console.error("[Change PIN Error]", error);
      if (isMounted) {
        setStatusBox(dataStatus, "error", error.message);
      }
    } finally {
      if (isMounted) {
        changePinBtn.disabled = false;
      }
    }
  });

  // 위험 작업 (인라인 2단계 확인)
  const dangerRow = document.createElement("div");
  dangerRow.className = "quiz-button-row";

  const confirmSlot = document.createElement("div");
  confirmSlot.hidden = true;

  const resetSampleBtn = document.createElement("button");
  resetSampleBtn.type = "button";
  resetSampleBtn.id = "hidden-reset-sample-btn";
  resetSampleBtn.className = "btn btn-danger-outline";
  resetSampleBtn.textContent = `샘플 단어장(${SAMPLE_DECK_ITEM_COUNT}단어)으로 재설정`;
  resetSampleBtn.addEventListener("click", () => {
    showInlineConfirm(
      confirmSlot,
      `현재 단어장과 학습 기록이 샘플(${SAMPLE_DECK_ITEM_COUNT}단어)로 교체됩니다. 계속할까요?`,
      async () => {
        await handlers.onResetSample();
        if (isMounted) {
          setStatusBox(
            dataStatus,
            "success",
            "샘플 단어장으로 재설정되었습니다."
          );
        }
      }
    );
  });

  const clearAllBtn = document.createElement("button");
  clearAllBtn.type = "button";
  clearAllBtn.id = "hidden-clear-all-btn";
  clearAllBtn.className = "btn btn-danger";
  clearAllBtn.textContent = "모든 데이터 완전 초기화";
  clearAllBtn.addEventListener("click", () => {
    showInlineConfirm(
      confirmSlot,
      "단어, 스테이지, 오답 기록, 암호 설정이 모두 영구 삭제됩니다. 진행할까요?",
      async () => {
        await handlers.onClearAll();
      }
    );
  });

  dangerRow.append(resetSampleBtn, clearAllBtn);

  dataCard.append(
    dataTitle,
    dataStatus,
    backupRow,
    restoreConfirmSlot,
    pinWarningBanner,
    pinChangeForm,
    dangerRow,
    confirmSlot
  );
  stack.appendChild(dataCard);

  // 재렌더링 직후 전달된 알림을 해당 섹션 배너에 표시
  if (initialNotice) {
    const targetMap = {
      settings: settingsStatus,
      csv: csvReportBox,
      unlock: unlockStageStatus,
      data: dataStatus,
    };
    const targetBox = targetMap[initialNotice.section];
    if (targetBox) {
      setStatusBox(
        targetBox,
        initialNotice.type,
        initialNotice.message,
        initialNotice.details ?? []
      );
    }
  }

  container.appendChild(stack);

  return () => {
    isMounted = false;
    speechService.stop();
  };
}

/**
 * 숫자 입력 필드를 생성합니다.
 * @param {string} id - input ID
 * @param {string} labelText - 라벨 텍스트
 * @param {number} value - 초기값
 * @param {number} min - 최솟값
 * @param {number} max - 최댓값
 * @param {number} step - 증감 단위
 * @returns {{ group: HTMLDivElement, input: HTMLInputElement }} 생성된 필드 그룹
 */
function createNumberField(id, labelText, value, min, max, step) {
  const group = document.createElement("div");
  group.className = "field-group";

  const label = document.createElement("label");
  label.setAttribute("for", id);
  label.textContent = labelText;

  const input = document.createElement("input");
  input.type = "number";
  input.id = id;
  input.className = "field-input";
  input.value = String(value);
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);

  group.append(label, input);
  return { group, input };
}

/**
 * 비밀번호 입력 필드를 생성합니다.
 * @param {string} id - input ID
 * @param {string} labelText - 라벨 텍스트
 * @returns {{ group: HTMLDivElement, input: HTMLInputElement }} 생성된 필드 그룹
 */
function createPasswordField(id, labelText) {
  const group = document.createElement("div");
  group.className = "field-group";

  const label = document.createElement("label");
  label.setAttribute("for", id);
  label.textContent = labelText;

  const input = document.createElement("input");
  input.type = "password";
  input.id = id;
  input.className = "field-input";
  input.autocomplete = "off";

  group.append(label, input);
  return { group, input };
}

/**
 * 상태 배너 박스의 스타일, 메시지, 세부 목록을 안전하게 갱신합니다.
 * @param {HTMLElement} element - 대상 배너 요소
 * @param {"success" | "warning" | "error"} type - 배너 유형
 * @param {string} message - 표시할 메시지
 * @param {string[]} [details] - 세부 목록 문자열 배열
 * @returns {void}
 */
function setStatusBox(element, type, message, details = []) {
  element.innerHTML = "";
  element.className =
    type === "success"
      ? "success-banner"
      : type === "warning"
        ? "warning-banner"
        : "error-banner";
  element.style.display = "block";

  const msgDiv = document.createElement("div");
  msgDiv.textContent = message;
  element.appendChild(msgDiv);

  if (Array.isArray(details) && details.length > 0) {
    const ul = document.createElement("ul");
    ul.className = "import-error-list";
    for (const detail of details) {
      const li = document.createElement("li");
      li.textContent = detail;
      ul.appendChild(li);
    }
    element.appendChild(ul);
  }

  element.hidden = false;
}

/**
 * 위험 작업 실행 전 인라인 2단계 확인 박스를 표시합니다.
 * @param {HTMLElement} slot - 확인 UI를 표시할 요소
 * @param {string} promptText - 확인 안내 문구
 * @param {() => Promise<void>} onConfirm - 확인 클릭 시 실행할 비동기 함수
 * @returns {void}
 */
function showInlineConfirm(slot, promptText, onConfirm) {
  showPreviewConfirm(slot, { promptText, previewLines: [], onConfirm });
}

/**
 * 건수 미리보기 목록을 포함한 공통 2단계 확인 박스를 표시합니다.
 * @param {HTMLElement} slot - 확인 UI를 표시할 요소
 * @param {Object} options - 확인 UI 옵션
 * @param {string} options.promptText - 확인 안내 문구
 * @param {string[]} [options.previewLines] - 건수 미리보기 줄 목록
 * @param {() => Promise<void>} options.onConfirm - 확인 클릭 시 실행할 비동기 함수
 * @returns {void}
 */
function showPreviewConfirm(slot, { promptText, previewLines = [], onConfirm }) {
  slot.innerHTML = "";
  slot.className = "inline-confirm-box";
  slot.hidden = false;

  const text = document.createElement("span");
  text.style.fontSize = "13px";
  text.style.fontWeight = "600";
  text.textContent = promptText;

  const elementsToAppend = [text];
  if (Array.isArray(previewLines) && previewLines.length > 0) {
    const ul = document.createElement("ul");
    ul.className = "import-error-list";
    for (const line of previewLines) {
      const li = document.createElement("li");
      li.textContent = line;
      ul.appendChild(li);
    }
    elementsToAppend.push(ul);
  }

  const btnGroup = document.createElement("div");
  btnGroup.className = "quiz-button-row";

  const yesBtn = document.createElement("button");
  yesBtn.type = "button";
  yesBtn.className = "btn btn-danger";
  yesBtn.textContent = "예, 실행합니다";

  const confirmError = document.createElement("div");
  confirmError.className = "error-banner";
  confirmError.setAttribute("role", "alert");
  confirmError.hidden = true;

  yesBtn.addEventListener("click", async () => {
    yesBtn.disabled = true;
    confirmError.hidden = true;
    confirmError.textContent = "";
    try {
      await onConfirm();
      slot.hidden = true;
      slot.innerHTML = "";
    } catch (error) {
      console.error("[Confirm Action Error]", error);
      confirmError.textContent = `작업 실패 (기존 데이터 유지됨): ${error.message}`;
      confirmError.hidden = false;
    } finally {
      yesBtn.disabled = false;
    }
  });

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "btn btn-secondary";
  cancelBtn.textContent = "취소";
  cancelBtn.addEventListener("click", () => {
    slot.hidden = true;
    slot.innerHTML = "";
  });

  btnGroup.append(yesBtn, cancelBtn);
  elementsToAppend.push(btnGroup, confirmError);
  slot.append(...elementsToAppend);
}



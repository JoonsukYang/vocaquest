
import { importCsvBytes } from "./core/csvImporter.js";
import {
  getPinSecurityWarning,
  isLocalLoopbackHostname,
} from "./core/hiddenAuth.js";
import { SpeechService } from "./core/speechService.js";
import {
  buildQuizQuestions,
  canStartFirstQuiz,
  evaluateCumulativeQuizOutcome,
  evaluateFirstQuizOutcome,
  pickCumulativeItems,
} from "./core/stageEngine.js";
import { VocaRepository, requestPersistentStorage } from "./storage/db.js";
import { renderFlashcardView } from "./ui/flashcardView.js";
import {
  openHiddenAuthModal,
  renderHiddenMenuView,
} from "./ui/hiddenMenuView.js";
import { renderQuizView } from "./ui/quizView.js";
import { renderStageMapView } from "./ui/stageMapView.js";

const SAMPLE_CSV_PATH = "./data/sample_vocab.csv";
const HIDDEN_TRIGGER_TAPS = 5;
const THEME_STORAGE_KEY = "vocaquest-theme";
const LIGHT_THEME_COLOR = "#2563eb";
const DARK_THEME_COLOR = "#16181c";
const SYNC_CHANNEL_NAME = "vocaquest-sync";

const workspaceEl = document.getElementById("main-workspace");
const modalRootEl = document.getElementById("modal-root");
const summaryBadgeEl = document.getElementById("stage-summary-badge");
const errorBannerEl = document.getElementById("global-error-banner");
const errorMessageEl = document.getElementById("global-error-message");
const errorCloseBtn = document.getElementById("global-error-close");
const toastBannerEl = document.getElementById("toast-banner");
const toastMessageEl = document.getElementById("toast-message");
const hiddenTriggerBtn = document.getElementById("hidden-menu-trigger");
const themeToggleBtn = document.getElementById("theme-toggle-btn");
const themeColorMetaEl = document.querySelector('meta[name="theme-color"]');

const repo = new VocaRepository();
const speechService = new SpeechService();
const syncChannel =
  typeof BroadcastChannel === "function"
    ? new BroadcastChannel(SYNC_CHANNEL_NAME)
    : null;
let isSyncRefreshing = false;
let hasPendingSyncRefresh = false;
let hasPendingForceMapRefresh = false;

/** @type {{
 *   stages: import("./models/types.js").StageRecord[],
 *   itemsById: Map<string, import("./models/types.js").VocabularyItem>,
 *   progressMap: Map<string, import("./models/types.js").WordProgress>,
 *   settings: import("./models/types.js").AppSettings
 * }} */
const appState = {
  stages: [],
  itemsById: new Map(),
  progressMap: new Map(),
  settings: null,
};

/** @type {"map" | "flashcard" | "quiz" | "hidden"} */
let activeViewName = "map";
/** @type {() => void} */
let activeViewCleanup = () => {};
/** @type {() => void} */
let activeModalCleanup = () => {};
let toastTimerId = null;
let titleTapCount = 0;
let titleTapResetTimer = null;

/**
 * 상단 오류 배너를 표시합니다.
 * @param {string} message - 오류 메시지
 * @returns {void}
 */
function showError(message) {
  errorMessageEl.textContent = message;
  errorBannerEl.hidden = false;
}

/**
 * 상단 안내 토스트 메시지를 잠시 표시합니다.
 * @param {string} message - 안내 메시지
 * @returns {void}
 */
function showToast(message) {
  toastMessageEl.textContent = message;
  toastBannerEl.hidden = false;
  if (toastTimerId !== null) {
    clearTimeout(toastTimerId);
  }
  toastTimerId = setTimeout(() => {
    toastBannerEl.hidden = true;
    toastTimerId = null;
  }, 4000);
}

/**
 * 현재 뷰의 이벤트 리스너와 TTS 재생을 정리합니다.
 * @returns {void}
 */
function cleanupCurrentView() {
  try {
    activeViewCleanup();
  } finally {
    activeViewCleanup = () => {};
  }
}

/**
 * 열린 모달을 정리합니다.
 * @returns {void}
 */
function cleanupModal() {
  try {
    activeModalCleanup();
  } finally {
    activeModalCleanup = () => {};
  }
}

/**
 * 다른 열린 탭에 DB 변경 사실을 전파합니다.
 * @param {string} scope - 변경 범위 ("progress" | "stage" | "deck" | "settings" | "clear")
 * @param {Record<string, unknown>} [detail] - 부가 정보
 * @returns {void}
 */
function broadcastDbChange(scope, detail = {}) {
  if (!syncChannel) {
    return;
  }
  try {
    syncChannel.postMessage({
      type: "db-updated",
      scope,
      ...detail,
      sentAt: Date.now(),
    });
  } catch {
    // 채널 전송 불가 환경에서는 무시
  }
}

/**
 * 다른 탭의 deck/stage 변경인지 판정합니다.
 * @param {string | undefined} scope - 변경 범위
 * @returns {boolean} 단어장·스테이지 구성 변경 여부
 */
function isDeckOrStageScope(scope) {
  return scope === "deck" || scope === "stage" || scope === "clear";
}

/**
 * 다른 탭의 DB 변경 알림 수신 시 appState를 재조회하고 현재 화면을 안전하게 동기화합니다.
 * deck/stage 변경 시 진행 중이던 퀴즈·플래시카드·히든 메뉴가 오래된 데이터로 저장하지 않도록
 * 안내 후 스테이지 맵으로 이동합니다.
 * @param {Record<string, unknown>} [change] - 변경 알림 정보
 * @returns {Promise<void>}
 */
async function handleRemoteSyncUpdate(change = {}) {
  if (isSyncRefreshing) {
    hasPendingSyncRefresh = true;
    if (isDeckOrStageScope(change?.scope)) {
      hasPendingForceMapRefresh = true;
    }
    return;
  }
  isSyncRefreshing = true;
  const shouldReturnToMap =
    isDeckOrStageScope(change?.scope) || hasPendingForceMapRefresh;
  hasPendingForceMapRefresh = false;
  try {
    await refreshStateFromDb();
    if (activeViewName === "map") {
      showStageMap();
    } else if (shouldReturnToMap || appState.stages.length === 0) {
      showToast(
        "다른 탭에서 단어장 또는 스테이지가 변경되어 스테이지 맵으로 이동했습니다. 최신 상태를 확인해 주세요."
      );
      showStageMap();
    }
  } catch (error) {
    console.warn("[Tab Sync Refresh Warning]", error);
  } finally {
    isSyncRefreshing = false;
    if (hasPendingSyncRefresh) {
      hasPendingSyncRefresh = false;
      void handleRemoteSyncUpdate({});
    }
  }
}

/**
 * 저장 직전 현재 화면이 바라보던 스테이지 구성이 최신 상태와 같은지 검증합니다.
 * 다른 탭에서 단어장/스테이지가 바뀐 뒤 오래된 화면의 저장이 최신 데이터를 훼손하지 않도록 차단합니다.
 * @param {number} stageNumber - 스테이지 번호
 * @param {string[]} expectedItemIds - 화면을 열 당시의 단어 ID 목록
 * @returns {import("./models/types.js").StageRecord} 최신 스테이지 레코드
 * @throws {Error} 스테이지가 없거나 단어 구성이 달라졌을 때 발생
 */
function assertStageUnchanged(stageNumber, expectedItemIds) {
  const latestStage = appState.stages.find(
    (s) => s.stageNumber === stageNumber
  );
  if (!latestStage) {
    throw new Error(
      `Stage ${stageNumber} 정보가 다른 탭에서 변경되어 저장을 중단했습니다. 스테이지 맵에서 최신 상태를 확인해 주세요.`
    );
  }
  const expectedSet = new Set(expectedItemIds);
  const latestSet = new Set(latestStage.itemIds);
  const changed =
    expectedSet.size !== latestSet.size ||
    Array.from(expectedSet).some((id) => !latestSet.has(id));
  if (changed) {
    throw new Error(
      `Stage ${stageNumber} 단어 구성이 다른 탭에서 변경되어 저장을 중단했습니다. 스테이지 맵에서 최신 상태를 확인해 주세요.`
    );
  }
  return latestStage;
}

/**
 * IndexedDB에서 최신 단어, 스테이지, 진도, 설정을 불러와 appState를 갱신합니다.
 * @returns {Promise<void>}
 */
async function refreshStateFromDb() {
  const [items, stages, progressMap, settings] = await Promise.all([
    repo.getAllVocabularyItems(),
    repo.getAllStages(),
    repo.getAllWordProgress(),
    repo.getSettings(),
  ]);

  appState.itemsById = new Map(items.map((item) => [item.id, item]));
  appState.stages = stages;
  appState.progressMap = progressMap;
  appState.settings = settings;

  const clearedCount = stages.filter((s) => s.isCleared).length;
  summaryBadgeEl.textContent =
    stages.length === 0
      ? "단어장 대기 중"
      : `${clearedCount} / ${stages.length} 스테이지 클리어`;
}

/**
 * 스테이지 번호로 해당 스테이지 레코드와 단어 목록을 조회합니다.
 * @param {number} stageNumber - 스테이지 번호
 * @returns {{ stage: import("./models/types.js").StageRecord, stageItems: import("./models/types.js").VocabularyItem[] }} 조회 결과
 * @throws {Error} 스테이지 또는 단어를 찾을 수 없을 때 발생
 */
function resolveStageAndItems(stageNumber) {
  const stage = appState.stages.find((s) => s.stageNumber === stageNumber);
  if (!stage) {
    throw new Error(`Stage ${stageNumber} 정보를 찾을 수 없습니다.`);
  }

  const stageItems = stage.itemIds.map((id) => {
    const found = appState.itemsById.get(id);
    if (!found) {
      throw new Error(
        `Stage ${stageNumber}에 연결된 단어(${id})를 찾을 수 없습니다.`
      );
    }
    return found;
  });

  return { stage, stageItems };
}

/**
 * 테스트용 공개 샘플 CSV를 불러와 DB에 적재합니다.
 * @returns {Promise<void>}
 */
async function handleLoadSampleCsv() {
  try {
    const response = await fetch(SAMPLE_CSV_PATH);
    if (!response.ok) {
      throw new Error(
        `샘플 CSV 파일을 불러오지 못했습니다 (HTTP ${response.status}).`
      );
    }
    const buffer = await response.arrayBuffer();
    const report = importCsvBytes(buffer);
    if (report.errors.length > 0) {
      throw new Error(
        `샘플 CSV 파싱 오류: ${report.errors[0].lineNumber}행 - ${report.errors[0].reason}`
      );
    }

    const result = await repo.importDeck(report.items, report.stages, {
      mode: "replace_all",
    });
    await refreshStateFromDb();
    broadcastDbChange("deck");
    showToast(
      `샘플 단어장을 불러왔습니다! (${result.totalItems}개 단어 · ${result.totalStages}개 스테이지)`
    );
    showStageMap();
  } catch (error) {
    console.error("[Load Sample CSV Error]", error);
    showError(error.message);
  }
}

/**
 * 스테이지 로드맵 화면을 표시합니다.
 * @returns {void}
 */
function showStageMap() {
  cleanupCurrentView();
  activeViewName = "map";
  activeViewCleanup = renderStageMapView(workspaceEl, appState, {
    onLoadSampleCsv: handleLoadSampleCsv,
    onOpenFlashcard: (stageNumber) => openFlashcard(stageNumber),
    onStartFirstQuiz: (stageNumber) => startFirstQuiz(stageNumber),
    onStartCumulativeQuiz: (stageNumber) => startCumulativeQuiz(stageNumber),
    onShowBlockedReason: (reason) => showToast(reason),
  });
}

/**
 * 부모님 전용 히든 메뉴 화면을 열고, 데이터 변경 후에는 최신 상태로 재렌더링해 동기화합니다.
 * @param {import("./ui/hiddenMenuView.js").HiddenMenuNotice | null} [initialNotice] - 재렌더링 후 표시할 알림
 * @returns {void}
 */
function openHiddenMenu(initialNotice = null) {
  cleanupCurrentView();
  activeViewName = "hidden";

  /** @type {Record<number, number>} */
  const progressCountByDay = {};
  for (const [itemId] of appState.progressMap) {
    const item = appState.itemsById.get(itemId);
    if (item) {
      progressCountByDay[item.dayNumber] =
        (progressCountByDay[item.dayNumber] ?? 0) + 1;
    }
  }

  activeViewCleanup = renderHiddenMenuView(
    workspaceEl,
    {
      settings: appState.settings,
      stages: appState.stages,
      speechService,
      initialNotice,
      existingDayNumbers: Array.from(
        new Set(appState.stages.map((s) => s.dayNumber))
      ).sort((a, b) => a - b),
      progressCountByDay,
      totalProgressCount: appState.progressMap.size,
      totalItemCount: appState.itemsById.size,
    },
    {
      onSaveSettings: async (newSettings) => {
        await repo.saveSettings(newSettings);
        await refreshStateFromDb();
        broadcastDbChange("settings");
      },
      onImportCsv: async (items, stages, mode, meta) => {
        const res = await repo.importDeck(items, stages, { mode });
        await refreshStateFromDb();
        broadcastDbChange("deck");
        const importedDayLabels = Array.from(
          new Set(items.map((item) => item.dayNumber))
        )
          .sort((a, b) => a - b)
          .map((dayNumber) => `Day #${dayNumber}`)
          .join(", ");
        /** @type {string[]} */
        const details = [...meta.warnings];
        if (res.reusedItemCount > 0) {
          details.push(
            `기존 단어 ${res.reusedItemCount}개의 진도를 유지했습니다. (유지된 진도 ${res.preservedProgressCount}건)`
          );
        }
        if (res.deletedProgressCount > 0) {
          details.push(
            `새 파일에 없는 단어의 진도 ${res.deletedProgressCount}건이 삭제되었습니다.`
          );
        }
        const overwrittenDays = res.overwrittenDays ?? [];
        for (const overwritten of overwrittenDays) {
          if (overwritten.compositionChanged) {
            details.push(
              `Day #${overwritten.dayNumber} 구성이 바뀌어 스테이지 클리어 상태가 초기화됐습니다. (단어별 진도는 유지됨)`
            );
          }
        }
        const hasWarning =
          meta.warnings.length > 0 ||
          overwrittenDays.some((day) => day.compositionChanged);
        openHiddenMenu({
          section: "csv",
          type: hasWarning ? "warning" : "success",
          message: `가져오기 성공! (${meta.encoding.toUpperCase()} 인코딩 · 가져온 ${importedDayLabels} · 이번 파일 ${items.length}개 항목 → 현재 전체 ${res.totalItems}개 단어, ${res.totalStages}개 스테이지)`,
          details,
        });
        return res;
      },
      onUnlockStage: async (stageNumber) => {
        const target = appState.stages.find(
          (s) => s.stageNumber === stageNumber
        );
        if (!target) {
          throw new Error(`Stage ${stageNumber}를 찾을 수 없습니다.`);
        }
        await repo.saveStageAndUnlockNext(
          { ...target, itemIds: [...target.itemIds], isUnlocked: true },
          false
        );
        await refreshStateFromDb();
        broadcastDbChange("stage", { stageNumber });
        openHiddenMenu({
          section: "unlock",
          type: "success",
          message: `Stage ${stageNumber}을(를) 해금했습니다.`,
        });
      },
      onExportBackup: async () => repo.exportBackupJson(),
      onRestoreBackup: async (jsonText) => {
        const summary = await repo.importBackupJson(jsonText);
        await refreshStateFromDb();
        broadcastDbChange("deck");
        openHiddenMenu({
          section: "data",
          type: summary.pinResetRequired ? "warning" : "success",
          message: summary.pinResetRequired
            ? `복원 완료! (단어 ${summary.itemCount}개 · 스테이지 ${summary.stageCount}개 · 진도 ${summary.progressCount}건) — 보안상 백업에 암호가 제외되어 있으므로, 아래에서 히든 메뉴 암호를 다시 설정해 주세요.`
            : `복원 완료! (단어 ${summary.itemCount}개 · 스테이지 ${summary.stageCount}개 · 진도 ${summary.progressCount}건)`,
        });
        return summary;
      },
      onResetSample: async () => {
        const response = await fetch(SAMPLE_CSV_PATH);
        if (!response.ok) {
          throw new Error(`샘플 CSV 로드 실패 (HTTP ${response.status})`);
        }
        const buffer = await response.arrayBuffer();
        const report = importCsvBytes(buffer);
        if (report.errors.length > 0) {
          throw new Error(
            `샘플 CSV 파싱 오류로 재설정을 중단했습니다. ${report.errors[0].lineNumber}행: ${report.errors[0].reason}`
          );
        }
        if (report.items.length === 0 || report.stages.length === 0) {
          throw new Error(
            "샘플 CSV에서 가져올 단어와 스테이지가 없어 재설정을 중단했습니다."
          );
        }
        const result = await repo.importDeck(report.items, report.stages, {
          mode: "replace_all",
        });
        await refreshStateFromDb();
        broadcastDbChange("deck");
        openHiddenMenu({
          section: "data",
          type: "success",
          message: `샘플 단어장(${result.totalItems}개 항목 · ${result.totalStages}개 스테이지)으로 재설정되었습니다.`,
        });
      },
      onClearAll: async () => {
        await repo.clearAllData();
        await refreshStateFromDb();
        broadcastDbChange("clear");
        showToast("모든 데이터가 초기화되었습니다.");
        showStageMap();
      },
      onBackToMap: () => showStageMap(),
    }
  );
}

/**
 * 히든 메뉴 진입 전 암호 인증 모달을 엽니다.
 * @returns {void}
 */
function promptHiddenMenuAuth() {
  const securityWarning = getPinSecurityWarning();
  if (securityWarning) {
    showToast(securityWarning);
  }
  cleanupModal();
  activeModalCleanup = openHiddenAuthModal(modalRootEl, appState.settings, {
    onPinSetup: async (updatedSettings) => {
      await repo.saveSettings(updatedSettings);
      await refreshStateFromDb();
      broadcastDbChange("settings");
      showToast("히든 메뉴 암호가 등록되었습니다.");
    },
    onSettingsUpdate: async (updatedSettings) => {
      await repo.saveSettings(updatedSettings);
      await refreshStateFromDb();
      broadcastDbChange("settings");
    },
    onUnlock: () => {
      activeModalCleanup = () => {};
      openHiddenMenu();
    },
    onCancel: () => {
      activeModalCleanup = () => {};
    },
  });
}

/**
 * 지정된 스테이지의 플래시카드 숙지 화면을 엽니다.
 * @param {number} stageNumber - 스테이지 번호
 * @returns {void}
 */
function openFlashcard(stageNumber) {
  try {
    const { stage, stageItems } = resolveStageAndItems(stageNumber);
    if (!stage.isUnlocked) {
      showToast(`Stage ${stageNumber - 1}을(를) 먼저 통과해야 해금됩니다.`);
      return;
    }

    const baseProgressSnapshot = new Map(
      Array.from(appState.progressMap.entries(), ([id, prog]) => [
        id,
        { ...prog },
      ])
    );

    cleanupCurrentView();
    activeViewName = "flashcard";
    activeViewCleanup = renderFlashcardView(
      workspaceEl,
      {
        stage,
        items: stageItems,
        settings: appState.settings,
        progressMap: appState.progressMap,
        speechService,
      },
      {
        onRecordProgress: async (progressList) => {
          assertStageUnchanged(stageNumber, stage.itemIds);
          const savedList = await repo.saveWordProgressBatch(progressList, {
            baseProgressMap: baseProgressSnapshot,
          });
          for (const saved of savedList) {
            appState.progressMap.set(saved.itemId, saved);
            baseProgressSnapshot.set(saved.itemId, { ...saved });
          }
          broadcastDbChange("progress", {
            itemIds: savedList.map((entry) => entry.itemId),
          });
          return savedList;
        },
        onComplete: async () => {
          assertStageUnchanged(stageNumber, stage.itemIds);
          const updatedStage = {
            ...stage,
            itemIds: [...stage.itemIds],
            isFlashcardCompleted: true,
          };
          await repo.saveStageAndUnlockNext(updatedStage, false);
          await refreshStateFromDb();
          broadcastDbChange("stage", { stageNumber });
        },
        onStartQuizAfterComplete: () => startFirstQuiz(stageNumber),
        onBackToMap: () => showStageMap(),
        onSpeechWarning: (msg) => showToast(msg),
      }
    );
  } catch (error) {
    console.error("[Open Flashcard Error]", error);
    showError(error.message);
  }
}

/**
 * 퀴즈 진행 중 "← 그만두기" 클릭 시 푼 문항까지의 진도를 저장하고 스테이지 맵으로 복귀합니다.
 * @param {import("./models/types.js").WordProgress[]} partialProgressList - 저장할 진도 목록
 * @returns {Promise<void>}
 */
async function handleQuizExitWithProgress(
  partialProgressList,
  baseProgressMap = null,
  staleGuard = null
) {
  if (staleGuard) {
    assertStageUnchanged(staleGuard.stageNumber, staleGuard.itemIds);
  }
  const savedList = await repo.saveWordProgressBatch(partialProgressList, {
    baseProgressMap,
  });
  await refreshStateFromDb();
  broadcastDbChange("progress", {
    itemIds: savedList.map((entry) => entry.itemId),
  });
  showToast(
    `중단 전까지 푼 ${partialProgressList.length}개 단어의 학습 기록이 저장되었습니다.`
  );
  showStageMap();
}

/**
 * 지정된 스테이지의 1차 퀴즈를 시작합니다.
 * @param {number} stageNumber - 스테이지 번호
 * @returns {void}
 */
function startFirstQuiz(stageNumber) {
  try {
    const { stage, stageItems } = resolveStageAndItems(stageNumber);
    const gate = canStartFirstQuiz(stage, appState.settings);
    if (!gate.allowed) {
      showToast(gate.reason);
      return;
    }

    const questions = buildQuizQuestions(
      stageItems,
      false,
      Math.random,
      appState.settings.quizDirection
    );
    const clearedOtherStages = appState.stages.filter(
      (s) => s.stageNumber !== stage.stageNumber && s.isCleared
    );
    const hasPreviousClearedStages = clearedOtherStages.length > 0;

    const baseProgressSnapshot = new Map(
      Array.from(appState.progressMap.entries(), ([id, prog]) => [
        id,
        { ...prog },
      ])
    );

    cleanupCurrentView();
    activeViewName = "quiz";
    activeViewCleanup = renderQuizView(
      workspaceEl,
      {
        stage,
        mode: "first",
        questions,
        progressMap: appState.progressMap,
        settings: appState.settings,
        speechService,
      },
      {
        onQuizFinished: async ({
          correctCount,
          totalCount,
          updatedProgressList,
        }) => {
          const latestStage = assertStageUnchanged(
            stageNumber,
            stage.itemIds
          );
          const outcome = evaluateFirstQuizOutcome(
            latestStage,
            correctCount,
            totalCount,
            hasPreviousClearedStages,
            appState.settings
          );
          await repo.saveQuizResult(
            updatedProgressList,
            outcome.updatedStage,
            outcome.shouldUnlockNextStage,
            { baseProgressMap: baseProgressSnapshot }
          );
          await refreshStateFromDb();
          broadcastDbChange("stage", { stageNumber });
          return outcome;
        },
        onExitWithProgress: (partialList) =>
          handleQuizExitWithProgress(partialList, baseProgressSnapshot, {
            stageNumber,
            itemIds: stage.itemIds,
          }),
        onRetryQuiz: () => startFirstQuiz(stageNumber),
        onStartCumulativeQuiz: () => startCumulativeQuiz(stageNumber),
        onGoNextStage: (nextStageNumber) => {
          if (appState.stages.some((s) => s.stageNumber === nextStageNumber)) {
            openFlashcard(nextStageNumber);
          } else {
            showToast("등록된 모든 스테이지를 완료했습니다! 훌륭해요!");
            showStageMap();
          }
        },
        onOpenFlashcard: () => openFlashcard(stageNumber),
        onBackToMap: () => showStageMap(),
        onSpeechWarning: (msg) => showToast(msg),
      }
    );
  } catch (error) {
    console.error("[Start First Quiz Error]", error);
    showError(error.message);
  }
}

/**
 * 지정된 스테이지의 누적 가중치 퀴즈를 시작합니다.
 * @param {number} stageNumber - 스테이지 번호
 * @returns {void}
 */
function startCumulativeQuiz(stageNumber) {
  try {
    const stage = appState.stages.find((s) => s.stageNumber === stageNumber);
    if (!stage) {
      throw new Error(`Stage ${stageNumber} 정보를 찾을 수 없습니다.`);
    }
    if (!stage.isFirstQuizPassed) {
      showToast("1차 퀴즈를 먼저 통과해야 누적 퀴즈에 도전할 수 있습니다.");
      return;
    }

    const clearedStages = appState.stages.filter(
      (s) => s.stageNumber !== stageNumber && s.isCleared
    );
    if (clearedStages.length === 0) {
      showToast("아직 누적 출제할 이전 클리어 스테이지가 없습니다.");
      return;
    }

    /** @type {import("./models/types.js").VocabularyItem[]} */
    const poolItems = [];
    /** @type {Set<string>} */
    const seenIds = new Set();

    for (const prevStage of clearedStages) {
      for (const itemId of prevStage.itemIds) {
        if (seenIds.has(itemId)) {
          continue;
        }
        const item = appState.itemsById.get(itemId);
        if (item) {
          seenIds.add(itemId);
          poolItems.push(item);
        }
      }
    }

    const picked = pickCumulativeItems(
      poolItems,
      appState.progressMap,
      appState.settings.cumulativeQuestionCount,
      appState.settings.wrongWeightMultiplier,
      Math.random,
      { nowMs: Date.now(), settings: appState.settings }
    );
    const questions = buildQuizQuestions(
      picked,
      true,
      Math.random,
      appState.settings.quizDirection
    );

    const baseProgressSnapshot = new Map(
      Array.from(appState.progressMap.entries(), ([id, prog]) => [
        id,
        { ...prog },
      ])
    );

    cleanupCurrentView();
    activeViewName = "quiz";
    activeViewCleanup = renderQuizView(
      workspaceEl,
      {
        stage,
        mode: "cumulative",
        questions,
        progressMap: appState.progressMap,
        settings: appState.settings,
        speechService,
      },
      {
        onQuizFinished: async ({
          correctCount,
          totalCount,
          updatedProgressList,
        }) => {
          const latestStage = assertStageUnchanged(
            stageNumber,
            stage.itemIds
          );
          const outcome = evaluateCumulativeQuizOutcome(
            latestStage,
            correctCount,
            totalCount,
            appState.settings
          );
          await repo.saveQuizResult(
            updatedProgressList,
            outcome.updatedStage,
            outcome.shouldUnlockNextStage,
            { baseProgressMap: baseProgressSnapshot }
          );
          await refreshStateFromDb();
          broadcastDbChange("stage", { stageNumber });
          return {
            ...outcome,
            needsCumulativeQuiz: false,
          };
        },
        onExitWithProgress: (partialList) =>
          handleQuizExitWithProgress(partialList, baseProgressSnapshot, {
            stageNumber,
            itemIds: stage.itemIds,
          }),
        onRetryQuiz: () => startCumulativeQuiz(stageNumber),
        onStartCumulativeQuiz: () => startCumulativeQuiz(stageNumber),
        onGoNextStage: (nextStageNumber) => {
          if (appState.stages.some((s) => s.stageNumber === nextStageNumber)) {
            openFlashcard(nextStageNumber);
          } else {
            showToast("등록된 모든 스테이지를 완료했습니다! 훌륭해요!");
            showStageMap();
          }
        },
        onOpenFlashcard: () => openFlashcard(stageNumber),
        onBackToMap: () => showStageMap(),
        onSpeechWarning: (msg) => showToast(msg),
      }
    );
  } catch (error) {
    console.error("[Start Cumulative Quiz Error]", error);
    showError(error.message);
  }
}

/**
 * PWA 오프라인 지원을 위한 Service Worker를 등록합니다.
 * @returns {Promise<void>}
 */
/**
 * 저장된 테마 설정을 읽어 반환합니다. 기본값은 라이트 모드입니다.
 * @returns {"light" | "dark"} 테마
 */
function getStoredTheme() {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

/**
 * html 요소에 테마를 적용하고 토글 버튼·테마색 메타를 동기화합니다.
 * @param {"light" | "dark"} theme - 적용할 테마
 * @returns {void}
 */
function applyTheme(theme) {
  const isDark = theme === "dark";
  document.documentElement.dataset.theme = isDark ? "dark" : "light";

  if (themeToggleBtn) {
    themeToggleBtn.setAttribute("aria-pressed", String(isDark));
    const label = isDark
      ? "다크 모드 끄기 (밝은 화면으로)"
      : "다크 모드 켜기";
    themeToggleBtn.setAttribute("aria-label", label);
    themeToggleBtn.title = label;
  }

  if (themeColorMetaEl) {
    themeColorMetaEl.setAttribute(
      "content",
      isDark ? DARK_THEME_COLOR : LIGHT_THEME_COLOR
    );
  }
}

/**
 * 테마를 전환하고 localStorage에 저장합니다.
 * @returns {void}
 */
function toggleTheme() {
  const nextTheme =
    document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(nextTheme);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
  } catch {
    // 저장 불가 환경에서는 세션 동안만 테마가 유지됩니다.
  }
}

/**
 * PWA 오프라인 지원을 위한 Service Worker를 등록합니다.
 * @returns {Promise<void>}
 */
async function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) {
    return;
  }

  const isSecureContext =
    window.location.protocol === "https:" ||
    isLocalLoopbackHostname(window.location.hostname);

  if (!isSecureContext) {
    console.info(
      "[ServiceWorker] HTTPS 또는 localhost 환경이 아니어서 오프라인 캐시를 건너뜁니다."
    );
    return;
  }

  try {
    const registration = await navigator.serviceWorker.register("./sw.js", {
      updateViaCache: "none",
    });
    registration.update().catch(() => {});
  } catch (error) {
    console.warn("[ServiceWorker Registration Warning]", error);
    showToast(`오프라인 캐시(Service Worker) 등록에 실패했습니다: ${error.message}`);
  }
}

/**
 * 애플리케이션을 초기화하고 첫 화면과 전역 생명주기 리스너를 설정합니다.
 * @returns {Promise<void>}
 */
async function bootstrap() {
  errorCloseBtn.addEventListener("click", () => {
    errorBannerEl.hidden = true;
  });

  // 테마(라이트 기본) 복원 및 토글 연결 — 선택은 localStorage에 저장됩니다.
  applyTheme(getStoredTheme());
  if (themeToggleBtn) {
    themeToggleBtn.addEventListener("click", toggleTheme);
  }

  // 앱이 백그라운드로 이동하거나 페이지가 닫힐 때 TTS 음성을 즉시 정지
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      speechService.stop();
    }
  });
  window.addEventListener("pagehide", () => {
    speechService.stop();
    if (syncChannel) {
      syncChannel.close();
    }
  });

  if (syncChannel) {
    syncChannel.addEventListener("message", (event) => {
      if (event?.data?.type === "db-updated") {
        void handleRemoteSyncUpdate(event.data);
      }
    });
  }

  // 브랜드 로고는 오직 5연속 클릭 히든 메뉴 트리거로만 동작 (학습 중 실수 클릭 시 진행 소실 방지)
  hiddenTriggerBtn.addEventListener("click", () => {
    titleTapCount += 1;
    if (titleTapResetTimer !== null) {
      clearTimeout(titleTapResetTimer);
    }
    titleTapResetTimer = setTimeout(() => {
      titleTapCount = 0;
      titleTapResetTimer = null;
    }, 1500);

    if (titleTapCount >= HIDDEN_TRIGGER_TAPS) {
      titleTapCount = 0;
      promptHiddenMenuAuth();
    }
  });

  try {
    await repo.open();
    const persistStatus = await requestPersistentStorage();
    if (!persistStatus.persisted) {
      console.info("[Storage Notice]", persistStatus.message);
    }
    await refreshStateFromDb();
    showStageMap();
    await registerServiceWorker();
  } catch (error) {
    console.error("[App Bootstrap Error]", error);
    showError(`앱 초기화 중 오류가 발생했습니다: ${error.message}`);
  }
}

bootstrap();


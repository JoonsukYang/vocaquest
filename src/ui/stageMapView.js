
import { SAMPLE_DECK_ITEM_COUNT } from "../core/csvImporter.js";
import {
  canStartFirstQuiz,
  resolveCumulativeAllowedWrongCount,
} from "../core/stageEngine.js";

/**
 * 별점(0~3)을 별 문자열로 변환합니다.
 * @param {number} stars - 획득 별점 (0~3)
 * @returns {string} 별 문자열
 */
function formatStars(stars) {
  const clamped = Math.max(0, Math.min(3, stars));
  return `${"★".repeat(clamped)}${"☆".repeat(3 - clamped)}`;
}

/**
 * 퀴즈 출제 방향 설정을 사용자 친화적인 한국어 라벨로 변환합니다.
 * @param {import("../models/types.js").QuizDirectionMode} mode - 방향 설정
 * @returns {string} 표시 라벨
 */
function formatDirectionLabel(mode) {
  if (mode === "ko_to_en") {
    return "한→영만";
  }
  if (mode === "en_to_ko") {
    return "영→한만";
  }
  return "한↔영 혼합";
}

/**
 * 스테이지 로드맵(Day별 Stage 1~120) 화면을 렌더링합니다.
 * @param {HTMLElement} container - 렌더링 대상 컨테이너
 * @param {Object} state - 현재 앱 상태
 * @param {import("../models/types.js").StageRecord[]} state.stages - 전체 스테이지 배열
 * @param {Map<string, import("../models/types.js").VocabularyItem>} state.itemsById - ID 기준 단어 Map
 * @param {Map<string, import("../models/types.js").WordProgress>} state.progressMap - 단어별 학습 진도 Map
 * @param {import("../models/types.js").AppSettings} state.settings - 현재 앱 설정
 * @param {Object} handlers - 사용자 액션 콜백
 * @param {() => Promise<void>} handlers.onLoadSampleCsv - 샘플 단어장 불러오기 콜백
 * @param {(stageNumber: number) => void} handlers.onOpenFlashcard - 플래시카드 시작 콜백
 * @param {(stageNumber: number) => void} handlers.onStartFirstQuiz - 1차 퀴즈 시작 콜백
 * @param {(stageNumber: number) => void} handlers.onStartCumulativeQuiz - 누적 퀴즈 시작 콜백
 * @param {(reason: string) => void} handlers.onShowBlockedReason - 해금 불가 사유 알림 콜백
 * @returns {() => void} 뷰 정리 함수
 */
export function renderStageMapView(container, state, handlers) {
  if (!(container instanceof HTMLElement)) {
    throw new TypeError("container는 HTMLElement여야 합니다.");
  }

  container.innerHTML = "";

  const { stages, itemsById, progressMap, settings } = state;

  if (stages.length === 0) {
    const emptyCard = document.createElement("section");
    emptyCard.className = "card empty-state";

    const heading = document.createElement("h1");
    heading.textContent = "아직 등록된 단어장이 없습니다";

    const desc = document.createElement("p");
    desc.textContent = `샘플 단어장(Day#1~2, 총 ${SAMPLE_DECK_ITEM_COUNT}단어 · 6스테이지)을 불러와 바로 시작하거나, 상단 VocaQuest 로고를 5번 연속 클릭해 부모님 히든 메뉴에서 개인 CSV 단어장을 등록할 수 있습니다.`;

    const loadBtn = document.createElement("button");
    loadBtn.type = "button";
    loadBtn.id = "load-sample-csv-btn";
    loadBtn.className = "btn btn-primary";
    loadBtn.textContent = `샘플 단어장(${SAMPLE_DECK_ITEM_COUNT}단어) 불러오기`;
    loadBtn.addEventListener("click", async () => {
      loadBtn.disabled = true;
      loadBtn.textContent = "불러오는 중…";
      try {
        await handlers.onLoadSampleCsv();
      } finally {
        loadBtn.disabled = false;
        loadBtn.textContent = `샘플 단어장(${SAMPLE_DECK_ITEM_COUNT}단어) 불러오기`;
      }
    });

    emptyCard.append(heading, desc, loadBtn);
    container.appendChild(emptyCard);
    return () => {};
  }

  const clearedCount = stages.filter((s) => s.isCleared).length;
  const totalStars = stages.reduce((sum, s) => sum + s.stars, 0);
  const weakWordCount = Array.from(progressMap.values()).filter(
    (p) => p.wrongCount > 0 && p.streak < 3
  ).length;

  // 접근성: 로드맵 화면의 최상위 제목 (시각적으로는 숨김, heading 위계 h1 → h2 보정)
  const srHeading = document.createElement("h1");
  srHeading.className = "sr-only";
  srHeading.textContent = "학습 스테이지 로드맵";
  container.appendChild(srHeading);

  // 1. 상단 전체 진행 요약 카드
  const summaryCard = document.createElement("section");
  summaryCard.className = "card roadmap-summary";

  const statsGroup = document.createElement("div");
  statsGroup.className = "summary-stats";

  const statItems = [
    { label: "클리어 스테이지", value: `${clearedCount} / ${stages.length}` },
    { label: "획득 별점", value: `★ ${totalStars} / ${stages.length * 3}` },
    { label: "취약 복습 단어", value: `${weakWordCount}개` },
    {
      label: "퀴즈 기준 · 방향",
      value: `${settings.firstQuizPassPercent}% · 누적 오답 허용 ${resolveCumulativeAllowedWrongCount(settings, settings.cumulativeQuestionCount)}문제 · ${formatDirectionLabel(settings.quizDirection)}`,
    },
  ];

  for (const stat of statItems) {
    const box = document.createElement("div");
    box.className = "stat-box";

    const label = document.createElement("div");
    label.className = "stat-label";
    label.textContent = stat.label;

    const val = document.createElement("div");
    val.className = "stat-value";
    val.textContent = stat.value;

    box.append(label, val);
    statsGroup.appendChild(box);
  }

  summaryCard.appendChild(statsGroup);
  container.appendChild(summaryCard);

  // 2. Day별 그룹 생성
  /** @type {Map<number, import("../models/types.js").StageRecord[]>} */
  const stagesByDay = new Map();
  for (const stage of stages) {
    if (!stagesByDay.has(stage.dayNumber)) {
      stagesByDay.set(stage.dayNumber, []);
    }
    stagesByDay.get(stage.dayNumber).push(stage);
  }

  const sortedDays = Array.from(stagesByDay.keys()).sort((a, b) => a - b);

  for (const dayNumber of sortedDays) {
    const dayStages = stagesByDay.get(dayNumber);
    const dayCleared = dayStages.filter((s) => s.isCleared).length;

    const daySection = document.createElement("section");
    daySection.className = "card day-section";

    const dayHeader = document.createElement("div");
    dayHeader.className = "day-header";

    const dayTitle = document.createElement("h2");
    dayTitle.className = "day-title";
    dayTitle.textContent = `Day #${dayNumber}`;

    const dayProgressBadge = document.createElement("span");
    dayProgressBadge.className =
      dayCleared === dayStages.length ? "badge badge-cleared" : "badge badge-active";
    dayProgressBadge.textContent = `${dayCleared} / ${dayStages.length} 스테이지 완료`;

    dayHeader.append(dayTitle, dayProgressBadge);
    daySection.appendChild(dayHeader);

    const grid = document.createElement("div");
    grid.className = "stage-grid";

    for (const stage of dayStages) {
      const card = document.createElement("article");
      const statusClass = stage.isCleared
        ? "cleared"
        : stage.isUnlocked
          ? "unlocked"
          : "locked";
      card.className = `stage-card ${statusClass}`;
      card.dataset.stageNumber = String(stage.stageNumber);

      const top = document.createElement("div");
      top.className = "stage-card-top";

      const stageName = document.createElement("span");
      stageName.className = "stage-name";
      stageName.textContent = `Stage ${stage.stageNumber}`;

      const badge = document.createElement("span");
      if (stage.isCleared) {
        badge.className = "badge badge-cleared";
        badge.textContent = "클리어 ✓";
      } else if (stage.isUnlocked) {
        badge.className = "badge badge-active";
        badge.textContent = "도전 가능";
      } else {
        badge.className = "badge badge-locked";
        badge.textContent = "잠금 🔒";
      }
      top.append(stageName, badge);

      const starsEl = document.createElement("div");
      starsEl.className = "stage-stars";
      starsEl.textContent = formatStars(stage.stars);

      const idiomCount = stage.itemIds.filter(
        (id) => itemsById.get(id)?.itemType === "idiom"
      ).length;
      const wordCount = stage.itemIds.length - idiomCount;

      const meta = document.createElement("div");
      meta.className = "stage-meta";

      const compositionLine = document.createElement("span");
      compositionLine.textContent = `구성: 단어 ${wordCount}개 + 관용구 ${idiomCount}개 (총 ${stage.itemIds.length}개)`;

      const scoreLine = document.createElement("span");
      scoreLine.textContent = `최고 기록: 1차 ${stage.bestFirstRate}% / 누적 ${stage.bestCumulativeRate}%`;

      meta.append(compositionLine, scoreLine);

      const actions = document.createElement("div");
      actions.className = "stage-actions";

      if (!stage.isUnlocked) {
        const lockedInfo = document.createElement("button");
        lockedInfo.type = "button";
        lockedInfo.className = "btn btn-locked";
        lockedInfo.textContent = "이전 스테이지 통과 필요 🔒";
        lockedInfo.addEventListener("click", () => {
          handlers.onShowBlockedReason(
            `Stage ${stage.stageNumber - 1}을(를) 먼저 통과해야 해금됩니다.`
          );
        });
        actions.appendChild(lockedInfo);
      } else {
        const flashcardBtn = document.createElement("button");
        flashcardBtn.type = "button";
        flashcardBtn.className = stage.isFlashcardCompleted
          ? "btn btn-secondary"
          : "btn btn-primary";
        flashcardBtn.textContent = stage.isFlashcardCompleted
          ? `플래시카드 완료 ✓ (다시 보기)`
          : `1단계: ${stage.itemIds.length}개 카드 숙지`;
        flashcardBtn.addEventListener("click", () => {
          handlers.onOpenFlashcard(stage.stageNumber);
        });
        actions.appendChild(flashcardBtn);

        const firstQuizGate = canStartFirstQuiz(stage, settings);
        const firstQuizBtn = document.createElement("button");
        firstQuizBtn.type = "button";
        firstQuizBtn.className = firstQuizGate.allowed
          ? stage.isFlashcardCompleted && !stage.isFirstQuizPassed
            ? "btn btn-primary"
            : "btn btn-secondary"
          : "btn btn-locked";
        firstQuizBtn.textContent = firstQuizGate.allowed
          ? stage.isFirstQuizPassed
            ? "2단계: 1차 퀴즈 다시 풀기"
            : "2단계: 1차 퀴즈 시작"
          : "2단계: 1차 퀴즈 🔒 (숙지 필요)";
        firstQuizBtn.addEventListener("click", () => {
          if (!firstQuizGate.allowed) {
            handlers.onShowBlockedReason(firstQuizGate.reason);
            return;
          }
          handlers.onStartFirstQuiz(stage.stageNumber);
        });
        actions.appendChild(firstQuizBtn);

        const canRetryCumulative =
          stage.isFirstQuizPassed &&
          stages.some(
            (s) => s.stageNumber !== stage.stageNumber && s.isCleared
          );
        if (canRetryCumulative) {
          const cumBtn = document.createElement("button");
          cumBtn.type = "button";
          cumBtn.className = stage.isCleared
            ? "btn btn-secondary"
            : "btn btn-success";
          cumBtn.textContent = stage.isCleared
            ? "3단계: 누적 복습 다시 도전"
            : "3단계: 누적 퀴즈 도전!";
          cumBtn.addEventListener("click", () => {
            handlers.onStartCumulativeQuiz(stage.stageNumber);
          });
          actions.appendChild(cumBtn);
        }
      }

      card.append(top, starsEl, meta, actions);
      grid.appendChild(card);
    }

    daySection.appendChild(grid);
    container.appendChild(daySection);
  }

  return () => {};
}


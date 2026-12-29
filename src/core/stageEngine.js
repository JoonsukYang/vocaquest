import { createWordProgress } from "../models/types.js";
import { shuffleArray } from "./csvImporter.js";

const MIN_WORD_WEIGHT = 0.5;
const MAX_WORD_WEIGHT = 4;
const STREAK_WEIGHT_DECAY = 0.3;
const DAY_MS = 24 * 60 * 60 * 1000;

// FSRS-6 기본 가중치 w0~w20.
// 출처: open-spaced-repetition/fsrs-rs src/inference_v6.rs의 FSRS6_DEFAULT_PARAMETERS,
// 수식: 같은 저장소 src/model_v6.rs (FSRS-6 스칼라 구현).
export const FSRS6_DEFAULT_PARAMETERS = Object.freeze([
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722,
  0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425,
  0.0912, 0.0658, 0.1542,
]);

const FSRS_DESIRED_RETENTION = 0.9;
const FSRS_S_MIN = 0.001;
const FSRS_S_MAX = 36500;
const FSRS_D_MIN = 1;
const FSRS_D_MAX = 10;
const FSRS_MAX_INTERVAL_DAYS = 36500;
const FSRS_VALID_STATES = new Set([
  "new",
  "learning",
  "review",
  "relearning",
]);

/**
 * 숫자를 지정 범위로 제한합니다. NaN/Infinity는 최솟값으로 보정합니다.
 * @param {number} value - 원본 값
 * @param {number} min - 최솟값
 * @param {number} max - 최댓값
 * @returns {number} 제한된 값
 */
function clampNumber(value, min, max) {
  if (typeof value !== "number" || Number.isNaN(value)) {
    return min;
  }
  if (!Number.isFinite(value)) {
    return value > 0 ? max : min;
  }
  return Math.min(max, Math.max(min, value));
}

/**
 * ISO 8601 시각 문자열인지 확인합니다.
 * @param {unknown} value - 검사할 값
 * @returns {boolean} 해석 가능한 날짜 문자열 여부
 */
function isValidIsoDate(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/**
 * FSRS-6 망각곡선의 감쇠 지수와 계수를 반환합니다.
 * @param {readonly number[]} [parameters] - FSRS 파라미터
 * @returns {{ decay: number, factor: number }} 감쇠 지수와 계수
 */
function getFsrsCurveConstants(parameters = FSRS6_DEFAULT_PARAMETERS) {
  const decay = -parameters[20];
  const factor = Math.exp(Math.log(0.9) / decay) - 1;
  return { decay, factor };
}

/**
 * 경과 일수에 따른 현재 기억 회상 확률 R을 계산합니다.
 * @param {number} stability - 안정성 S (일)
 * @param {number} elapsedDays - 마지막 복습 후 경과 일수
 * @param {readonly number[]} [parameters] - FSRS 파라미터
 * @returns {number} 0~1 사이의 회상 확률
 */
export function calculateRetrievability(
  stability,
  elapsedDays,
  parameters = FSRS6_DEFAULT_PARAMETERS
) {
  if (
    typeof stability !== "number" ||
    !Number.isFinite(stability) ||
    stability <= 0
  ) {
    return 0;
  }
  const t =
    typeof elapsedDays === "number" && Number.isFinite(elapsedDays)
      ? Math.max(0, elapsedDays)
      : 0;
  const { decay, factor } = getFsrsCurveConstants(parameters);
  const r = Math.pow((t / stability) * factor + 1, decay);
  if (!Number.isFinite(r)) {
    return 0;
  }
  return Math.min(1, Math.max(0, r));
}

/**
 * 목표 기억률에 도달하는 다음 복습 간격(일)을 계산합니다.
 * @param {number} stability - 안정성 S (일)
 * @param {number} [desiredRetention] - 목표 기억률
 * @param {readonly number[]} [parameters] - FSRS 파라미터
 * @returns {number} 1~36500 사이의 정수 일수
 */
function calculateFsrsIntervalDays(
  stability,
  desiredRetention = FSRS_DESIRED_RETENTION,
  parameters = FSRS6_DEFAULT_PARAMETERS
) {
  if (
    typeof stability !== "number" ||
    !Number.isFinite(stability) ||
    stability <= 0
  ) {
    return 1;
  }
  const retention =
    typeof desiredRetention === "number" &&
    Number.isFinite(desiredRetention) &&
    desiredRetention > 0 &&
    desiredRetention < 1
      ? desiredRetention
      : FSRS_DESIRED_RETENTION;
  const { decay, factor } = getFsrsCurveConstants(parameters);
  const raw =
    (stability / factor) * (Math.pow(retention, 1 / decay) - 1);
  if (!Number.isFinite(raw)) {
    return FSRS_MAX_INTERVAL_DAYS;
  }
  return Math.min(
    FSRS_MAX_INTERVAL_DAYS,
    Math.max(1, Math.round(raw))
  );
}

/**
 * 등급(G)에 따른 초기 안정성을 반환합니다.
 * @param {number} grade - 1: Again, 2: Hard, 3: Good, 4: Easy
 * @param {readonly number[]} [parameters] - FSRS 파라미터
 * @returns {number} 초기 안정성
 */
function getFsrsInitialStability(
  grade,
  parameters = FSRS6_DEFAULT_PARAMETERS
) {
  const index = Math.min(3, Math.max(0, grade - 1));
  return parameters[index];
}

/**
 * 등급(G)에 따른 초기 난이도를 계산합니다.
 * @param {number} grade - 1: Again, 2: Hard, 3: Good, 4: Easy
 * @param {readonly number[]} [parameters] - FSRS 파라미터
 * @returns {number} 초기 난이도 (보정 전)
 */
function getFsrsInitialDifficulty(
  grade,
  parameters = FSRS6_DEFAULT_PARAMETERS
) {
  return parameters[4] - Math.exp(parameters[5] * (grade - 1)) + 1;
}

/**
 * 복습 등급에 따른 난이도 D를 갱신합니다. (선형 감쇠 + 평균 회귀)
 * @param {number} difficulty - 현재 난이도
 * @param {number} grade - 1: Again, 2: Hard, 3: Good, 4: Easy
 * @param {readonly number[]} [parameters] - FSRS 파라미터
 * @returns {number} 갱신된 난이도 (1~10)
 */
function getNextFsrsDifficulty(
  difficulty,
  grade,
  parameters = FSRS6_DEFAULT_PARAMETERS
) {
  const lastD = clampNumber(difficulty, FSRS_D_MIN, FSRS_D_MAX);
  const deltaD = -parameters[6] * (grade - 3);
  const damped = lastD + ((10 - lastD) * deltaD) / 9;
  const target = getFsrsInitialDifficulty(4, parameters);
  const reverted =
    parameters[7] * (target - damped) + damped;
  return clampNumber(reverted, FSRS_D_MIN, FSRS_D_MAX);
}

/**
 * 성공(Again 제외) 복습 후 안정성을 계산합니다.
 * @param {number} lastS - 이전 안정성
 * @param {number} lastD - 이전 난이도
 * @param {number} retrievability - 복습 시점의 회상 확률
 * @param {number} grade - 2: Hard, 3: Good, 4: Easy
 * @param {readonly number[]} [parameters] - FSRS 파라미터
 * @returns {number} 갱신된 안정성
 */
function getFsrsStabilityAfterSuccess(
  lastS,
  lastD,
  retrievability,
  grade,
  parameters = FSRS6_DEFAULT_PARAMETERS
) {
  const hardPenalty = grade === 2 ? parameters[15] : 1;
  const easyBonus = grade === 4 ? parameters[16] : 1;
  const growth =
    Math.exp(parameters[8]) *
      (11 - lastD) *
      Math.pow(lastS, -parameters[9]) *
      (Math.exp((1 - retrievability) * parameters[10]) - 1) *
      hardPenalty *
      easyBonus +
    1;
  return lastS * growth;
}

/**
 * 실패(Again) 복습 후 안정성을 계산합니다.
 * @param {number} lastS - 이전 안정성
 * @param {number} lastD - 이전 난이도
 * @param {number} retrievability - 복습 시점의 회상 확률
 * @param {readonly number[]} [parameters] - FSRS 파라미터
 * @returns {number} 갱신된 안정성
 */
function getFsrsStabilityAfterFailure(
  lastS,
  lastD,
  retrievability,
  parameters = FSRS6_DEFAULT_PARAMETERS
) {
  const newS =
    parameters[11] *
    Math.pow(lastD, -parameters[12]) *
    (Math.pow(lastS + 1, parameters[13]) - 1) *
    Math.exp((1 - retrievability) * parameters[14]);
  const minS =
    lastS / Math.exp(parameters[17] * parameters[18]);
  return Math.min(newS, minS);
}

/**
 * 같은 날(delta_t = 0) 복습 후 안정성을 계산합니다.
 * @param {number} lastS - 이전 안정성
 * @param {number} grade - 복습 등급
 * @param {readonly number[]} [parameters] - FSRS 파라미터
 * @returns {number} 갱신된 안정성
 */
function getFsrsShortTermStability(
  lastS,
  grade,
  parameters = FSRS6_DEFAULT_PARAMETERS
) {
  const sinc =
    Math.exp(parameters[17] * (grade - 3 + parameters[18])) *
    Math.pow(lastS, -parameters[19]);
  const ratio = grade >= 2 ? Math.max(1, sinc) : sinc;
  return lastS * ratio;
}

/**
 * 마지막 FSRS 복습 이후 경과한 정수 일수를 계산합니다.
 * 음수·NaN·미래 시각은 0일로 보정합니다.
 * @param {number} nowMs - 현재 시각 (ms)
 * @param {string | null | undefined} lastReviewAt - 마지막 복습 시각
 * @returns {number} 0 이상의 정수 일수
 */
function calculateElapsedDays(nowMs, lastReviewAt) {
  if (!Number.isFinite(nowMs) || !isValidIsoDate(lastReviewAt)) {
    return 0;
  }
  const diffDays = (nowMs - Date.parse(lastReviewAt)) / DAY_MS;
  if (!Number.isFinite(diffDays) || diffDays <= 0) {
    return 0;
  }
  // 공식 fsrs-rs 구현과 동일하게 경과 일수를 반올림합니다.
  return Math.round(diffDays);
}

/**
 * 구 진도에 복습 이력(인출 기록)이 있는지 판단합니다.
 * 플래시카드 노출만 있는 기록은 신규 단어와 동일하게 취급합니다.
 * @param {Record<string, any>} progress - 진도 객체
 * @returns {boolean} 복습 이력 존재 여부
 */
function hasLegacyRetrievalHistory(progress) {
  const repetitions = Number.isFinite(progress.repetitions)
    ? progress.repetitions
    : 0;
  const correctCount = Number.isFinite(progress.correctCount)
    ? progress.correctCount
    : 0;
  const wrongCount = Number.isFinite(progress.wrongCount)
    ? progress.wrongCount
    : 0;
  const intervalDays = Number.isFinite(progress.intervalDays)
    ? progress.intervalDays
    : 0;
  return (
    repetitions > 0 ||
    correctCount > 0 ||
    wrongCount > 0 ||
    intervalDays > 0 ||
    progress.isMastered === true
  );
}

/**
 * 진도 객체에서 FSRS 기억 상태를 해석합니다. 구 레코드는 읽기 전용으로 시딩합니다.
 * @param {Record<string, any> | null | undefined} progress - 진도 객체
 * @param {{ graduationIntervalDays: number, graduationStreak: number, maintenanceIntervalDays: number, wrongRetryIntervalDays: number }} srs - SRS 설정
 * @returns {{
 *   initialized: boolean,
 *   stability: number,
 *   difficulty: number,
 *   state: string,
 *   lapses: number,
 *   lastReviewAt: string | null
 * }} 해석된 FSRS 상태
 */
function resolveFsrsMemory(progress, srs) {
  const source = progress && typeof progress === "object" ? progress : {};
  const hasStoredState =
    typeof source.fsrsStability === "number" &&
    Number.isFinite(source.fsrsStability) &&
    source.fsrsStability > 0 &&
    typeof source.fsrsDifficulty === "number" &&
    Number.isFinite(source.fsrsDifficulty);

  if (hasStoredState) {
    return {
      initialized: true,
      stability: clampNumber(source.fsrsStability, FSRS_S_MIN, FSRS_S_MAX),
      difficulty: clampNumber(source.fsrsDifficulty, FSRS_D_MIN, FSRS_D_MAX),
      state: FSRS_VALID_STATES.has(source.fsrsState)
        ? source.fsrsState
        : "review",
      lapses:
        Number.isInteger(source.fsrsLapses) && source.fsrsLapses >= 0
          ? source.fsrsLapses
          : Number.isFinite(source.wrongCount)
            ? Math.max(0, Math.trunc(source.wrongCount))
            : 0,
      lastReviewAt: isValidIsoDate(source.fsrsLastReviewAt)
        ? source.fsrsLastReviewAt
        : isValidIsoDate(source.lastStudiedAt)
          ? source.lastStudiedAt
          : null,
    };
  }

  if (hasLegacyRetrievalHistory(source)) {
    const legacyInterval =
      typeof source.intervalDays === "number" &&
      Number.isFinite(source.intervalDays) &&
      source.intervalDays > 0
        ? source.intervalDays
        : 0;
    const stability = clampNumber(
      legacyInterval > 0
        ? legacyInterval
        : source.isMastered
          ? srs.maintenanceIntervalDays
          : 1,
      FSRS_S_MIN,
      FSRS_S_MAX
    );
    const wrongCount = Number.isFinite(source.wrongCount)
      ? Math.max(0, Math.trunc(source.wrongCount))
      : 0;
    const correctCount = Number.isFinite(source.correctCount)
      ? Math.max(0, Math.trunc(source.correctCount))
      : 0;
    const total = wrongCount + correctCount;
    // 구 레코드에는 D가 없으므로 오답률 기반의 이관용 근사치를 사용합니다.
    const difficulty = clampNumber(
      total > 0 ? 5 + 4 * (wrongCount / total) : 5,
      FSRS_D_MIN,
      FSRS_D_MAX
    );
    return {
      initialized: true,
      stability,
      difficulty,
      state: "review",
      lapses: wrongCount,
      lastReviewAt: isValidIsoDate(source.lastStudiedAt)
        ? source.lastStudiedAt
        : null,
    };
  }

  return {
    initialized: false,
    stability: 0,
    difficulty: 0,
    state: "new",
    lapses:
      Number.isInteger(source.fsrsLapses) && source.fsrsLapses > 0
        ? source.fsrsLapses
        : 0,
    lastReviewAt: null,
  };
}

/**
 * FSRS-6 등급/경과일에 따라 기억 상태를 갱신합니다.
 * @param {{ initialized: boolean, stability: number, difficulty: number, state: string, lapses: number, lastReviewAt: string | null }} memory - 기존 상태
 * @param {number} grade - 1: Again, 2: Hard, 3: Good, 4: Easy
 * @param {number} elapsedDays - 경과 일수
 * @returns {{ stability: number, difficulty: number, state: "learning" | "review" | "relearning", lapses: number }} 갱신 상태
 */
function updateFsrsMemory(memory, grade, elapsedDays) {
  let stability;
  let difficulty;

  if (!memory.initialized) {
    stability = clampNumber(
      getFsrsInitialStability(grade),
      FSRS_S_MIN,
      FSRS_S_MAX
    );
    difficulty = clampNumber(
      getFsrsInitialDifficulty(grade),
      FSRS_D_MIN,
      FSRS_D_MAX
    );
  } else {
    const lastS = clampNumber(memory.stability, FSRS_S_MIN, FSRS_S_MAX);
    const lastD = clampNumber(memory.difficulty, FSRS_D_MIN, FSRS_D_MAX);
    const retrievability = calculateRetrievability(lastS, elapsedDays);
    const safety = getFsrsStabilityAfterSuccess(
      lastS,
      lastD,
      retrievability,
      grade
    );
    const failure = getFsrsStabilityAfterFailure(
      lastS,
      lastD,
      retrievability
    );
    let nextS = grade === 1 ? failure : safety;
    if (elapsedDays === 0) {
      nextS = getFsrsShortTermStability(lastS, grade);
    }
    stability = clampNumber(nextS, FSRS_S_MIN, FSRS_S_MAX);
    difficulty = getNextFsrsDifficulty(lastD, grade);
  }

  let state;
  if (grade === 1) {
    state =
      memory.state === "review" || memory.state === "relearning"
        ? "relearning"
        : "learning";
  } else {
    state = "review";
  }

  return {
    stability,
    difficulty,
    state,
    lapses: memory.lapses + (grade === 1 ? 1 : 0),
  };
}

const HANGUL_SYLLABLE_START = 0xac00;
const HANGUL_SYLLABLE_END = 0xd7a3;
const HANGUL_CHOSEONG_LIST = [
  "ㄱ", "ㄲ", "ㄴ", "ㄷ", "ㄸ", "ㄹ", "ㅁ", "ㅂ", "ㅃ",
  "ㅅ", "ㅆ", "ㅇ", "ㅈ", "ㅉ", "ㅊ", "ㅋ", "ㅌ", "ㅍ", "ㅎ",
];

/**
 * 한글 음절 1글자의 초성을 추출합니다. 한글 음절이 아니면 원래 문자를 반환합니다.
 * @param {string} ch - 단일 문자
 * @returns {string} 초성 또는 원본 문자
 */
function toHangulChoseong(ch) {
  const code = ch.charCodeAt(0);
  if (code < HANGUL_SYLLABLE_START || code > HANGUL_SYLLABLE_END) {
    return ch;
  }
  const index = Math.floor((code - HANGUL_SYLLABLE_START) / 588);
  return HANGUL_CHOSEONG_LIST[index] ?? ch;
}

/**
 * 1차 퀴즈를 시작할 수 있는지(스테이지 해금 및 히든 메뉴 선행 조건) 판정합니다.
 * @param {import("../models/types.js").StageRecord} stage - 대상 스테이지 레코드
 * @param {import("../models/types.js").AppSettings} settings - 앱 설정
 * @returns {{ allowed: boolean, reason: string }} 시작 가능 여부와 불가 사유
 * @throws {TypeError} 인자 타입이 올바르지 않을 때 발생
 */
export function canStartFirstQuiz(stage, settings) {
  if (!stage || typeof stage !== "object") {
    throw new TypeError("stage 객체가 필요합니다.");
  }
  if (!settings || typeof settings !== "object") {
    throw new TypeError("settings 객체가 필요합니다.");
  }

  if (!stage.isUnlocked) {
    return {
      allowed: false,
      reason: "이전 스테이지를 먼저 클리어해야 이 스테이지를 진행할 수 있습니다.",
    };
  }

  if (settings.requireFlashcardBeforeQuiz && !stage.isFlashcardCompleted) {
    return {
      allowed: false,
      reason: "플래시카드 10개를 먼저 모두 숙지해야 1차 퀴즈가 해금됩니다.",
    };
  }

  return { allowed: true, reason: "" };
}

/**
 * 정답 수와 전체 문항 수로 백분율 정답률(0~100 정수)을 계산합니다.
 * @param {number} correctCount - 맞힌 문항 수
 * @param {number} totalCount - 전체 문항 수
 * @returns {number} 반올림된 정답률 (0~100)
 * @throws {RangeError} 문항 수 범위가 잘못되었을 때 발생
 */
export function calculateAccuracyPercent(correctCount, totalCount) {
  if (!Number.isInteger(totalCount) || totalCount < 1) {
    throw new RangeError("totalCount는 1 이상의 정수여야 합니다.");
  }
  if (
    !Number.isInteger(correctCount) ||
    correctCount < 0 ||
    correctCount > totalCount
  ) {
    throw new RangeError("correctCount는 0 이상 totalCount 이하의 정수여야 합니다.");
  }

  return Math.round((correctCount / totalCount) * 100);
}

/**
 * 스테이지 클리어 시 획득할 별점(1~3)을 계산합니다.
 * @param {number} firstRate - 1차 퀴즈 정답률 (0~100)
 * @param {number} cumulativeRate - 누적 퀴즈 정답률 (0~100)
 * @param {boolean} hasCumulativeQuiz - 누적 퀴즈 포함 여부
 * @returns {number} 별점 (1~3)
 * @throws {RangeError} 정답률이 0~100 범위를 벗어날 때 발생
 */
export function calculateStars(firstRate, cumulativeRate, hasCumulativeQuiz) {
  if (
    typeof firstRate !== "number" ||
    Number.isNaN(firstRate) ||
    firstRate < 0 ||
    firstRate > 100
  ) {
    throw new RangeError("firstRate는 0~100 사이의 숫자여야 합니다.");
  }
  if (
    typeof cumulativeRate !== "number" ||
    Number.isNaN(cumulativeRate) ||
    cumulativeRate < 0 ||
    cumulativeRate > 100
  ) {
    throw new RangeError("cumulativeRate는 0~100 사이의 숫자여야 합니다.");
  }

  const effectiveRate = hasCumulativeQuiz
    ? Math.round((firstRate + cumulativeRate) / 2)
    : Math.round(firstRate);

  if (effectiveRate >= 95) {
    return 3;
  }
  if (effectiveRate >= 88) {
    return 2;
  }
  return 1;
}

/**
 * 1차 퀴즈 결과를 반영하여 스테이지 상태와 누적 퀴즈/다음 스테이지 해금 여부를 계산합니다.
 * @param {import("../models/types.js").StageRecord} stage - 현재 스테이지
 * @param {number} correctCount - 1차 퀴즈 정답 수
 * @param {number} totalCount - 1차 퀴즈 전체 문항 수
 * @param {boolean} hasPreviousClearedStages - 이전에 클리어한 스테이지가 존재하는지 여부
 * @param {import("../models/types.js").AppSettings} settings - 앱 설정
 * @returns {{
 *   updatedStage: import("../models/types.js").StageRecord,
 *   accuracyPercent: number,
 *   passed: boolean,
 *   needsCumulativeQuiz: boolean,
 *   shouldUnlockNextStage: boolean
 * }} 1차 퀴즈 판정 결과
 */
export function evaluateFirstQuizOutcome(
  stage,
  correctCount,
  totalCount,
  hasPreviousClearedStages,
  settings
) {
  if (!stage || typeof stage !== "object") {
    throw new TypeError("stage 객체가 필요합니다.");
  }
  if (!settings || typeof settings !== "object") {
    throw new TypeError("settings 객체가 필요합니다.");
  }

  const accuracyPercent = calculateAccuracyPercent(correctCount, totalCount);
  // 표시/저장 정답률은 반올림하지만, 통과 판정은 실제 비율을 정확히 비교합니다.
  const passed =
    correctCount * 100 >= settings.firstQuizPassPercent * totalCount;
  const needsCumulativeQuiz = passed && Boolean(hasPreviousClearedStages);
  const clearsImmediately = passed && !hasPreviousClearedStages;

  const earnedStars = clearsImmediately
    ? calculateStars(accuracyPercent, 0, false)
    : 0;

  /** @type {import("../models/types.js").StageRecord} */
  const updatedStage = {
    ...stage,
    itemIds: [...stage.itemIds],
    bestFirstRate: Math.max(stage.bestFirstRate, accuracyPercent),
    isFirstQuizPassed: stage.isFirstQuizPassed || passed,
    isCleared: stage.isCleared || clearsImmediately,
    stars: Math.max(stage.stars, earnedStars),
  };

  return {
    updatedStage,
    accuracyPercent,
    passed,
    needsCumulativeQuiz,
    shouldUnlockNextStage: clearsImmediately,
  };
}

/**
 * 누적 퀴즈 결과를 반영하여 스테이지 최종 클리어 및 다음 스테이지 해금 여부를 계산합니다.
 * 별점 계산의 1차 퀴즈 기준은 스테이지에 저장된 최고 정답률(`stage.bestFirstRate`)을 사용합니다.
 * @param {import("../models/types.js").StageRecord} stage - 현재 스테이지
 * @param {number} correctCount - 누적 퀴즈 정답 수
 * @param {number} totalCount - 누적 퀴즈 전체 문항 수
 * @param {import("../models/types.js").AppSettings} settings - 앱 설정
 * @returns {{
 *   updatedStage: import("../models/types.js").StageRecord,
 *   accuracyPercent: number,
 *   passed: boolean,
 *   shouldUnlockNextStage: boolean
 * }} 누적 퀴즈 판정 결과
 */
export function evaluateCumulativeQuizOutcome(
  stage,
  correctCount,
  totalCount,
  settings
) {
  if (!stage || typeof stage !== "object") {
    throw new TypeError("stage 객체가 필요합니다.");
  }
  if (!settings || typeof settings !== "object") {
    throw new TypeError("settings 객체가 필요합니다.");
  }

  const accuracyPercent = calculateAccuracyPercent(correctCount, totalCount);
  const wrongCount = totalCount - correctCount;
  const passed =
    wrongCount <= resolveCumulativeAllowedWrongCount(settings, totalCount);
  const earnedStars = passed
    ? calculateStars(stage.bestFirstRate, accuracyPercent, true)
    : 0;

  /** @type {import("../models/types.js").StageRecord} */
  const updatedStage = {
    ...stage,
    itemIds: [...stage.itemIds],
    bestCumulativeRate: Math.max(stage.bestCumulativeRate, accuracyPercent),
    isCleared: stage.isCleared || passed,
    stars: Math.max(stage.stars, earnedStars),
  };

  return {
    updatedStage,
    accuracyPercent,
    passed,
    shouldUnlockNextStage: passed,
  };
}

/**
 * 단어의 누적 오답 횟수와 연속 정답 수를 바탕으로 출제 가중치를 계산합니다.
 * 많이 틀린 단어일수록 높은 가중치를 받아 누적 퀴즈에서 자주 출제됩니다.
 * @param {import("../models/types.js").WordProgress | undefined | null} progress - 단어 학습 진도
 * @param {number} wrongWeightMultiplier - 오답 가중치 배수 (0 이상)
 * @returns {number} 최소 0.5 이상의 가중치
 * @throws {RangeError} 배수가 음수이거나 숫자가 아닐 때 발생
 */
export function calculateWordWeight(progress, wrongWeightMultiplier) {
  if (
    typeof wrongWeightMultiplier !== "number" ||
    Number.isNaN(wrongWeightMultiplier) ||
    wrongWeightMultiplier < 0
  ) {
    throw new RangeError("wrongWeightMultiplier는 0 이상의 숫자여야 합니다.");
  }

  if (!progress) {
    return 1.0;
  }

  // 오답이 쌓일수록 완만하게 증가시키고 상한으로 특정 단어의 독주를 막습니다.
  const rawWeight =
    1.0 +
    Math.sqrt(Math.max(0, progress.wrongCount)) * wrongWeightMultiplier -
    progress.streak * STREAK_WEIGHT_DECAY;

  const clamped = Math.min(MAX_WORD_WEIGHT, Math.max(MIN_WORD_WEIGHT, rawWeight));
  return Math.round(clamped * 10000) / 10000;
}

/**
 * 클리어한 이전 스테이지들의 단어 풀에서 오답 가중치 비복원 랜덤 추출을 수행합니다.
 * @param {import("../models/types.js").VocabularyItem[]} poolItems - 누적 후보 단어 목록
 * @param {Map<string, import("../models/types.js").WordProgress> | Record<string, import("../models/types.js").WordProgress>} progressSource - 단어별 진도 맵
 * @param {number} targetCount - 출제 목표 문항 수
 * @param {number} wrongWeightMultiplier - 오답 가중치 배수
 * @param {() => number} [randomFn] - 0 이상 1 미만 난수 함수
 * @param {{ nowMs?: number, settings?: import("../models/types.js").AppSettings | null }} [options] - 현재 시각 및 SRS 설정
 * @returns {import("../models/types.js").VocabularyItem[]} 중복 없이 추출된 누적 문제 단어 목록
 * @throws {TypeError | RangeError} 후보 풀이 비어 있거나 파라미터가 잘못되었을 때 발생
 */
export function pickCumulativeItems(
  poolItems,
  progressSource,
  targetCount,
  wrongWeightMultiplier,
  randomFn = Math.random,
  options = {}
) {
  if (!Array.isArray(poolItems) || poolItems.length === 0) {
    throw new RangeError("누적 퀴즈를 출제할 이전 스테이지 단어가 없습니다.");
  }
  if (!Number.isInteger(targetCount) || targetCount < 1) {
    throw new RangeError("targetCount는 1 이상의 정수여야 합니다.");
  }
  if (typeof randomFn !== "function") {
    throw new TypeError("randomFn은 함수여야 합니다.");
  }

  const getProgress = (itemId) => {
    if (progressSource instanceof Map) {
      return progressSource.get(itemId) ?? null;
    }
    if (progressSource && typeof progressSource === "object") {
      return progressSource[itemId] ?? null;
    }
    return null;
  };

  const nowMs =
    options && typeof options.nowMs === "number" ? options.nowMs : Date.now();
  const srs = resolveSrsSettings(options ? options.settings : null);

  const candidates = poolItems.map((item) => {
    const progress = getProgress(item.id);
    const dueMs =
      progress && typeof progress.dueAt === "string"
        ? Date.parse(progress.dueAt)
        : NaN;
    const memory = resolveFsrsMemory(progress, srs);

    let retrievability = 0;
    let isDue = true;
    if (
      progress &&
      memory.initialized &&
      isValidIsoDate(memory.lastReviewAt)
    ) {
      const elapsedDays = calculateElapsedDays(nowMs, memory.lastReviewAt);
      retrievability = calculateRetrievability(memory.stability, elapsedDays);
      // 오답 직후(learning/relearning) 설정된 재출제 유예 기간이 남아 있으면 dueAt을 존중하고,
      // 일반 review 상태는 기한 경과 또는 목표 기억률(0.90) 이하일 때 우선 출제합니다.
      const dueByDate = !Number.isFinite(dueMs) || dueMs <= nowMs;
      const inRetryGracePeriod =
        (memory.state === "learning" || memory.state === "relearning") &&
        Number.isFinite(dueMs) &&
        dueMs > nowMs;
      isDue = inRetryGracePeriod
        ? false
        : dueByDate || retrievability <= FSRS_DESIRED_RETENTION;
    }

    // 기억률이 낮을수록 최대 2배까지 출제 가중치를 높입니다. (신규/시딩 불가 단어는 R=0)
    const retrievabilityFactor = 1 + (1 - clampNumber(retrievability, 0, 1));
    const weight = Math.max(
      0.0001,
      calculateWordWeight(progress, wrongWeightMultiplier) *
        retrievabilityFactor
    );

    return { item, progress, weight, dueMs, isDue };
  });

  const pickCount = Math.min(targetCount, candidates.length);

  /**
   * 주어진 후보들에서 가중치 비복원 샘플링으로 문항을 뽑습니다.
   * @param {Array<{ item: import("../models/types.js").VocabularyItem, progress: unknown, weight: number, dueMs: number, isDue: boolean }>} pool - 후보 목록
   * @param {number} count - 뽑을 개수
   * @returns {Array<{ item: import("../models/types.js").VocabularyItem, progress: unknown, weight: number, dueMs: number, isDue: boolean }>} 뽑힌 후보
   */
  const weightedSample = (pool, count) => {
    const remaining = [...pool];
    /** @type {Array<{ item: import("../models/types.js").VocabularyItem, progress: unknown, weight: number, dueMs: number, isDue: boolean }>} */
    const picked = [];
    for (let i = 0; i < count && remaining.length > 0; i += 1) {
      let totalWeight = 0;
      for (const entry of remaining) {
        totalWeight += entry.weight;
      }
      const threshold = randomFn() * totalWeight;
      let cumulative = 0;
      let chosenIndex = remaining.length - 1;
      for (let idx = 0; idx < remaining.length; idx += 1) {
        cumulative += remaining[idx].weight;
        if (cumulative >= threshold) {
          chosenIndex = idx;
          break;
        }
      }
      picked.push(remaining[chosenIndex]);
      remaining.splice(chosenIndex, 1);
    }
    return picked;
  };

  // 복습 기한 또는 기억률 기준으로 due인 단어를 우선 출제하고,
  // 부족하면 future 후보에서 오답·기억률 가중 랜덤으로 보충합니다.
  const dueCandidates = candidates.filter((c) => c.isDue);
  /** @type {Array<{ item: import("../models/types.js").VocabularyItem, progress: unknown, weight: number, dueMs: number, isDue: boolean }>} */
  let selectedCandidates;

  if (dueCandidates.length >= pickCount) {
    selectedCandidates = weightedSample(dueCandidates, pickCount);
  } else {
    const futureCandidates = candidates.filter((c) => !c.isDue);
    selectedCandidates = [
      ...dueCandidates,
      ...weightedSample(futureCandidates, pickCount - dueCandidates.length),
    ];
  }

  return selectedCandidates.map((c) => c.item);
}

/**
 * 단어 목록을 지정된 출제 방향("mixed" | "ko_to_en" | "en_to_ko")의 퀴즈 문항 배열로 변환합니다.
 * "mixed" 모드에서는 두 방향을 균형 있게 배정한 뒤 순서를 다시 섞습니다.
 * @param {import("../models/types.js").VocabularyItem[]} items - 출제할 단어 목록
 * @param {boolean} isCumulative - 누적 퀴즈 여부
 * @param {() => number} [randomFn] - 난수 함수
 * @param {import("../models/types.js").QuizDirectionMode} [directionMode] - 출제 방향 모드 (기본값: "mixed")
 * @returns {import("../models/types.js").QuizQuestion[]} 생성된 퀴즈 문항 목록
 * @throws {RangeError | TypeError} 단어 목록이 비어 있거나 방향 모드가 잘못되었을 때 발생
 */
export function buildQuizQuestions(
  items,
  isCumulative,
  randomFn = Math.random,
  directionMode = "mixed"
) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new RangeError("퀴즈 문항을 생성할 단어가 최소 1개 이상 필요합니다.");
  }
  if (
    directionMode !== "mixed" &&
    directionMode !== "ko_to_en" &&
    directionMode !== "en_to_ko"
  ) {
    throw new TypeError(
      'directionMode는 "mixed", "ko_to_en", "en_to_ko" 중 하나여야 합니다.'
    );
  }

  const shuffledItems = shuffleArray(items, randomFn);

  /** @type {import("../models/types.js").QuestionDirection[]} */
  let directions;
  if (directionMode === "ko_to_en" || directionMode === "en_to_ko") {
    directions = shuffledItems.map(() => directionMode);
  } else {
    const startWithKoToEn = randomFn() < 0.5;
    const assigned = shuffledItems.map((_, idx) =>
      (idx + (startWithKoToEn ? 0 : 1)) % 2 === 0 ? "ko_to_en" : "en_to_ko"
    );
    directions = shuffleArray(assigned, randomFn);
  }

  return shuffledItems.map((item, idx) => ({
    itemId: item.id,
    direction: directions[idx],
    promptKorean: item.korean,
    expectedEnglish: item.english,
    itemType: item.itemType,
    phonetic: item.phonetic,
    exampleEn: item.exampleEn,
    isCumulative: Boolean(isCumulative),
  }));
}

/**
 * 한글→영어 스펠링 타이핑 시 막히는 학생을 위한 단계별 마스킹 힌트를 생성합니다.
 * @param {string} expectedEnglish - 정답 영어 단어/관용구
 * @param {1 | 2} [hintLevel] - 1: 모음을 제외한 자음만 띄엄띄엄 공개(연속 공개 없음), 2: 단어 앞 절반 공개
 * @returns {string} 마스킹된 힌트 문자열 (예: "b _ _ v _ (5글자)")
 * @throws {TypeError | RangeError} 입력 문자열이 비어 있거나 힌트 레벨이 유효하지 않을 때 발생
 */
export function buildTypingHint(expectedEnglish, hintLevel = 1) {
  if (typeof expectedEnglish !== "string" || expectedEnglish.trim() === "") {
    throw new TypeError("expectedEnglish는 비어 있지 않은 문자열이어야 합니다.");
  }
  if (hintLevel !== 1 && hintLevel !== 2) {
    throw new RangeError("hintLevel은 1 또는 2여야 합니다.");
  }

  const tokens = expectedEnglish.trim().split(/\s+/);
  let totalLetters = 0;

  const maskedTokens = tokens.map((token) => {
    const charCount = Array.from(token).length;
    totalLetters += charCount;
    if (charCount <= 1) {
      return "_";
    }

    // 1단계 힌트는 모음을 제외한 자음만, 연속되지 않게 띄엄띄엄 공개합니다.
    // (예: brave -> b _ _ v _, achieve -> _ c _ _ _ v _)
    if (hintLevel === 1) {
      let prevRevealed = false;
      const consonantChars = Array.from(token).map((ch) => {
        if (ch === "-" || ch === "'") {
          prevRevealed = false;
          return ch;
        }
        if (!/[aeiou]/i.test(ch) && !prevRevealed) {
          prevRevealed = true;
          return ch;
        }
        prevRevealed = false;
        return "_";
      });
      return consonantChars.join(" ");
    }

    const revealCount = Math.max(1, Math.ceil(charCount / 2));

    const chars = Array.from(token).map((ch, idx) => {
      if (idx < revealCount || ch === "-" || ch === "'") {
        return ch;
      }
      return "_";
    });
    return chars.join(" ");
  });

  const lengthSummary =
    tokens.length > 1
      ? `(${tokens.length}단어, ${totalLetters}글자)`
      : `(${totalLetters}글자)`;

  return `${maskedTokens.join("   ")} ${lengthSummary}`;
}

/**
 * 한국어 뜻 문자열에서 앞쪽 대표 뜻 1개를 정제해 추출합니다.
 * @param {string} rawKorean - 원본 한국어 뜻 문자열
 * @returns {string} 기호·보조사 접두가 제거된 대표 뜻
 */
function extractPrimaryKoreanMeaning(rawKorean) {
  const firstSegment = rawKorean.split(/[;,\/]/)[0] ?? rawKorean;
  const cleaned = firstSegment
    .replace(/\([^)]*\)/g, " ")
    .replace(/^(?:~|\.\.\.)\s*(?:에게|으로|에서|부터|까지|처럼|보다|을|를|이|가|의|에|와|과|로)?\s*/g, "")
    .replace(/~/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || firstSegment.trim();
}

/**
 * 누적 퀴즈에서 통과 가능한 오답 수를 설정에서 결정합니다.
 * 새 설정(cumulativeAllowedWrongCount)이 있으면 그 값을 우선하고,
 * 구 설정처럼 필드가 없으면 기존 정답률 기준으로 문항 수에서 환산합니다.
 * @param {import("../models/types.js").AppSettings} settings - 앱 설정
 * @param {number} totalCount - 실제 출제된 누적 문항 수
 * @returns {number} 허용 오답 수
 */
export function resolveCumulativeAllowedWrongCount(settings, totalCount) {
  const hasValidTotal = Number.isInteger(totalCount) && totalCount >= 0;
  if (Number.isInteger(settings.cumulativeAllowedWrongCount)) {
    const allowed = Math.max(0, settings.cumulativeAllowedWrongCount);
    return hasValidTotal ? Math.min(allowed, totalCount) : allowed;
  }
  const derived = Math.max(
    0,
    Math.round((totalCount * (100 - settings.cumulativeQuizPassPercent)) / 100)
  );
  return hasValidTotal ? Math.min(derived, totalCount) : derived;
}

/**
 * 영어→한국어 뜻 타이핑 시 사용할 1단계(첫 글자 초성) / 2단계(앞 절반 + 초성) 힌트를 생성합니다.
 * 1단계는 영어 첫 글자 힌트와 동일한 규칙을 따릅니다. 각 어절의 첫 글자 초성만 공개하고
 * 나머지 글자는 "_"로 가립니다 (예: "성취하다" → "ㅅ _ _ _").
 * @param {string} expectedKorean - 정답 한국어 뜻
 * @param {1 | 2} [hintLevel] - 1: 첫 글자 초성 힌트, 2: 앞 절반 음절 공개 + 나머지 초성
 * @returns {string} 한국어 힌트 문자열 (예: "ㅅ _ _ _ (4글자)")
 * @throws {TypeError | RangeError} 입력이 비어 있거나 힌트 레벨이 유효하지 않을 때 발생
 */
export function buildKoreanTypingHint(expectedKorean, hintLevel = 1) {
  if (typeof expectedKorean !== "string" || expectedKorean.trim() === "") {
    throw new TypeError("expectedKorean은 비어 있지 않은 문자열이어야 합니다.");
  }
  if (hintLevel !== 1 && hintLevel !== 2) {
    throw new RangeError("hintLevel은 1 또는 2여야 합니다.");
  }

  const primary = extractPrimaryKoreanMeaning(expectedKorean);
  const tokens = primary.split(/\s+/).filter((t) => t.length > 0);
  let totalChars = 0;

  const maskedTokens = tokens.map((token) => {
    const chars = Array.from(token);
    totalChars += chars.length;

    if (hintLevel === 1) {
      return chars
        .map((ch, idx) =>
          idx === 0 || ch === "-" || ch === "'"
            ? toHangulChoseong(ch)
            : "_"
        )
        .join(" ");
    }

    const revealCount = Math.max(1, Math.ceil(chars.length / 2));

    return chars
      .map((ch, idx) => (idx < revealCount ? ch : toHangulChoseong(ch)))
      .join(" ");
  });

  return `${maskedTokens.join("   ")} (${totalChars}글자)`;
}

/**
 * 영어 타이핑 답안을 채점용 표준 형식으로 정규화합니다.
 * 앞뒤/연속 공백, 대소문자, 모바일 스마트 아포스트로피(’→'), 끝 마침표를 정리합니다.
 * @param {string} text - 원본 입력 문자열
 * @returns {string} 정규화된 문자열
 * @throws {TypeError} 문자열이 아닐 때 발생
 */
export function normalizeEnglishAnswer(text) {
  if (typeof text !== "string") {
    throw new TypeError("답안은 문자열이어야 합니다.");
  }

  return text
    .trim()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "")
    .trim()
    .toLowerCase();
}

/**
 * 한국어 뜻 문자열을 공백/기호 없는 비교용 문자열로 정규화합니다.
 * @param {string} text - 원본 한국어 뜻
 * @returns {string} 정규화된 한국어 문자열
 * @throws {TypeError} 문자열이 아닐 때 발생
 */
export function normalizeKoreanMeaning(text) {
  if (typeof text !== "string") {
    throw new TypeError("한국어 답안은 문자열이어야 합니다.");
  }

  return text
    .trim()
    .replace(/[~()…]/g, "")
    .replace(/\s+/g, "")
    .replace(/[.!?]+/g, "")
    .toLowerCase();
}

/**
 * 단일 한국어 문자열에서 괄호·접두 조사·"하다" 어미를 정규화한 비교 후보 배열을 생성합니다.
 * @param {string} rawText - 원본 한국어 문자열
 * @returns {string[]} 정규화된 변형 문자열 배열
 */
function buildKoreanVariantsForSegment(rawText) {
  /** @type {Set<string>} */
  const variants = new Set();

  const candidateSources = [
    rawText.replace(/\([^)]*\)/g, " "),
    rawText.replace(/[()]/g, " "),
  ];

  for (const src of candidateSources) {
    const placeholderStripped = src.replace(
      /(?:~|\.\.\.)\s*(?:에게|으로|에서|부터|까지|처럼|보다|을|를|이|가|의|에|와|과|로)?\s*/g,
      ""
    );

    for (const variantText of [src, placeholderStripped]) {
      const compact = normalizeKoreanMeaning(variantText);
      if (compact.length > 0) {
        variants.add(compact);
        // 2음절 이상 어간 + "하다" (예: "성취하다" -> "성취") 허용
        if (compact.endsWith("하다") && compact.length >= 4) {
          variants.add(compact.slice(0, -2));
        }
      }
    }
  }

  return Array.from(variants);
}

/**
 * 정답 한국어 뜻 문자열("; , /" 구분 가능)에서 허용 가능한 정규화 변형 집합을 생성합니다.
 * @param {string} expectedKorean - 정답 한국어 문자열
 * @returns {string[]} 허용되는 정규화 문자열 배열
 */
function buildAcceptedKoreanVariants(expectedKorean) {
  /** @type {Set<string>} */
  const variants = new Set();

  const segments = expectedKorean
    .split(/[;,\/]/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  for (const segment of segments) {
    for (const v of buildKoreanVariantsForSegment(segment)) {
      variants.add(v);
    }
  }

  return Array.from(variants);
}

/**
 * 학생이 타이핑한 영어 답안을 정답과 비교 채점합니다.
 * 복수 표기("/" 또는 ";")가 있는 경우 어느 하나와 일치해도 정답으로 인정합니다.
 * @param {string} userInput - 학생의 입력 문자열
 * @param {string} expectedEnglish - 정답 영어 문자열
 * @returns {{
 *   isCorrect: boolean,
 *   isBlank: boolean,
 *   normalizedInput: string,
 *   acceptedAnswers: string[]
 * }} 채점 결과
 */
export function gradeTypingAnswer(userInput, expectedEnglish) {
  if (typeof userInput !== "string") {
    throw new TypeError("userInput은 문자열이어야 합니다.");
  }
  if (typeof expectedEnglish !== "string" || expectedEnglish.trim() === "") {
    throw new TypeError("expectedEnglish는 비어 있지 않은 문자열이어야 합니다.");
  }

  const normalizedInput = normalizeEnglishAnswer(userInput);
  const acceptedAnswers = expectedEnglish
    .split(/[\/;]/)
    .map((candidate) => normalizeEnglishAnswer(candidate))
    .filter((candidate) => candidate.length > 0);

  if (normalizedInput === "") {
    return {
      isCorrect: false,
      isBlank: true,
      normalizedInput,
      acceptedAnswers,
    };
  }

  const isCorrect = acceptedAnswers.includes(normalizedInput);
  return {
    isCorrect,
    isBlank: false,
    normalizedInput,
    acceptedAnswers,
  };
}

/**
 * 학생이 타이핑한 한국어 뜻을 유연하게 채점합니다.
 * 복수 뜻("; , /"), 괄호 메모("(공평)"), "~을/~와" 접두 기호, 띄어쓰기, 2글자 이상 명사+"하다" 어미를 허용합니다.
 * @param {string} userInput - 학생의 한국어 입력 문자열
 * @param {string} expectedKorean - 정답 한국어 뜻 문자열
 * @returns {{
 *   isCorrect: boolean,
 *   isBlank: boolean,
 *   normalizedInput: string,
 *   acceptedAnswers: string[]
 * }} 채점 결과
 */
export function gradeKoreanAnswer(userInput, expectedKorean) {
  if (typeof userInput !== "string") {
    throw new TypeError("userInput은 문자열이어야 합니다.");
  }
  if (typeof expectedKorean !== "string" || expectedKorean.trim() === "") {
    throw new TypeError("expectedKorean은 비어 있지 않은 문자열이어야 합니다.");
  }

  // 사용자가 복수 뜻을 구분자와 함께 입력한 경우에도 각 뜻을 분리해 채점합니다.
  const inputSegments = userInput
    .split(/[;,\/]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  /** @type {string[]} */
  const inputVariants = [];
  for (const segment of inputSegments) {
    for (const variant of buildKoreanVariantsForSegment(segment)) {
      if (!inputVariants.includes(variant)) {
        inputVariants.push(variant);
      }
    }
  }
  const normalizedInput = inputVariants[0] ?? "";
  const acceptedAnswers = buildAcceptedKoreanVariants(expectedKorean);

  if (inputVariants.length === 0) {
    return {
      isCorrect: false,
      isBlank: true,
      normalizedInput: "",
      acceptedAnswers,
    };
  }

  const isCorrect = inputVariants.some((variant) =>
    acceptedAnswers.includes(variant)
  );

  return {
    isCorrect,
    isBlank: false,
    normalizedInput,
    acceptedAnswers,
  };
}

/**
 * 퀴즈 또는 플래시카드 정오답 결과를 바탕으로 새 WordProgress 객체를 반환합니다.
 * @param {import("../models/types.js").WordProgress | null | undefined} currentProgress - 기존 진도 (없으면 초기화)
 * @param {string} itemId - 단어 ID
 * @param {boolean} isCorrect - 정답/숙지 여부
 * @param {string} [studiedAtIso] - 학습 시각 ISO 문자열
 * @returns {import("../models/types.js").WordProgress} 갱신된 새 WordProgress 객체
 */
/**
 * SRS 관련 설정을 기본값으로 보완합니다. 설정 객체가 없거나 필드가 누락된 경우에도 동작합니다.
 * @param {import("../models/types.js").AppSettings | null | undefined} settings - 앱 설정
 * @returns {{ graduationIntervalDays: number, graduationStreak: number, maintenanceIntervalDays: number, wrongRetryIntervalDays: number }} 보완된 SRS 설정
 */
export function resolveSrsSettings(settings) {
  return {
    graduationIntervalDays:
      settings && Number.isInteger(settings.srsGraduationIntervalDays)
        ? settings.srsGraduationIntervalDays
        : 35,
    graduationStreak:
      settings && Number.isInteger(settings.srsGraduationStreak)
        ? settings.srsGraduationStreak
        : 3,
    maintenanceIntervalDays:
      settings && Number.isInteger(settings.srsMaintenanceIntervalDays)
        ? settings.srsMaintenanceIntervalDays
        : 60,
    wrongRetryIntervalDays:
      settings && Number.isInteger(settings.wrongRetryIntervalDays)
        ? settings.wrongRetryIntervalDays
        : 1,
  };
}

/**
 * 구 기록처럼 SRS 필드가 없는 진도를 기본값으로 보완합니다.
 * @param {import("../models/types.js").WordProgress} progress - 기존 진도
 * @returns {import("../models/types.js").WordProgress} 보완된 진도 객체
 */
function normalizeProgressFields(progress) {
  const fallback = createWordProgress(progress.itemId);
  return {
    ...fallback,
    ...progress,
    repetitions:
      Number.isInteger(progress.repetitions)
        ? progress.repetitions
        : (progress.correctCount ?? 0) + (progress.wrongCount ?? 0),
    exposures: Number.isInteger(progress.exposures)
      ? progress.exposures
      : (Number.isInteger(progress.repetitions)
          ? progress.repetitions
          : (progress.correctCount ?? 0) + (progress.wrongCount ?? 0)),
    intervalDays: Number.isFinite(progress.intervalDays)
      ? progress.intervalDays
      : 0,
    dueAt:
      progress.dueAt === undefined
        ? (progress.lastStudiedAt ?? null)
        : progress.dueAt,
    isMastered: Boolean(progress.isMastered),
  };
}

/**
 * 퀴즈 답변 결과를 바탕으로 FSRS-6 진도를 갱신한 새 WordProgress 객체를 반환합니다.
 * 오답은 Again, 정답 중 힌트 사용·유사 뜻 자가 인정은 Hard, 자력 정답은 Good으로 평가합니다.
 * 정답이면 FSRS 계산 간격으로 다음 복습을 예약하고, 졸업 기준을 충족하면 isMastered를 true로
 * 표시합니다. 오답이면 간격을 초기화하고 설정된 재출제 간격 뒤에 다시 복습 대상이 됩니다.
 * @param {import("../models/types.js").WordProgress | null | undefined} currentProgress - 기존 진도 (없으면 초기화)
 * @param {string} itemId - 단어 ID
 * @param {boolean} isCorrect - 정답 여부
 * @param {string} [studiedAtIso] - 학습 시각 ISO 문자열
 * @param {import("../models/types.js").AppSettings | null} [settings] - SRS 설정이 담긴 앱 설정
 * @param {{ usedHint?: boolean, selfApproved?: boolean }} [options] - 힌트 사용/자가 인정 플래그
 * @returns {import("../models/types.js").WordProgress} 갱신된 새 WordProgress 객체
 */
export function applyAnswerToProgress(
  currentProgress,
  itemId,
  isCorrect,
  studiedAtIso = new Date().toISOString(),
  settings = null,
  options = {}
) {
  if (typeof isCorrect !== "boolean") {
    throw new TypeError("isCorrect는 boolean이어야 합니다.");
  }

  const base = currentProgress
    ? normalizeProgressFields(currentProgress)
    : createWordProgress(itemId);
  const srs = resolveSrsSettings(settings);
  const studiedMs = Date.parse(studiedAtIso);
  const baseMs = Number.isNaN(studiedMs) ? Date.now() : studiedMs;
  const usedHint = Boolean(options && options.usedHint);
  const selfApproved = Boolean(options && options.selfApproved);
  const grade = !isCorrect ? 1 : usedHint || selfApproved ? 2 : 3;

  const memory = resolveFsrsMemory(base, srs);
  const elapsedDays = calculateElapsedDays(baseMs, memory.lastReviewAt);
  const updatedMemory = updateFsrsMemory(memory, grade, elapsedDays);

  const streak = isCorrect ? base.streak + 1 : 0;
  /** @type {number} */
  let intervalDays;
  /** @type {boolean} */
  let isMastered = base.isMastered;

  if (!isCorrect) {
    isMastered = false;
    intervalDays = 0;
  } else {
    intervalDays = calculateFsrsIntervalDays(
      updatedMemory.stability,
      FSRS_DESIRED_RETENTION
    );
    if (
      !isMastered &&
      intervalDays >= srs.graduationIntervalDays &&
      streak >= srs.graduationStreak
    ) {
      isMastered = true;
    }
  }

  const dueMs = isCorrect
    ? baseMs + intervalDays * DAY_MS
    : baseMs + srs.wrongRetryIntervalDays * DAY_MS;
  const fsrsLastReviewAt = isValidIsoDate(studiedAtIso)
    ? studiedAtIso
    : new Date(baseMs).toISOString();

  return {
    itemId: base.itemId,
    wrongCount: isCorrect ? base.wrongCount : base.wrongCount + 1,
    correctCount: isCorrect ? base.correctCount + 1 : base.correctCount,
    streak,
    lastStudiedAt: studiedAtIso,
    repetitions: base.repetitions + 1,
    exposures: base.exposures + 1,
    intervalDays,
    dueAt: new Date(dueMs).toISOString(),
    isMastered,
    fsrsDifficulty: updatedMemory.difficulty,
    fsrsStability: updatedMemory.stability,
    fsrsLapses: updatedMemory.lapses,
    fsrsState: updatedMemory.state,
    fsrsLastReviewAt,
  };
}

/**
 * 플래시카드 노출을 진도에 기록합니다. 노출 횟수와 마지막 학습 시각만 갱신하고
 * 간격·기한·연속 정답은 바꾸지 않습니다.
 * @param {import("../models/types.js").WordProgress | null | undefined} currentProgress - 기존 진도 (없으면 초기화)
 * @param {string} itemId - 단어 ID
 * @param {string} [studiedAtIso] - 학습 시각 ISO 문자열
 * @returns {import("../models/types.js").WordProgress} 갱신된 새 WordProgress 객체
 */
export function applyExposureToProgress(
  currentProgress,
  itemId,
  studiedAtIso = new Date().toISOString()
) {
  const base = currentProgress
    ? normalizeProgressFields(currentProgress)
    : createWordProgress(itemId);

  return {
    ...base,
    lastStudiedAt: studiedAtIso,
    exposures: base.exposures + 1,
  };
}

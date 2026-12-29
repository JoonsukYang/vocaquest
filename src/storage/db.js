import {
  buildVocabularyMatchKey,
  createDefaultSettings,
  createVocabularyItem,
  validateAppSettings,
} from "../models/types.js";

const DEFAULT_DB_NAME = "vocaquest_db";
const DB_VERSION = 1;
const BACKUP_SCHEMA_VERSION = 1;
export const MAX_BACKUP_JSON_BYTES = 10 * 1024 * 1024;
export const MAX_BACKUP_ITEMS = 20000;
export const MAX_BACKUP_STAGES = 5000;
export const MAX_BACKUP_PROGRESS = 20000;
export const MAX_BACKUP_FIELD_LENGTH = 1000;

const STORES = {
  VOCABULARY: "vocabulary_items",
  STAGES: "stages",
  PROGRESS: "word_progress",
  SETTINGS: "app_settings",
};

/**
 * IDBRequest를 Promise로 변환합니다. 오류 발생 시 원인을 담아 reject합니다.
 * @template T
 * @param {IDBRequest<T>} request - IndexedDB 요청 객체
 * @param {string} context - 오류 발생 시 표시할 작업명
 * @returns {Promise<T>} 요청 결과
 */
function requestToPromise(request, context) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      const reason = request.error?.message ?? "알 수 없는 IndexedDB 오류";
      reject(new Error(`${context} 실패: ${reason}`));
    };
  });
}

/**
 * IDBTransaction의 완료 또는 실패/중단을 Promise로 대기합니다.
 * @param {IDBTransaction} tx - IndexedDB 트랜잭션 객체
 * @param {string} context - 오류 발생 시 표시할 작업명
 * @returns {Promise<void>} 트랜잭션 커밋 완료 Promise
 */
function waitForTransaction(tx, context) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => {
      const reason = tx.error?.message ?? "트랜잭션 오류";
      reject(new Error(`${context} 트랜잭션 실패: ${reason}`));
    };
    tx.onabort = () => {
      const reason = tx.error?.message ?? "트랜잭션이 중단되었습니다";
      reject(new Error(`${context} 트랜잭션 중단: ${reason}`));
    };
  });
}

/**
 * 브라우저에 영구 스토리지(Eviction 방지) 권한을 요청합니다.
 * 지원하지 않는 환경이거나 오류 시 예외를 삼키지 않고 상태를 반환합니다.
 * @returns {Promise<{ supported: boolean, persisted: boolean, message: string }>} 요청 결과
 */
export async function requestPersistentStorage() {
  if (
    typeof navigator === "undefined" ||
    !navigator.storage ||
    typeof navigator.storage.persist !== "function"
  ) {
    return {
      supported: false,
      persisted: false,
      message: "이 브라우저는 영구 스토리지 API(navigator.storage.persist)를 지원하지 않습니다.",
    };
  }

  try {
    const persisted = await navigator.storage.persist();
    return {
      supported: true,
      persisted,
      message: persisted
        ? "브라우저 영구 스토리지 보존이 활성화되었습니다."
        : "브라우저가 자동 영구 보존을 거부했습니다. 주기적으로 JSON 백업을 권장합니다.",
    };
  } catch (error) {
    console.warn("[PersistentStorage Warning]", error);
    return {
      supported: true,
      persisted: false,
      message: `영구 스토리지 요청 중 오류가 발생했습니다: ${error.message}`,
    };
  }
}

/**
 * 지정된 이름의 IndexedDB 데이터베이스를 삭제합니다. (테스트 격리 또는 전체 초기화용)
 * @param {string} [dbName] - 삭제할 데이터베이스 이름
 * @returns {Promise<void>} 삭제 완료 Promise
 * @throws {Error} IndexedDB를 지원하지 않거나 다른 탭에 의해 차단될 때 발생
 */
export function deleteIndexedDb(dbName = DEFAULT_DB_NAME) {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(
      new Error("이 환경은 IndexedDB를 지원하지 않습니다.")
    );
  }

  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(dbName);
    req.onsuccess = () => resolve();
    req.onerror = () => {
      const reason = req.error?.message ?? "DB 삭제 실패";
      reject(new Error(`IndexedDB(${dbName}) 삭제 실패: ${reason}`));
    };
    req.onblocked = () => {
      reject(
        new Error(
          `IndexedDB(${dbName})가 다른 탭이나 열린 연결에 의해 잠겨 있어 삭제할 수 없습니다.`
        )
      );
    };
  });
}

/**
 * 백업 JSON 내 스테이지 레코드를 엄격하게 검증하고 방어적으로 복사합니다.
 * @param {unknown} raw - 검증할 스테이지 객체
 * @returns {import("../models/types.js").StageRecord} 검증된 스테이지 객체
 * @throws {TypeError | RangeError} 스키마가 유효하지 않을 때 발생
 */
function validateStageRecord(raw) {
  if (!raw || typeof raw !== "object") {
    throw new TypeError("백업 데이터의 stage 항목이 객체가 아닙니다.");
  }
  const s = /** @type {Record<string, unknown>} */ (raw);

  if (!Number.isInteger(s.stageNumber) || s.stageNumber < 1) {
    throw new RangeError("stage.stageNumber는 1 이상의 정수여야 합니다.");
  }
  if (!Number.isInteger(s.dayNumber) || s.dayNumber < 1) {
    throw new RangeError("stage.dayNumber는 1 이상의 정수여야 합니다.");
  }
  if (!Number.isInteger(s.stageIndexInDay) || s.stageIndexInDay < 1) {
    throw new RangeError("stage.stageIndexInDay는 1 이상의 정수여야 합니다.");
  }
  if (
    !Array.isArray(s.itemIds) ||
    s.itemIds.length === 0 ||
    s.itemIds.some((id) => typeof id !== "string" || id.trim() === "")
  ) {
    throw new TypeError("stage.itemIds가 유효하지 않습니다.");
  }
  if (new Set(s.itemIds).size !== s.itemIds.length) {
    throw new RangeError("stage.itemIds에 중복된 단어 ID가 있습니다.");
  }

  const boolFields = [
    "isUnlocked",
    "isFlashcardCompleted",
    "isFirstQuizPassed",
    "isCleared",
  ];
  for (const field of boolFields) {
    if (typeof s[field] !== "boolean") {
      throw new TypeError(`stage.${field}는 boolean이어야 합니다.`);
    }
  }

  const rateFields = ["bestFirstRate", "bestCumulativeRate"];
  for (const field of rateFields) {
    if (
      typeof s[field] !== "number" ||
      !Number.isFinite(s[field]) ||
      s[field] < 0 ||
      s[field] > 100
    ) {
      throw new RangeError(`stage.${field}는 0~100 사이의 숫자여야 합니다.`);
    }
  }
  if (!Number.isInteger(s.stars) || s.stars < 0 || s.stars > 3) {
    throw new RangeError("stage.stars는 0~3 사이의 정수여야 합니다.");
  }

  return {
    stageNumber: s.stageNumber,
    dayNumber: s.dayNumber,
    stageIndexInDay: s.stageIndexInDay,
    itemIds: [...s.itemIds],
    isUnlocked: s.isUnlocked,
    isFlashcardCompleted: s.isFlashcardCompleted,
    isFirstQuizPassed: s.isFirstQuizPassed,
    isCleared: s.isCleared,
    bestFirstRate: s.bestFirstRate,
    bestCumulativeRate: s.bestCumulativeRate,
    stars: s.stars,
  };
}

/**
 * 백업 JSON 내 단어 진도 레코드를 검증하고 방어적으로 복사합니다.
 * @param {unknown} raw - 검증할 진도 객체
 * @returns {import("../models/types.js").WordProgress} 검증된 WordProgress 객체
 * @throws {TypeError | RangeError} 스키마가 유효하지 않을 때 발생
 */
function validateWordProgress(raw) {
  if (!raw || typeof raw !== "object") {
    throw new TypeError("백업 데이터의 wordProgress 항목이 객체가 아닙니다.");
  }
  const p = /** @type {Record<string, unknown>} */ (raw);

  if (typeof p.itemId !== "string" || p.itemId.trim() === "") {
    throw new TypeError("wordProgress.itemId는 비어 있지 않은 문자열이어야 합니다.");
  }
  if (!Number.isInteger(p.wrongCount) || p.wrongCount < 0) {
    throw new RangeError("wordProgress.wrongCount는 0 이상의 정수여야 합니다.");
  }
  if (!Number.isInteger(p.correctCount) || p.correctCount < 0) {
    throw new RangeError("wordProgress.correctCount는 0 이상의 정수여야 합니다.");
  }
  if (!Number.isInteger(p.streak) || p.streak < 0) {
    throw new RangeError("wordProgress.streak는 0 이상의 정수여야 합니다.");
  }
  const lastStudiedAt =
    p.lastStudiedAt === undefined ? null : p.lastStudiedAt;
  if (lastStudiedAt !== null && typeof lastStudiedAt !== "string") {
    throw new TypeError("wordProgress.lastStudiedAt는 문자열 또는 null이어야 합니다.");
  }
  if (
    typeof lastStudiedAt === "string" &&
    !Number.isFinite(Date.parse(lastStudiedAt))
  ) {
    throw new RangeError(
      "wordProgress.lastStudiedAt는 해석 가능한 날짜 문자열이어야 합니다."
    );
  }

  // SRS 필드는 구 기록·구 백업에 없을 수 있으므로, 없으면 기본값으로 보완합니다.
  const defaultRepetitions = p.correctCount + p.wrongCount;
  const repetitions =
    p.repetitions === undefined ? defaultRepetitions : p.repetitions;
  if (!Number.isInteger(repetitions) || repetitions < 0) {
    throw new RangeError("wordProgress.repetitions는 0 이상의 정수여야 합니다.");
  }
  const exposures = p.exposures === undefined ? repetitions : p.exposures;
  if (!Number.isInteger(exposures) || exposures < 0) {
    throw new RangeError("wordProgress.exposures는 0 이상의 정수여야 합니다.");
  }
  const intervalDays = p.intervalDays === undefined ? 0 : p.intervalDays;
  if (typeof intervalDays !== "number" || Number.isNaN(intervalDays) || intervalDays < 0) {
    throw new RangeError("wordProgress.intervalDays는 0 이상의 숫자여야 합니다.");
  }
  const dueAt = p.dueAt === undefined ? null : p.dueAt;
  if (dueAt !== null && typeof dueAt !== "string") {
    throw new TypeError("wordProgress.dueAt는 문자열 또는 null이어야 합니다.");
  }
  if (typeof dueAt === "string" && !Number.isFinite(Date.parse(dueAt))) {
    throw new RangeError(
      "wordProgress.dueAt는 해석 가능한 날짜 문자열이어야 합니다."
    );
  }
  const isMastered = p.isMastered === undefined ? false : p.isMastered;
  if (typeof isMastered !== "boolean") {
    throw new TypeError("wordProgress.isMastered는 boolean이어야 합니다.");
  }

  // FSRS 필드도 구 기록·구 백업에 없을 수 있으므로 미초기화 기본값으로 보완합니다.
  const fsrsDifficulty =
    p.fsrsDifficulty === undefined ? null : p.fsrsDifficulty;
  if (
    fsrsDifficulty !== null &&
    (typeof fsrsDifficulty !== "number" ||
      !Number.isFinite(fsrsDifficulty) ||
      fsrsDifficulty < 1 ||
      fsrsDifficulty > 10)
  ) {
    throw new RangeError(
      "wordProgress.fsrsDifficulty는 1~10 사이의 숫자 또는 null이어야 합니다."
    );
  }
  const fsrsStability = p.fsrsStability === undefined ? null : p.fsrsStability;
  if (
    fsrsStability !== null &&
    (typeof fsrsStability !== "number" ||
      !Number.isFinite(fsrsStability) ||
      fsrsStability <= 0)
  ) {
    throw new RangeError(
      "wordProgress.fsrsStability는 0보다 큰 숫자 또는 null이어야 합니다."
    );
  }
  const fsrsLapses = p.fsrsLapses === undefined ? 0 : p.fsrsLapses;
  if (!Number.isInteger(fsrsLapses) || fsrsLapses < 0) {
    throw new RangeError("wordProgress.fsrsLapses는 0 이상의 정수여야 합니다.");
  }
  const fsrsState = p.fsrsState === undefined ? "new" : p.fsrsState;
  if (
    fsrsState !== "new" &&
    fsrsState !== "learning" &&
    fsrsState !== "review" &&
    fsrsState !== "relearning"
  ) {
    throw new TypeError(
      'wordProgress.fsrsState는 "new", "learning", "review", "relearning" 중 하나여야 합니다.'
    );
  }
  const fsrsLastReviewAt =
    p.fsrsLastReviewAt === undefined ? null : p.fsrsLastReviewAt;
  if (fsrsLastReviewAt !== null && typeof fsrsLastReviewAt !== "string") {
    throw new TypeError(
      "wordProgress.fsrsLastReviewAt는 문자열 또는 null이어야 합니다."
    );
  }
  if (
    typeof fsrsLastReviewAt === "string" &&
    !Number.isFinite(Date.parse(fsrsLastReviewAt))
  ) {
    throw new RangeError(
      "wordProgress.fsrsLastReviewAt는 해석 가능한 날짜 문자열이어야 합니다."
    );
  }

  return {
    itemId: p.itemId,
    wrongCount: p.wrongCount,
    correctCount: p.correctCount,
    streak: p.streak,
    lastStudiedAt,
    repetitions,
    exposures,
    intervalDays,
    dueAt,
    isMastered,
    fsrsDifficulty,
    fsrsStability,
    fsrsLapses,
    fsrsState,
    fsrsLastReviewAt,
  };
}

/**
 * 병합 가져오기 시 기존 아이템과 새 아이템을 대조하기 위한 정규화 매칭 키를 만듭니다.
 * @param {import("../models/types.js").VocabularyItem} item - 단어 아이템
 * @returns {string} Day 번호와 정규화된 영어 표현을 결합한 키
 */
export function buildItemMatchKey(item) {
  return buildVocabularyMatchKey(item.dayNumber, item.english);
}

/**
 * 새로 파싱한 아이템 중 기존 아이템과 같은 Day·영어 표현이 있으면 기존 ID를 재사용하도록 매핑합니다.
 * CSV 파싱은 매번 새 UUID를 발급하므로, 이 매핑이 없으면 재가져오기 시 단어별 진도(itemId 기준)가 끊깁니다.
 * @param {import("../models/types.js").VocabularyItem[]} newItems - 새로 가져온 아이템 목록
 * @param {import("../models/types.js").VocabularyItem[]} existingItems - 기존 DB 아이템 목록
 * @returns {{ items: import("../models/types.js").VocabularyItem[], idRemap: Map<string, string>, reusedIds: Set<string>, reusedCount: number }} ID 재사용 결과
 */
export function reuseExistingItemIds(newItems, existingItems) {
  /** @type {Map<string, import("../models/types.js").VocabularyItem>} */
  const existingByKey = new Map(
    existingItems.map((item) => [buildItemMatchKey(item), item])
  );
  /** @type {Map<string, string>} */
  const idRemap = new Map();
  /** @type {Set<string>} */
  const reusedIds = new Set();
  let reusedCount = 0;

  /** @type {Set<string>} */
  const mappedIds = new Set();
  const items = newItems.map((item) => {
    const existing = existingByKey.get(buildItemMatchKey(item));
    if (existing) {
      reusedCount += 1;
      reusedIds.add(existing.id);
      idRemap.set(item.id, existing.id);
      if (mappedIds.has(existing.id)) {
        throw new RangeError(
          `정규화 후 같은 단어가 중복되어 ID(${existing.id})가 겹칩니다.`
        );
      }
      mappedIds.add(existing.id);
      return { ...item, id: existing.id };
    }
    idRemap.set(item.id, item.id);
    if (mappedIds.has(item.id)) {
      throw new RangeError(
        `단어 ID(${item.id})가 중복되어 재가져오기를 중단했습니다.`
      );
    }
    mappedIds.add(item.id);
    return item;
  });

  return { items, idRemap, reusedIds, reusedCount };
}

/**
 * 두 ID 집합이 같은 원소들로 구성됐는지 비교합니다.
 * @param {Set<string>} a - 첫 번째 집합
 * @param {Set<string>} b - 두 번째 집합
 * @returns {boolean} 동일 여부
 */
function areItemIdSetsEqual(a, b) {
  if (a.size !== b.size) {
    return false;
  }
  for (const id of a) {
    if (!b.has(id)) {
      return false;
    }
  }
  return true;
}

/**
 * 스테이지의 소속 Day와 실제 itemIds 집합을 정규화된 매칭 키로 직렬화합니다.
 * @param {number} dayNumber - Day 번호
 * @param {string[]} itemIds - 스테이지에 배정된 itemIds 배열
 * @returns {string} Day 번호와 정렬된 고유 ID 집합 키
 */
function buildStageItemSetKey(dayNumber, itemIds) {
  const uniqueSortedIds = Array.from(new Set(itemIds)).sort();
  return `${dayNumber}::${uniqueSortedIds.join("\0")}`;
}

/**
 * 저장 직전 DB에서 조회한 최신 진도와 로컬 변경 진도를 병합합니다.
 * 다중 탭 동시 학습 시 한 탭의 저장이 다른 탭의 최신 진도를 덮어쓰지 않도록 합니다.
 *
 * 병합 정책:
 * - `baseSnapshot`이 있으면 카운트(`wrongCount`, `correctCount`, `repetitions`, `exposures`)는
 *   기준 스냅샷 대비 각 탭의 증가분을 합산합니다.
 * - `lastStudiedAt`은 해석 가능한 최신 시각을 사용합니다.
 * - 두 탭이 모두 변경했고 어느 한쪽에 오답 증가가 있으면 SRS 상태를 보수적으로 초기화합니다.
 *   (`streak=0`, `intervalDays=0`, `isMastered=false`, `dueAt`은 양쪽 중 더 이른 유효 기한)
 * - 두 탭이 모두 변경했지만 정답/노출만 증가한 경우에는 최신 `lastStudiedAt` 쪽의 SRS 상태를
 *   사용합니다. 동시에 진행한 두 정답 이력의 연속 횟수를 재구성할 수 없으므로 이 한계를 명시합니다.
 * - `baseSnapshot`이 없으면 증가분을 알 수 없어 카운트는 최댓값을 취하고 SRS 상태는 최신
 *   `lastStudiedAt` 쪽을 사용합니다.
 * @param {import("../models/types.js").WordProgress | null | undefined} latestDb - DB에 저장된 최신 진도
 * @param {import("../models/types.js").WordProgress} incoming - 이번에 저장하려는 진도
 * @param {import("../models/types.js").WordProgress | null} [baseSnapshot] - 로컬 학습 시작 시점 스냅샷
 * @returns {import("../models/types.js").WordProgress} 병합된 진도
 */
export function mergeLatestWordProgress(latestDb, incoming, baseSnapshot = null) {
  const incomingValid = validateWordProgress(incoming);
  if (!latestDb) {
    return incomingValid;
  }

  const dbValid = validateWordProgress(latestDb);
  const parseTime = (value) =>
    typeof value === "string" ? Date.parse(value) : NaN;
  const dbMs = parseTime(dbValid.lastStudiedAt);
  const inMs = parseTime(incomingValid.lastStudiedAt);
  const dbIsNewer =
    Number.isFinite(dbMs) && (!Number.isFinite(inMs) || dbMs > inMs);
  const latestSource = dbIsNewer ? dbValid : incomingValid;

  const dbFsrsMs = parseTime(dbValid.fsrsLastReviewAt);
  const inFsrsMs = parseTime(incomingValid.fsrsLastReviewAt);
  let latestReviewSource = latestSource;
  if (
    Number.isFinite(dbFsrsMs) &&
    (!Number.isFinite(inFsrsMs) || dbFsrsMs > inFsrsMs)
  ) {
    latestReviewSource = dbValid;
  } else if (Number.isFinite(inFsrsMs)) {
    latestReviewSource = incomingValid;
  }

  const pickReviewSrsFrom = (source) => ({
    streak: source.streak,
    lastStudiedAt: latestSource.lastStudiedAt,
    intervalDays: source.intervalDays,
    dueAt: source.dueAt,
    isMastered: source.isMastered,
  });
  const pickFsrsFrom = (source) => ({
    fsrsDifficulty: source.fsrsDifficulty,
    fsrsStability: source.fsrsStability,
    fsrsState: source.fsrsState,
    fsrsLastReviewAt: source.fsrsLastReviewAt,
  });

  if (baseSnapshot) {
    const baseValid = validateWordProgress(baseSnapshot);
    const baseMs = parseTime(baseValid.lastStudiedAt);
    const isUnseededLegacy = (record) =>
      record.fsrsStability === null &&
      record.fsrsDifficulty === null &&
      record.fsrsLapses === 0;
    const getEffectiveLapses = (record) =>
      isUnseededLegacy(record) ? record.wrongCount : record.fsrsLapses;

    const dWrong = Math.max(0, incomingValid.wrongCount - baseValid.wrongCount);
    const dCorrect = Math.max(0, incomingValid.correctCount - baseValid.correctCount);
    const dRep = Math.max(0, incomingValid.repetitions - baseValid.repetitions);
    const dExp = Math.max(0, incomingValid.exposures - baseValid.exposures);
    const baseEffectiveLapses = getEffectiveLapses(baseValid);
    const dbEffectiveLapses = getEffectiveLapses(dbValid);
    const incomingEffectiveLapses = getEffectiveLapses(incomingValid);
    const dLapses = Math.max(0, incomingEffectiveLapses - baseEffectiveLapses);
    const anyFsrsLapseTracking =
      !isUnseededLegacy(dbValid) || !isUnseededLegacy(incomingValid);

    const dbWrongDelta = Math.max(0, dbValid.wrongCount - baseValid.wrongCount);
    const dbChanged =
      (Number.isFinite(dbMs) &&
        (!Number.isFinite(baseMs) || dbMs > baseMs)) ||
      dbValid.wrongCount !== baseValid.wrongCount ||
      dbValid.correctCount !== baseValid.correctCount ||
      dbValid.repetitions !== baseValid.repetitions ||
      dbValid.exposures !== baseValid.exposures ||
      dbEffectiveLapses !== baseEffectiveLapses;
    const incomingChanged =
      dWrong > 0 ||
      dCorrect > 0 ||
      dRep > 0 ||
      dExp > 0 ||
      dLapses > 0 ||
      (Number.isFinite(inMs) &&
        (!Number.isFinite(baseMs) || inMs > baseMs));

    if (!dbChanged) {
      return incomingValid;
    }
    if (!incomingChanged) {
      return dbValid;
    }

    const mergedCounts = {
      itemId: incomingValid.itemId,
      wrongCount: dbValid.wrongCount + dWrong,
      correctCount: dbValid.correctCount + dCorrect,
      repetitions: dbValid.repetitions + dRep,
      exposures: dbValid.exposures + dExp,
      fsrsLapses: anyFsrsLapseTracking ? dbEffectiveLapses + dLapses : 0,
    };

    if (dWrong > 0 || dbWrongDelta > 0) {
      const dbDueMs = parseTime(dbValid.dueAt);
      const inDueMs = parseTime(incomingValid.dueAt);
      let dueAt = null;
      if (Number.isFinite(dbDueMs) && Number.isFinite(inDueMs)) {
        dueAt = dbDueMs <= inDueMs ? dbValid.dueAt : incomingValid.dueAt;
      } else if (Number.isFinite(dbDueMs)) {
        dueAt = dbValid.dueAt;
      } else if (Number.isFinite(inDueMs)) {
        dueAt = incomingValid.dueAt;
      }

      // 동시 오답 충돌 시 FSRS 상태는 보수적으로 병합합니다.
      // 안정성은 더 작게, 난이도는 더 크게, 다음 기한은 더 이르게 취합니다.
      const stabilityCandidates = [
        dbValid.fsrsStability,
        incomingValid.fsrsStability,
      ].filter((value) => typeof value === "number" && Number.isFinite(value));
      const difficultyCandidates = [
        dbValid.fsrsDifficulty,
        incomingValid.fsrsDifficulty,
      ].filter((value) => typeof value === "number" && Number.isFinite(value));
      const fsrsStability = stabilityCandidates.length
        ? Math.min(...stabilityCandidates)
        : null;
      const fsrsDifficulty = difficultyCandidates.length
        ? Math.max(...difficultyCandidates)
        : null;

      let conservativeFsrsSource = latestReviewSource;
      if (
        typeof dbValid.fsrsStability === "number" &&
        typeof incomingValid.fsrsStability === "number"
      ) {
        conservativeFsrsSource =
          incomingValid.fsrsStability <= dbValid.fsrsStability
            ? incomingValid
            : dbValid;
      } else if (typeof dbValid.fsrsStability === "number") {
        conservativeFsrsSource = dbValid;
      } else if (typeof incomingValid.fsrsStability === "number") {
        conservativeFsrsSource = incomingValid;
      }

      return {
        ...mergedCounts,
        streak: 0,
        lastStudiedAt: latestSource.lastStudiedAt,
        intervalDays: 0,
        dueAt,
        isMastered: false,
        fsrsDifficulty,
        fsrsStability,
        fsrsState: conservativeFsrsSource.fsrsState,
        fsrsLastReviewAt: latestReviewSource.fsrsLastReviewAt,
      };
    }

    return {
      ...mergedCounts,
      ...pickReviewSrsFrom(latestReviewSource),
      ...pickFsrsFrom(latestReviewSource),
    };
  }

  return {
    itemId: incomingValid.itemId,
    wrongCount: Math.max(dbValid.wrongCount, incomingValid.wrongCount),
    correctCount: Math.max(dbValid.correctCount, incomingValid.correctCount),
    repetitions: Math.max(dbValid.repetitions, incomingValid.repetitions),
    exposures: Math.max(dbValid.exposures, incomingValid.exposures),
    fsrsLapses: Math.max(dbValid.fsrsLapses, incomingValid.fsrsLapses),
    ...pickReviewSrsFrom(latestReviewSource),
    ...pickFsrsFrom(latestReviewSource),
  };
}

/**
 * 기존 스테이지 레코드와 새 스테이지 스냅샷을 하나의 일관된 레코드로 병합합니다.
 * 보존 규칙:
 * - 구조 필드(`dayNumber`, `stageIndexInDay`, `itemIds`)는 최신 DB 레코드 값을 유지합니다.
 * - 진행 플래그(`isUnlocked`, `isFlashcardCompleted`, `isFirstQuizPassed`, `isCleared`)는 OR로 병합합니다.
 * - 최고 정답률(`bestFirstRate`, `bestCumulativeRate`)과 `stars`는 최댓값을 유지합니다.
 * @param {import("../models/types.js").StageRecord | null | undefined} existingRaw - DB의 최신 스테이지
 * @param {import("../models/types.js").StageRecord} incoming - 저장하려는 검증된 스테이지 스냅샷
 * @returns {import("../models/types.js").StageRecord} 병합된 스테이지
 */
function mergeStageRecords(existingRaw, incoming) {
  if (!existingRaw) {
    return incoming;
  }
  const existing = validateStageRecord(existingRaw);
  return {
    ...incoming,
    dayNumber: existing.dayNumber,
    stageIndexInDay: existing.stageIndexInDay,
    itemIds: [...existing.itemIds],
    isUnlocked: existing.isUnlocked || incoming.isUnlocked,
    isFlashcardCompleted:
      existing.isFlashcardCompleted || incoming.isFlashcardCompleted,
    isFirstQuizPassed: existing.isFirstQuizPassed || incoming.isFirstQuizPassed,
    isCleared: existing.isCleared || incoming.isCleared,
    bestFirstRate: Math.max(
      existing.bestFirstRate ?? 0,
      incoming.bestFirstRate
    ),
    bestCumulativeRate: Math.max(
      existing.bestCumulativeRate ?? 0,
      incoming.bestCumulativeRate
    ),
    stars: Math.max(existing.stars ?? 0, incoming.stars),
  };
}

/**
 * 저장하려는 스테이지 스냅샷이 DB의 최신 스테이지 구성(itemIds)과 일치하는지 확인합니다.
 * 다른 탭에서 단어장/스테이지 구성이 바뀐 오래된 화면의 저장을 차단하기 위한 검증입니다.
 * @param {import("../models/types.js").StageRecord | null | undefined} existingStage - DB 최신 스테이지
 * @param {import("../models/types.js").StageRecord} incomingStage - 저장하려는 스테이지
 * @returns {string} 불일치 사유 (일치하면 빈 문자열)
 */
function getStageStaleReason(existingStage, incomingStage) {
  if (!existingStage) {
    return `Stage ${incomingStage.stageNumber} 정보가 존재하지 않아 저장을 중단했습니다. 단어장이 다른 탭에서 변경되었을 수 있습니다.`;
  }
  const existingIds = new Set(existingStage.itemIds);
  const incomingIds = new Set(incomingStage.itemIds);
  if (
    existingStage.stageNumber !== incomingStage.stageNumber ||
    existingIds.size !== incomingIds.size ||
    Array.from(existingIds).some((id) => !incomingIds.has(id))
  ) {
    return `Stage ${incomingStage.stageNumber} 구성이 다른 탭에서 변경되어 저장을 중단했습니다. 스테이지 맵에서 최신 상태를 확인해 주세요.`;
  }
  return "";
}

/**
 * IndexedDB 오류 객체가 상위 버전 DB 충돌(VersionError)인지 판별합니다.
 * @param {DOMException | Error | null | undefined} error - IndexedDB 요청 오류
 * @returns {boolean} VersionError 여부
 */
function isVersionError(error) {
  if (!error) {
    return false;
  }
  return (
    error.name === "VersionError" ||
    /less than the existing version/i.test(error.message ?? "")
  );
}

/**
 * 기존 데이터를 삭제하지 않고 누락된 objectStore와 인덱스만 생성합니다.
 * @param {IDBDatabase} db - 업그레이드 중인 IDBDatabase
 * @param {IDBTransaction} tx - versionchange 트랜잭션
 * @returns {void}
 */
function ensureDbSchema(db, tx) {
  const vocabStore = db.objectStoreNames.contains(STORES.VOCABULARY)
    ? tx.objectStore(STORES.VOCABULARY)
    : db.createObjectStore(STORES.VOCABULARY, { keyPath: "id" });
  if (!vocabStore.indexNames.contains("by_day")) {
    vocabStore.createIndex("by_day", "dayNumber", { unique: false });
  }

  const stageStore = db.objectStoreNames.contains(STORES.STAGES)
    ? tx.objectStore(STORES.STAGES)
    : db.createObjectStore(STORES.STAGES, { keyPath: "stageNumber" });
  if (!stageStore.indexNames.contains("by_day")) {
    stageStore.createIndex("by_day", "dayNumber", { unique: false });
  }

  if (!db.objectStoreNames.contains(STORES.PROGRESS)) {
    db.createObjectStore(STORES.PROGRESS, { keyPath: "itemId" });
  }

  if (!db.objectStoreNames.contains(STORES.SETTINGS)) {
    db.createObjectStore(STORES.SETTINGS, { keyPath: "id" });
  }
}

/**
 * 열린 DB에 앱이 사용하는 필수 objectStore와 보조 인덱스가 모두 있는지 확인합니다.
 * @param {IDBDatabase} db - 열린 IDBDatabase
 * @returns {boolean} 필수 스키마 충족 여부
 */
function hasRequiredSchema(db) {
  const requiredStores = [
    STORES.VOCABULARY,
    STORES.STAGES,
    STORES.PROGRESS,
    STORES.SETTINGS,
  ];
  if (requiredStores.some((name) => !db.objectStoreNames.contains(name))) {
    return false;
  }

  const tx = db.transaction([STORES.VOCABULARY, STORES.STAGES], "readonly");
  const hasVocabIndex = tx
    .objectStore(STORES.VOCABULARY)
    .indexNames.contains("by_day");
  const hasStageIndex = tx
    .objectStore(STORES.STAGES)
    .indexNames.contains("by_day");
  return hasVocabIndex && hasStageIndex;
}

/**
 * IndexedDB 기반 영속성 저장소 클래스입니다.
 */
export class VocaRepository {
  /**
   * 저장소 인스턴스를 생성합니다.
   * @param {string} [dbName] - 사용할 IndexedDB 이름 (기본값: "vocaquest_db")
   */
  constructor(dbName = DEFAULT_DB_NAME) {
    if (typeof dbName !== "string" || dbName.trim() === "") {
      throw new TypeError("dbName은 비어 있지 않은 문자열이어야 합니다.");
    }
    this.dbName = dbName.trim();
    /** @type {IDBDatabase | null} */
    this.db = null;
  }

  /**
   * IndexedDB 연결을 열고 필요한 스키마를 초기화합니다.
   * 기존 DB가 DB_VERSION보다 높은 버전(예: v2)인 경우 VersionError로 실패하지 않고
   * 현재 버전 그대로 열어 기존 학습 데이터를 보존하며, 필수 스토어·인덱스가 누락된 경우에만
   * 현재 버전 + 1로 비파괴 업그레이드합니다.
   * @returns {Promise<IDBDatabase>} 열린 IDBDatabase 인스턴스
   * @throws {Error} IndexedDB를 사용할 수 없거나 열기 실패 시 발생
   */
  async open() {
    if (this.db) {
      return this.db;
    }
    if (typeof indexedDB === "undefined") {
      throw new Error("이 환경은 IndexedDB를 지원하지 않습니다.");
    }

    /**
     * 지정 버전(미지정 시 현재 저장된 버전)으로 DB를 엽니다.
     * @param {number | undefined} version - 요청 버전
     * @returns {Promise<IDBDatabase>} 열린 IDBDatabase
     */
    const openRaw = (version) =>
      new Promise((resolve, reject) => {
        const request =
          version === undefined
            ? indexedDB.open(this.dbName)
            : indexedDB.open(this.dbName, version);

        request.onupgradeneeded = () => {
          ensureDbSchema(request.result, request.transaction);
        };

        request.onsuccess = () => {
          resolve(request.result);
        };

        request.onerror = () => {
          reject(request.error ?? new Error("DB 열기 실패"));
        };

        request.onblocked = () => {
          reject(
            new Error(
              `IndexedDB(${this.dbName}) 업그레이드가 다른 열린 탭에 의해 차단되었습니다.`
            )
          );
        };
      });

    /**
     * 최종 연결에 버전 변경 리스너를 등록하고 저장소 인스턴스에 보관합니다.
     * @param {IDBDatabase} db - 최종 DB 연결
     * @returns {IDBDatabase} 등록된 DB 연결
     */
    const attachConnection = (db) => {
      db.onversionchange = () => {
        db.close();
        if (this.db === db) {
          this.db = null;
        }
      };
      this.db = db;
      return db;
    };

    try {
      const db = await openRaw(DB_VERSION);
      return attachConnection(db);
    } catch (error) {
      if (!isVersionError(error)) {
        const reason = error?.message ?? "DB 열기 실패";
        throw new Error(`IndexedDB(${this.dbName}) 열기 실패: ${reason}`);
      }

      // 상위 버전 DB는 데이터 삭제 없이 현재 버전 그대로 열어 보존합니다.
      /** @type {IDBDatabase} */
      let existingDb;
      try {
        existingDb = await openRaw(undefined);
      } catch (fallbackError) {
        const reason = fallbackError?.message ?? "DB 열기 실패";
        throw new Error(`IndexedDB(${this.dbName}) 열기 실패: ${reason}`);
      }

      if (hasRequiredSchema(existingDb)) {
        return attachConnection(existingDb);
      }

      const nextVersion = existingDb.version + 1;
      existingDb.close();
      try {
        const upgradedDb = await openRaw(nextVersion);
        return attachConnection(upgradedDb);
      } catch (upgradeError) {
        const reason = upgradeError?.message ?? "DB 업그레이드 실패";
        throw new Error(`IndexedDB(${this.dbName}) 열기 실패: ${reason}`);
      }
    }
  }

  /**
   * 열린 IndexedDB 연결을 닫습니다.
   * @returns {void}
   */
  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  /**
   * 연결된 IDBDatabase를 확보합니다.
   * @returns {Promise<IDBDatabase>} 열린 DB 객체
   */
  async ensureOpen() {
    return this.open();
  }

  /**
   * 저장된 앱 설정을 불러옵니다. 저장된 값이 없으면 기본값을 저장해 반환합니다.
   * @returns {Promise<import("../models/types.js").AppSettings>} 앱 설정 객체
   */
  async getSettings() {
    const db = await this.ensureOpen();
    const tx = db.transaction([STORES.SETTINGS], "readonly");
    const store = tx.objectStore(STORES.SETTINGS);
    const stored = await requestToPromise(store.get("global"), "설정 조회");
    await waitForTransaction(tx, "설정 조회");

    if (!stored) {
      const defaults = createDefaultSettings();
      return this.saveSettings(defaults);
    }

    return createDefaultSettings(stored);
  }

  /**
   * 앱 설정을 검증한 뒤 저장합니다.
   * @param {import("../models/types.js").AppSettings} settings - 저장할 설정
   * @returns {Promise<import("../models/types.js").AppSettings>} 저장된 설정 객체
   */
  async saveSettings(settings) {
    const validated = validateAppSettings(settings);
    const db = await this.ensureOpen();
    const tx = db.transaction([STORES.SETTINGS], "readwrite");
    const store = tx.objectStore(STORES.SETTINGS);
    store.put(validated);
    await waitForTransaction(tx, "설정 저장");
    return validated;
  }

  /**
   * 전체 단어 목록을 조회합니다.
   * @returns {Promise<import("../models/types.js").VocabularyItem[]>} 단어 배열
   */
  async getAllVocabularyItems() {
    const db = await this.ensureOpen();
    const tx = db.transaction([STORES.VOCABULARY], "readonly");
    const store = tx.objectStore(STORES.VOCABULARY);
    const items = await requestToPromise(store.getAll(), "단어 목록 조회");
    await waitForTransaction(tx, "단어 목록 조회");
    return items;
  }

  /**
   * 특정 Day에 속한 단어 목록을 조회합니다.
   * @param {number} dayNumber - Day 번호 (1 이상 정수)
   * @returns {Promise<import("../models/types.js").VocabularyItem[]>} 해당 Day 단어 배열
   * @throws {RangeError} dayNumber가 1 미만일 때 발생
   */
  async getItemsByDay(dayNumber) {
    if (!Number.isInteger(dayNumber) || dayNumber < 1) {
      throw new RangeError("dayNumber는 1 이상의 정수여야 합니다.");
    }

    const db = await this.ensureOpen();
    const tx = db.transaction([STORES.VOCABULARY], "readonly");
    const index = tx.objectStore(STORES.VOCABULARY).index("by_day");
    const items = await requestToPromise(
      index.getAll(IDBKeyRange.only(dayNumber)),
      `Day#${dayNumber} 단어 조회`
    );
    await waitForTransaction(tx, `Day#${dayNumber} 단어 조회`);
    return items;
  }

  /**
   * 전체 스테이지를 stageNumber 오름차순으로 조회합니다.
   * @returns {Promise<import("../models/types.js").StageRecord[]>} 정렬된 스테이지 배열
   */
  async getAllStages() {
    const db = await this.ensureOpen();
    const tx = db.transaction([STORES.STAGES], "readonly");
    const store = tx.objectStore(STORES.STAGES);
    const stages = await requestToPromise(store.getAll(), "스테이지 조회");
    await waitForTransaction(tx, "스테이지 조회");
    return stages.sort((a, b) => a.stageNumber - b.stageNumber);
  }

  /**
   * 단일 스테이지 레코드를 조회합니다.
   * @param {number} stageNumber - 스테이지 번호 (1 이상 정수)
   * @returns {Promise<import("../models/types.js").StageRecord | null>} 스테이지 객체 또는 null
   * @throws {RangeError} stageNumber가 유효하지 않을 때 발생
   */
  async getStage(stageNumber) {
    if (!Number.isInteger(stageNumber) || stageNumber < 1) {
      throw new RangeError("stageNumber는 1 이상의 정수여야 합니다.");
    }

    const db = await this.ensureOpen();
    const tx = db.transaction([STORES.STAGES], "readonly");
    const store = tx.objectStore(STORES.STAGES);
    const stage = await requestToPromise(
      store.get(stageNumber),
      `Stage ${stageNumber} 조회`
    );
    await waitForTransaction(tx, `Stage ${stageNumber} 조회`);
    return stage ?? null;
  }

  /**
   * 스테이지 상태를 저장하고, 클리어 조건 충족 시 다음 스테이지를 단일 트랜잭션으로 해금합니다.
   * 같은 readwrite 트랜잭션에서 기존 레코드를 읽어 병합하므로, 오래된 스냅샷 저장이 최신
   * 통과/클리어/별점/해금 상태를 덮어쓰지 않습니다. 또한 다른 탭에서 스테이지 구성(itemIds)이
   * 바뀐 경우 오래된 저장으로 거부합니다.
   * @param {import("../models/types.js").StageRecord} updatedStage - 갱신할 스테이지
   * @param {boolean} shouldUnlockNext - 다음 스테이지 해금 여부
   * @returns {Promise<{
   *   savedStage: import("../models/types.js").StageRecord,
   *   unlockedNextStage: import("../models/types.js").StageRecord | null
   * }>} 저장 결과
   */
  async saveStageAndUnlockNext(updatedStage, shouldUnlockNext) {
    const validatedStage = validateStageRecord(updatedStage);
    const db = await this.ensureOpen();

    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORES.STAGES], "readwrite");
      const store = tx.objectStore(STORES.STAGES);

      /** @type {import("../models/types.js").StageRecord} */
      let finalSavedStage = validatedStage;
      /** @type {import("../models/types.js").StageRecord | null} */
      let unlockedNextStage = null;
      /** @type {Error | null} */
      let abortReason = null;

      tx.oncomplete = () =>
        resolve({
          savedStage: finalSavedStage,
          unlockedNextStage,
        });
      tx.onerror = () => {
        const reason = tx.error?.message ?? "트랜잭션 오류";
        reject(abortReason ?? new Error(`스테이지 저장 실패: ${reason}`));
      };
      tx.onabort = () => {
        const reason = tx.error?.message ?? "트랜잭션 중단";
        reject(
          abortReason ?? new Error(`스테이지 저장 중단: ${reason}`)
        );
      };

      const stageReq = store.get(validatedStage.stageNumber);
      stageReq.onsuccess = () => {
        const existingStage = stageReq.result;
        const staleReason = getStageStaleReason(existingStage, validatedStage);
        if (staleReason) {
          abortReason = new Error(staleReason);
          tx.abort();
          return;
        }

        finalSavedStage = mergeStageRecords(existingStage, validatedStage);
        store.put(finalSavedStage);

        if (shouldUnlockNext) {
          const nextReq = store.get(validatedStage.stageNumber + 1);
          nextReq.onsuccess = () => {
            const nextStage = nextReq.result;
            if (nextStage && !nextStage.isUnlocked) {
              const updatedNext = { ...nextStage, isUnlocked: true };
              store.put(updatedNext);
              unlockedNextStage = updatedNext;
            }
          };
        }
      };
    });
  }

  /**
   * 퀴즈 완료 시 최신 DB 진도·스테이지를 재조회·병합한 뒤 단일 트랜잭션으로 저장합니다.
   * 중간 실패 시 부분 저장 없이 전체가 롤백됩니다.
   * @param {import("../models/types.js").WordProgress[]} progressList - 저장할 진도 배열
   * @param {import("../models/types.js").StageRecord} updatedStage - 갱신할 스테이지
   * @param {boolean} shouldUnlockNext - 다음 스테이지 해금 여부
   * @param {{ baseProgressMap?: Map<string, import("../models/types.js").WordProgress> }} [options] - 병합 기준 옵션
   * @returns {Promise<{
   *   savedStage: import("../models/types.js").StageRecord,
   *   unlockedNextStage: import("../models/types.js").StageRecord | null,
   *   savedProgressList: import("../models/types.js").WordProgress[]
   * }>} 저장 결과
   */
  async saveQuizResult(
    progressList,
    updatedStage,
    shouldUnlockNext,
    options = {}
  ) {
    if (!Array.isArray(progressList)) {
      throw new TypeError("progressList는 배열이어야 합니다.");
    }

    const validatedProgress = progressList.map((entry) =>
      validateWordProgress(entry)
    );
    const validatedStage = validateStageRecord(updatedStage);
    const baseProgressMap =
      options?.baseProgressMap instanceof Map ? options.baseProgressMap : null;
    const db = await this.ensureOpen();

    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORES.PROGRESS, STORES.STAGES], "readwrite");
      const progressStore = tx.objectStore(STORES.PROGRESS);
      const stageStore = tx.objectStore(STORES.STAGES);

      /** @type {import("../models/types.js").StageRecord} */
      let finalSavedStage = validatedStage;
      /** @type {import("../models/types.js").StageRecord | null} */
      let unlockedNextStage = null;
      /** @type {import("../models/types.js").WordProgress[]} */
      const savedProgressList = [];
      /** @type {Error | null} */
      let abortReason = null;

      tx.oncomplete = () =>
        resolve({
          savedStage: finalSavedStage,
          unlockedNextStage,
          savedProgressList,
        });
      tx.onerror = () => {
        const reason = tx.error?.message ?? "트랜잭션 오류";
        reject(abortReason ?? new Error(`퀴즈 결과 저장 실패: ${reason}`));
      };
      tx.onabort = () => {
        const reason = tx.error?.message ?? "트랜잭션 중단";
        reject(
          abortReason ?? new Error(`퀴즈 결과 저장 중단: ${reason}`)
        );
      };

      for (const progress of validatedProgress) {
        const getReq = progressStore.get(progress.itemId);
        getReq.onsuccess = () => {
          const merged = mergeLatestWordProgress(
            getReq.result,
            progress,
            baseProgressMap?.get(progress.itemId) ?? null
          );
          savedProgressList.push(merged);
          progressStore.put(merged);
        };
      }

      const stageReq = stageStore.get(validatedStage.stageNumber);
      stageReq.onsuccess = () => {
        const existingStage = stageReq.result;
        const staleReason = getStageStaleReason(existingStage, validatedStage);
        if (staleReason) {
          abortReason = new Error(staleReason);
          tx.abort();
          return;
        }
        finalSavedStage = mergeStageRecords(existingStage, validatedStage);
        stageStore.put(finalSavedStage);

        if (shouldUnlockNext) {
          const nextReq = stageStore.get(validatedStage.stageNumber + 1);
          nextReq.onsuccess = () => {
            const nextStage = nextReq.result;
            if (nextStage && !nextStage.isUnlocked) {
              const updatedNext = { ...nextStage, isUnlocked: true };
              stageStore.put(updatedNext);
              unlockedNextStage = updatedNext;
            }
          };
        }
      };
    });
  }

  /**
   * 모든 단어의 학습 진도를 Map으로 조회합니다.
   * @returns {Promise<Map<string, import("../models/types.js").WordProgress>>} itemId 기준 진도 Map
   */
  async getAllWordProgress() {
    const db = await this.ensureOpen();
    const tx = db.transaction([STORES.PROGRESS], "readonly");
    const store = tx.objectStore(STORES.PROGRESS);
    const rows = await requestToPromise(store.getAll(), "학습 진도 조회");
    await waitForTransaction(tx, "학습 진도 조회");

    /** @type {Map<string, import("../models/types.js").WordProgress>} */
    const map = new Map();
    for (const row of rows) {
      // SRS 필드가 없는 구 기록은 기본값으로 보완해 반환합니다.
      map.set(row.itemId, validateWordProgress(row));
    }
    return map;
  }

  /**
   * 특정 단어의 학습 진도를 조회합니다.
   * @param {string} itemId - VocabularyItem ID
   * @returns {Promise<import("../models/types.js").WordProgress | null>} 진도 객체 또는 null
   */
  async getWordProgress(itemId) {
    if (typeof itemId !== "string" || itemId.trim() === "") {
      throw new TypeError("itemId는 비어 있지 않은 문자열이어야 합니다.");
    }

    const db = await this.ensureOpen();
    const tx = db.transaction([STORES.PROGRESS], "readonly");
    const store = tx.objectStore(STORES.PROGRESS);
    const row = await requestToPromise(store.get(itemId), "단일 진도 조회");
    await waitForTransaction(tx, "단일 진도 조회");
    return row ? validateWordProgress(row) : null;
  }

  /**
   * 여러 단어의 학습 진도를 저장 직전 최신 DB 값과 병합한 뒤 단일 트랜잭션으로 저장합니다.
   * @param {import("../models/types.js").WordProgress[]} progressList - 저장할 진도 배열
   * @param {{ baseProgressMap?: Map<string, import("../models/types.js").WordProgress> }} [options] - 병합 기준 옵션
   * @returns {Promise<import("../models/types.js").WordProgress[]>} 병합 후 저장된 진도 목록
   */
  async saveWordProgressBatch(progressList, options = {}) {
    if (!Array.isArray(progressList)) {
      throw new TypeError("progressList는 배열이어야 합니다.");
    }

    const validatedList = progressList.map((entry) =>
      validateWordProgress(entry)
    );
    if (validatedList.length === 0) {
      return [];
    }
    const seenItemIds = new Set();
    for (const progress of validatedList) {
      if (seenItemIds.has(progress.itemId)) {
        throw new RangeError(
          `진도 저장 목록에 중복된 itemId(${progress.itemId})가 있습니다.`
        );
      }
      seenItemIds.add(progress.itemId);
    }

    const baseProgressMap =
      options?.baseProgressMap instanceof Map ? options.baseProgressMap : null;
    const db = await this.ensureOpen();

    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORES.PROGRESS], "readwrite");
      const store = tx.objectStore(STORES.PROGRESS);
      /** @type {import("../models/types.js").WordProgress[]} */
      const savedList = [];

      tx.oncomplete = () => resolve(savedList);
      tx.onerror = () => {
        const reason = tx.error?.message ?? "트랜잭션 오류";
        reject(new Error(`진도 일괄 저장 실패: ${reason}`));
      };
      tx.onabort = () => {
        const reason = tx.error?.message ?? "트랜잭션 중단";
        reject(new Error(`진도 일괄 저장 중단: ${reason}`));
      };

      for (const progress of validatedList) {
        const getReq = store.get(progress.itemId);
        getReq.onsuccess = () => {
          const merged = mergeLatestWordProgress(
            getReq.result,
            progress,
            baseProgressMap?.get(progress.itemId) ?? null
          );
          savedList.push(merged);
          store.put(merged);
        };
      }
    });
  }

  /**
   * 파싱된 단어와 스테이지를 DB에 적재합니다.
   * - "merge_by_day": 새로 임포트한 Day만 갱신하고, 기존 다른 Day의 학습·스테이지 진도는 보존합니다.
   * - "replace_all": 기존 단어·스테이지·진도를 모두 비우고 새 데이터로 교체합니다.
   * @param {import("../models/types.js").VocabularyItem[]} items - 적재할 단어 배열
   * @param {import("../models/types.js").StageRecord[]} stages - 적재할 스테이지 배열
   * @param {Object} [options] - 적재 옵션
   * @param {"merge_by_day" | "replace_all"} [options.mode] - 적재 모드 (기본값: "merge_by_day")
   * @returns {Promise<{ totalItems: number, totalStages: number }>} 적재 후 전체 건수
   * @throws {RangeError | TypeError} 입력 데이터가 비어 있거나 모드가 잘못되었을 때 발생
   */
  async importDeck(items, stages, options = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      throw new RangeError("적재할 단어(items)가 최소 1개 이상 필요합니다.");
    }
    if (!Array.isArray(stages) || stages.length === 0) {
      throw new RangeError("적재할 스테이지(stages)가 최소 1개 이상 필요합니다.");
    }

    const mode = options.mode ?? "merge_by_day";
    if (mode !== "merge_by_day" && mode !== "replace_all") {
      throw new TypeError('mode는 "merge_by_day" 또는 "replace_all"이어야 합니다.');
    }

    const validatedItems = items.map((item) => createVocabularyItem(item));
    const validatedNewItemIds = new Set(validatedItems.map((item) => item.id));
    if (validatedNewItemIds.size !== validatedItems.length) {
      throw new RangeError("적재할 단어 목록에 중복된 ID가 있습니다.");
    }
    const validatedNewStages = stages.map((stage) => {
      const validatedStage = validateStageRecord(stage);
      for (const itemId of validatedStage.itemIds) {
        if (!validatedNewItemIds.has(itemId)) {
          throw new RangeError(
            `Stage ${validatedStage.stageNumber}이(가) 적재할 단어에 없는 ID(${itemId})를 참조합니다.`
          );
        }
      }
      return validatedStage;
    });
    const importedDays = new Set(validatedItems.map((item) => item.dayNumber));

    const mergeInfo = {
      importedDays: Array.from(importedDays).sort((a, b) => a - b),
      reusedItemCount: 0,
      preservedProgressCount: 0,
      deletedProgressCount: 0,
      /** @type {Array<{ dayNumber: number, compositionChanged: boolean, existingProgressCount: number, preservedProgressCount: number, deletedProgressCount: number }>} */
      overwrittenDays: [],
    };

    /**
     * 조회한 최신 DB 상태를 기준으로 병합 계획을 순수 계산합니다.
     * IndexedDB 트랜잭션 콜백 안에서 동기적으로 호출되어 읽기-수정-쓰기 원자성을 보장합니다.
     * @param {import("../models/types.js").VocabularyItem[]} existingItems - 기존 단어 목록
     * @param {import("../models/types.js").StageRecord[]} existingStages - 기존 스테이지 목록(stageNumber 정렬)
     * @param {Map<string, import("../models/types.js").WordProgress>} existingProgressMap - 기존 진도 맵
     * @returns {{ finalItems: import("../models/types.js").VocabularyItem[], normalizedStages: import("../models/types.js").StageRecord[], obsoleteItemIds: string[] }} 병합 계획
     */
    const buildMergePlan = (
      existingItems,
      existingStages,
      existingProgressMap
    ) => {
      let finalItems = validatedItems;
      let workingNewStages = validatedNewStages;
      /** @type {Array<Record<string, unknown>>} */
      let combinedStages = [];
      /** @type {string[]} */
      let obsoleteItemIds = [];

      if (mode === "merge_by_day") {
        // 같은 Day·영어 표현의 기존 아이템이 있으면 ID를 재사용해 단어별 진도가 끊기지 않게 합니다.
        const { items: reusedItems, idRemap, reusedIds, reusedCount } =
          reuseExistingItemIds(validatedItems, existingItems);
        mergeInfo.reusedItemCount = reusedCount;
        mergeInfo.preservedProgressCount = Array.from(reusedIds).filter((id) =>
          existingProgressMap.has(id)
        ).length;

        const remappedStages = validatedNewStages.map((stage) => ({
          ...stage,
          itemIds: stage.itemIds.map((id) => idRemap.get(id) ?? id),
        }));
        for (const stage of remappedStages) {
          if (new Set(stage.itemIds).size !== stage.itemIds.length) {
            throw new RangeError(
              `Stage ${stage.stageNumber} remap 후 itemIds에 중복 ID가 발생했습니다.`
            );
          }
        }
        workingNewStages = remappedStages;

        const keptItems = existingItems.filter(
          (item) => !importedDays.has(item.dayNumber)
        );
        obsoleteItemIds = existingItems
          .filter(
            (item) => importedDays.has(item.dayNumber) && !reusedIds.has(item.id)
          )
          .map((item) => item.id);
        mergeInfo.deletedProgressCount = obsoleteItemIds.filter((id) =>
          existingProgressMap.has(id)
        ).length;

        // Day 단위 아이템 집합을 비교해 스테이지 상태를 승계할지 판단합니다.
        /** @type {Map<number, Set<string>>} */
        const existingDayItemIds = new Map();
        for (const item of existingItems) {
          if (!existingDayItemIds.has(item.dayNumber)) {
            existingDayItemIds.set(item.dayNumber, new Set());
          }
          existingDayItemIds.get(item.dayNumber).add(item.id);
        }
        /** @type {Map<number, Set<string>>} */
        const newDayItemIds = new Map();
        for (const item of reusedItems) {
          if (!newDayItemIds.has(item.dayNumber)) {
            newDayItemIds.set(item.dayNumber, new Set());
          }
          newDayItemIds.get(item.dayNumber).add(item.id);
        }

        for (const dayNumber of importedDays) {
          const existingDayIds = existingDayItemIds.get(dayNumber);
          if (!existingDayIds) {
            continue;
          }
          const dayItems = existingItems.filter(
            (item) => item.dayNumber === dayNumber
          );
          mergeInfo.overwrittenDays.push({
            dayNumber,
            compositionChanged: !areItemIdSetsEqual(
              existingDayIds,
              newDayItemIds.get(dayNumber) ?? new Set()
            ),
            existingProgressCount: dayItems.filter((item) =>
              existingProgressMap.has(item.id)
            ).length,
            preservedProgressCount: dayItems.filter(
              (item) => reusedIds.has(item.id) && existingProgressMap.has(item.id)
            ).length,
            deletedProgressCount: dayItems.filter(
              (item) =>
                !reusedIds.has(item.id) && existingProgressMap.has(item.id)
            ).length,
          });
        }

        // 기존 Day의 스테이지 배정·클리어 상태를 보존하고, 새로 가져오거나 구성이 바뀐 스테이지는
        // stageIndexInDay가 아닌 실제 itemIds 집합 기준으로 상태를 승계합니다.
        const preserveUnchangedDayStages =
          options.preserveUnchangedDayStages !== false;
        /** @type {Map<number, import("../models/types.js").StageRecord[]>} */
        const existingStagesByDay = new Map();
        /** @type {Map<string, import("../models/types.js").StageRecord>} */
        const existingStageByItemSetKey = new Map();
        for (const existingStage of existingStages) {
          if (!existingStagesByDay.has(existingStage.dayNumber)) {
            existingStagesByDay.set(existingStage.dayNumber, []);
          }
          existingStagesByDay.get(existingStage.dayNumber).push(existingStage);
          const setKey = buildStageItemSetKey(
            existingStage.dayNumber,
            existingStage.itemIds
          );
          if (!existingStageByItemSetKey.has(setKey)) {
            existingStageByItemSetKey.set(setKey, existingStage);
          }
        }

        /** @type {Map<number, import("../models/types.js").StageRecord[]>} */
        const newStagesByDay = new Map();
        for (const newStage of workingNewStages) {
          if (!newStagesByDay.has(newStage.dayNumber)) {
            newStagesByDay.set(newStage.dayNumber, []);
          }
          newStagesByDay.get(newStage.dayNumber).push(newStage);
        }

        /** @type {Array<Record<string, unknown>>} */
        const resolvedImportedStages = [];
        for (const dayNumber of mergeInfo.importedDays) {
          const existingDayIds = existingDayItemIds.get(dayNumber);
          const newDayIds = newDayItemIds.get(dayNumber) ?? new Set();
          const existingDayStages = existingStagesByDay.get(dayNumber) ?? [];
          const dayUnchanged =
            Boolean(existingDayIds) &&
            areItemIdSetsEqual(existingDayIds, newDayIds);

          if (
            dayUnchanged &&
            preserveUnchangedDayStages &&
            existingDayStages.length > 0
          ) {
            for (const existingStage of existingDayStages) {
              resolvedImportedStages.push({
                ...existingStage,
                itemIds: [...existingStage.itemIds],
                isImportedNew: false,
                hasPreservedState: true,
              });
            }
            continue;
          }

          const candidateStages = newStagesByDay.get(dayNumber) ?? [];
          for (const stage of candidateStages) {
            const matchedExisting = existingStageByItemSetKey.get(
              buildStageItemSetKey(stage.dayNumber, stage.itemIds)
            );
            if (!matchedExisting) {
              resolvedImportedStages.push({
                ...stage,
                isUnlocked: false,
                isFlashcardCompleted: false,
                isFirstQuizPassed: false,
                isCleared: false,
                bestFirstRate: 0,
                bestCumulativeRate: 0,
                stars: 0,
                isImportedNew: true,
                hasPreservedState: false,
              });
            } else {
              resolvedImportedStages.push({
                ...stage,
                isUnlocked: matchedExisting.isUnlocked,
                isFlashcardCompleted: matchedExisting.isFlashcardCompleted,
                isFirstQuizPassed: matchedExisting.isFirstQuizPassed,
                isCleared: matchedExisting.isCleared,
                bestFirstRate: matchedExisting.bestFirstRate,
                bestCumulativeRate: matchedExisting.bestCumulativeRate,
                stars: matchedExisting.stars,
                isImportedNew: true,
                hasPreservedState: true,
              });
            }
          }
        }

        const keptStages = existingStages
          .filter((stage) => !importedDays.has(stage.dayNumber))
          .map((stage) => ({ ...stage, isImportedNew: false }));

        finalItems = [...keptItems, ...reusedItems];
        combinedStages = [...keptStages, ...resolvedImportedStages];
      } else {
        combinedStages = workingNewStages.map((stage) => ({
          ...stage,
          isImportedNew: true,
        }));
      }

      combinedStages.sort(
        (a, b) =>
          a.dayNumber - b.dayNumber || a.stageIndexInDay - b.stageIndexInDay
      );

      /** @type {import("../models/types.js").StageRecord[]} */
      const normalizedStages = [];
      for (let idx = 0; idx < combinedStages.length; idx += 1) {
        const current = combinedStages[idx];
        const prevCleared =
          idx > 0 ? normalizedStages[idx - 1].isCleared : false;
        const unlocked =
          idx === 0
            ? true
            : current.isImportedNew && !current.hasPreservedState
              ? prevCleared
              : current.isUnlocked || prevCleared;

        normalizedStages.push({
          stageNumber: idx + 1,
          dayNumber: current.dayNumber,
          stageIndexInDay: current.stageIndexInDay,
          itemIds: [...current.itemIds],
          isUnlocked: unlocked,
          isFlashcardCompleted: current.isFlashcardCompleted,
          isFirstQuizPassed: current.isFirstQuizPassed,
          isCleared: current.isCleared,
          bestFirstRate: current.bestFirstRate,
          bestCumulativeRate: current.bestCumulativeRate,
          stars: current.stars,
        });
      }

      const finalItemIds = new Set();
      for (const item of finalItems) {
        if (finalItemIds.has(item.id)) {
          throw new RangeError(`적재 결과에 중복된 단어 ID(${item.id})가 있습니다.`);
        }
        finalItemIds.add(item.id);
      }
      for (const stage of normalizedStages) {
        if (new Set(stage.itemIds).size !== stage.itemIds.length) {
          throw new RangeError(
            `Stage ${stage.stageNumber} itemIds에 중복 ID가 있습니다.`
          );
        }
        for (const itemId of stage.itemIds) {
          if (!finalItemIds.has(itemId)) {
            throw new RangeError(
              `Stage ${stage.stageNumber}이(가) 존재하지 않는 단어 ID(${itemId})를 참조합니다.`
            );
          }
        }
      }

      return { finalItems, normalizedStages, obsoleteItemIds };
    };

    const db = await this.ensureOpen();

    if (mode === "replace_all") {
      const normalizedStages = buildMergePlan([], [], new Map()).normalizedStages;
      const tx = db.transaction(
        [STORES.VOCABULARY, STORES.STAGES, STORES.PROGRESS],
        "readwrite"
      );
      const vocabStore = tx.objectStore(STORES.VOCABULARY);
      const stageStore = tx.objectStore(STORES.STAGES);
      const progressStore = tx.objectStore(STORES.PROGRESS);

      vocabStore.clear();
      stageStore.clear();
      progressStore.clear();
      for (const item of validatedItems) {
        vocabStore.put(item);
      }
      for (const stage of normalizedStages) {
        stageStore.put(stage);
      }

      await waitForTransaction(tx, "단어장 및 스테이지 적재");
      return {
        totalItems: validatedItems.length,
        totalStages: normalizedStages.length,
        ...mergeInfo,
      };
    }

    // merge_by_day: 조회와 쓰기를 같은 readwrite 트랜잭션에서 처리해 중간 변경 유실을 막습니다.
    const tx = db.transaction(
      [STORES.VOCABULARY, STORES.STAGES, STORES.PROGRESS],
      "readwrite"
    );
    const vocabStore = tx.objectStore(STORES.VOCABULARY);
    const stageStore = tx.objectStore(STORES.STAGES);
    const progressStore = tx.objectStore(STORES.PROGRESS);

    /** @type {{ finalItems: import("../models/types.js").VocabularyItem[], normalizedStages: import("../models/types.js").StageRecord[], obsoleteItemIds: string[] } | null} */
    let plan = null;

    await new Promise((resolve, reject) => {
      let settled = false;
      const rejectOnce = (error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      };
      tx.oncomplete = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      tx.onerror = () => {
        const reason = tx.error?.message ?? "트랜잭션 오류";
        rejectOnce(new Error(`단어장 및 스테이지 적재 실패: ${reason}`));
      };
      tx.onabort = () => {
        const reason = tx.error?.message ?? "트랜잭션 중단";
        rejectOnce(new Error(`단어장 및 스테이지 적재 중단: ${reason}`));
      };

      const itemsReq = vocabStore.getAll();
      const stagesReq = stageStore.getAll();
      const progressReq = progressStore.getAll();
      let pendingReads = 3;

      const onReadError = (event) => {
        const requestError = event?.target?.error;
        rejectOnce(
          new Error(
            `단어장 적재용 조회 실패: ${requestError?.message ?? "알 수 없는 오류"}`
          )
        );
        try {
          tx.abort();
        } catch {
          // 이미 종료된 트랜잭션 무시
        }
      };
      itemsReq.onerror = onReadError;
      stagesReq.onerror = onReadError;
      progressReq.onerror = onReadError;

      const onAllReadsReady = () => {
        pendingReads -= 1;
        if (pendingReads !== 0) {
          return;
        }
        try {
          const existingProgressMap = new Map();
          for (const row of progressReq.result) {
            const validated = validateWordProgress(row);
            existingProgressMap.set(validated.itemId, validated);
          }
          const existingStages = [...stagesReq.result].sort(
            (a, b) => a.stageNumber - b.stageNumber
          );
          plan = buildMergePlan(
            itemsReq.result,
            existingStages,
            existingProgressMap
          );
          if (!plan) {
            throw new Error("병합 계획을 생성하지 못했습니다.");
          }

          vocabStore.clear();
          stageStore.clear();
          for (const oldId of plan.obsoleteItemIds) {
            progressStore.delete(oldId);
          }
          for (const item of plan.finalItems) {
            vocabStore.put(item);
          }
          for (const stage of plan.normalizedStages) {
            stageStore.put(stage);
          }
        } catch (error) {
          rejectOnce(error);
          try {
            tx.abort();
          } catch {
            // 이미 종료된 트랜잭션 무시
          }
        }
      };
      itemsReq.onsuccess = onAllReadsReady;
      stagesReq.onsuccess = onAllReadsReady;
      progressReq.onsuccess = onAllReadsReady;
    });

    if (!plan) {
      throw new Error("단어장 적재 결과를 생성하지 못했습니다.");
    }
    return {
      totalItems: plan.finalItems.length,
      totalStages: plan.normalizedStages.length,
      ...mergeInfo,
    };
  }

  /**
   * 전체 데이터(단어, 스테이지, 진도, 설정)를 JSON 문자열로 내보냅니다.
   * @returns {Promise<string>} JSON 직렬화된 백업 문자열
   */
  async exportBackupJson() {
    const [vocabularyItems, stages, progressMap, settings] = await Promise.all([
      this.getAllVocabularyItems(),
      this.getAllStages(),
      this.getAllWordProgress(),
      this.getSettings(),
    ]);

    // 보안상 PIN 해시·솔트·잠금 상태는 백업 파일에서 제외합니다.
    const exportSettings = {
      ...settings,
      hiddenPinHash: null,
      hiddenPinSalt: null,
      hiddenPinHashVersion: null,
      hiddenPinFailedAttempts: 0,
      hiddenPinLockedUntil: null,
    };

    const payload = {
      version: BACKUP_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      vocabularyItems,
      stages,
      wordProgress: Array.from(progressMap.values()),
      settings: exportSettings,
    };

    return JSON.stringify(payload, null, 2);
  }

  /**
   * JSON 백업 문자열 또는 객체를 사전 검증한 뒤 전체 데이터를 원자적으로 복원합니다.
   * 검증에 실패하면 기존 DB 데이터를 전혀 지우지 않고 예외를 발생시킵니다.
   * @param {string | Record<string, unknown>} jsonInput - 백업 JSON 문자열 또는 파싱된 객체
   * @returns {Promise<{ itemCount: number, stageCount: number, progressCount: number }>} 복원 건수
   * @throws {SyntaxError | TypeError | RangeError} JSON 구문 또는 스키마가 유효하지 않을 때 발생
   */
  async importBackupJson(jsonInput) {
    const byteLengthOf = (text) => {
      if (typeof TextEncoder === "function") {
        return new TextEncoder().encode(text).length;
      }
      return text.length;
    };

    let parsed;
    if (typeof jsonInput === "string") {
      if (byteLengthOf(jsonInput) > MAX_BACKUP_JSON_BYTES) {
        throw new RangeError(
          `백업 JSON 크기가 허용 상한(${MAX_BACKUP_JSON_BYTES}바이트)을 초과했습니다.`
        );
      }
      try {
        parsed = JSON.parse(jsonInput);
      } catch (err) {
        throw new SyntaxError(
          `백업 JSON 형식이 올바르지 않습니다: ${err.message}`
        );
      }
    } else if (jsonInput && typeof jsonInput === "object") {
      let serialized;
      try {
        serialized = JSON.stringify(jsonInput);
      } catch (err) {
        throw new TypeError(
          `백업 객체를 직렬화할 수 없습니다: ${err.message}`
        );
      }
      if (typeof serialized !== "string") {
        throw new TypeError("백업 입력은 JSON 문자열 또는 객체여야 합니다.");
      }
      if (byteLengthOf(serialized) > MAX_BACKUP_JSON_BYTES) {
        throw new RangeError(
          `백업 JSON 크기가 허용 상한(${MAX_BACKUP_JSON_BYTES}바이트)을 초과했습니다.`
        );
      }
      parsed = jsonInput;
    } else {
      throw new TypeError("백업 입력은 JSON 문자열 또는 객체여야 합니다.");
    }

    if (!parsed || typeof parsed !== "object") {
      throw new TypeError("백업 데이터가 유효한 JSON 객체가 아닙니다.");
    }
    if (parsed.version !== BACKUP_SCHEMA_VERSION) {
      throw new RangeError(
        `지원하지 않는 백업 버전입니다: ${String(parsed.version)}`
      );
    }
    if (!Array.isArray(parsed.vocabularyItems)) {
      throw new TypeError("백업 데이터에 vocabularyItems 배열이 없습니다.");
    }
    if (!Array.isArray(parsed.stages)) {
      throw new TypeError("백업 데이터에 stages 배열이 없습니다.");
    }
    if (!Array.isArray(parsed.wordProgress)) {
      throw new TypeError("백업 데이터에 wordProgress 배열이 없습니다.");
    }
    if (parsed.vocabularyItems.length > MAX_BACKUP_ITEMS) {
      throw new RangeError(
        `백업 단어 수(${parsed.vocabularyItems.length}개)가 허용 상한(${MAX_BACKUP_ITEMS}개)을 초과했습니다.`
      );
    }
    if (parsed.stages.length > MAX_BACKUP_STAGES) {
      throw new RangeError(
        `백업 스테이지 수(${parsed.stages.length}개)가 허용 상한(${MAX_BACKUP_STAGES}개)을 초과했습니다.`
      );
    }
    if (parsed.wordProgress.length > MAX_BACKUP_PROGRESS) {
      throw new RangeError(
        `백업 진도 건수(${parsed.wordProgress.length}건)가 허용 상한(${MAX_BACKUP_PROGRESS}건)을 초과했습니다.`
      );
    }

    const validatedItems = parsed.vocabularyItems.map((raw) => {
      const item = createVocabularyItem(raw);
      if (
        item.id.length > MAX_BACKUP_FIELD_LENGTH ||
        item.english.length > MAX_BACKUP_FIELD_LENGTH ||
        item.korean.length > MAX_BACKUP_FIELD_LENGTH ||
        item.phonetic.length > MAX_BACKUP_FIELD_LENGTH ||
        item.exampleEn.length > MAX_BACKUP_FIELD_LENGTH ||
        item.exampleKo.length > MAX_BACKUP_FIELD_LENGTH
      ) {
        throw new RangeError(
          `백업 단어(${item.id})의 필드 길이가 허용 상한(${MAX_BACKUP_FIELD_LENGTH}자)을 초과했습니다.`
        );
      }
      return item;
    });
    /** @type {Set<string>} */
    const vocabIdSet = new Set();
    for (const item of validatedItems) {
      if (vocabIdSet.has(item.id)) {
        throw new RangeError(
          `백업 데이터에 중복된 단어 ID(${item.id})가 있습니다.`
        );
      }
      vocabIdSet.add(item.id);
    }

    const validatedStages = parsed.stages.map((raw) =>
      validateStageRecord(raw)
    );
    /** @type {Set<number>} */
    const seenStageNumbers = new Set();
    for (const stage of validatedStages) {
      if (seenStageNumbers.has(stage.stageNumber)) {
        throw new RangeError(
          `백업 데이터에 중복된 stageNumber(${stage.stageNumber})가 있습니다.`
        );
      }
      seenStageNumbers.add(stage.stageNumber);
      for (const itemId of stage.itemIds) {
        if (!vocabIdSet.has(itemId)) {
          throw new RangeError(
            `Stage ${stage.stageNumber}이(가) 존재하지 않는 단어 ID(${itemId})를 참조합니다.`
          );
        }
      }
    }

    const validatedProgress = parsed.wordProgress.map((raw) =>
      validateWordProgress(raw)
    );
    /** @type {Set<string>} */
    const progressItemIds = new Set();
    for (const progress of validatedProgress) {
      if (progressItemIds.has(progress.itemId)) {
        throw new RangeError(
          `백업 데이터에 중복된 진도 itemId(${progress.itemId})가 있습니다.`
        );
      }
      progressItemIds.add(progress.itemId);
      if (!vocabIdSet.has(progress.itemId)) {
        throw new RangeError(
          `백업 데이터의 진도가 존재하지 않는 단어 ID(${progress.itemId})를 참조합니다.`
        );
      }
    }
    const validatedSettings = parsed.settings
      ? createDefaultSettings(parsed.settings)
      : createDefaultSettings();

    const db = await this.ensureOpen();
    const tx = db.transaction(
      [STORES.VOCABULARY, STORES.STAGES, STORES.PROGRESS, STORES.SETTINGS],
      "readwrite"
    );

    const vocabStore = tx.objectStore(STORES.VOCABULARY);
    const stageStore = tx.objectStore(STORES.STAGES);
    const progressStore = tx.objectStore(STORES.PROGRESS);
    const settingsStore = tx.objectStore(STORES.SETTINGS);

    vocabStore.clear();
    stageStore.clear();
    progressStore.clear();
    settingsStore.clear();

    for (const item of validatedItems) {
      vocabStore.put(item);
    }
    for (const stage of validatedStages) {
      stageStore.put(stage);
    }
    for (const progress of validatedProgress) {
      progressStore.put(progress);
    }
    settingsStore.put(validatedSettings);

    await waitForTransaction(tx, "백업 JSON 복원");
    return {
      itemCount: validatedItems.length,
      stageCount: validatedStages.length,
      progressCount: validatedProgress.length,
      pinResetRequired: validatedSettings.hiddenPinHash === null,
    };
  }

  /**
   * 저장소 내 모든 데이터(단어, 스테이지, 진도, 설정)를 완전히 비웁니다.
   * @returns {Promise<void>} 초기화 완료 Promise
   */
  async clearAllData() {
    const db = await this.ensureOpen();
    const tx = db.transaction(
      [STORES.VOCABULARY, STORES.STAGES, STORES.PROGRESS, STORES.SETTINGS],
      "readwrite"
    );
    tx.objectStore(STORES.VOCABULARY).clear();
    tx.objectStore(STORES.STAGES).clear();
    tx.objectStore(STORES.PROGRESS).clear();
    tx.objectStore(STORES.SETTINGS).clear();
    await waitForTransaction(tx, "전체 데이터 초기화");
  }
}


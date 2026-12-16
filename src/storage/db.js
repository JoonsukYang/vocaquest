import {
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
  if (p.lastStudiedAt !== null && typeof p.lastStudiedAt !== "string") {
    throw new TypeError("wordProgress.lastStudiedAt는 문자열 또는 null이어야 합니다.");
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
  const isMastered = p.isMastered === undefined ? false : p.isMastered;
  if (typeof isMastered !== "boolean") {
    throw new TypeError("wordProgress.isMastered는 boolean이어야 합니다.");
  }

  return {
    itemId: p.itemId,
    wrongCount: p.wrongCount,
    correctCount: p.correctCount,
    streak: p.streak,
    lastStudiedAt: p.lastStudiedAt,
    repetitions,
    exposures,
    intervalDays,
    dueAt,
    isMastered,
  };
}

/**
 * 병합 가져오기 시 기존 아이템과 새 아이템을 대조하기 위한 정규화 매칭 키를 만듭니다.
 * @param {import("../models/types.js").VocabularyItem} item - 단어 아이템
 * @returns {string} Day 번호와 정규화된 영어 표현을 결합한 키
 */
export function buildItemMatchKey(item) {
  const normalizedEnglish = item.english.trim().toLowerCase().replace(/\s+/g, " ");
  return `${item.dayNumber}::${normalizedEnglish}`;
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

  const items = newItems.map((item) => {
    const existing = existingByKey.get(buildItemMatchKey(item));
    if (existing) {
      reusedCount += 1;
      reusedIds.add(existing.id);
      idRemap.set(item.id, existing.id);
      return { ...item, id: existing.id };
    }
    idRemap.set(item.id, item.id);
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
  const dbMs =
    typeof dbValid.lastStudiedAt === "string"
      ? Date.parse(dbValid.lastStudiedAt)
      : NaN;
  const inMs =
    typeof incomingValid.lastStudiedAt === "string"
      ? Date.parse(incomingValid.lastStudiedAt)
      : NaN;
  const dbIsNewer =
    Number.isFinite(dbMs) && (!Number.isFinite(inMs) || dbMs > inMs);
  const latestSource = dbIsNewer ? dbValid : incomingValid;

  if (baseSnapshot) {
    const baseValid = validateWordProgress(baseSnapshot);
    const dWrong = Math.max(0, incomingValid.wrongCount - baseValid.wrongCount);
    const dCorrect = Math.max(0, incomingValid.correctCount - baseValid.correctCount);
    const dRep = Math.max(0, incomingValid.repetitions - baseValid.repetitions);
    const dExp = Math.max(0, incomingValid.exposures - baseValid.exposures);

    const dbChanged =
      dbIsNewer ||
      dbValid.wrongCount !== baseValid.wrongCount ||
      dbValid.correctCount !== baseValid.correctCount ||
      dbValid.repetitions !== baseValid.repetitions ||
      dbValid.exposures !== baseValid.exposures;

    if (!dbChanged) {
      return incomingValid;
    }

    return {
      itemId: incomingValid.itemId,
      wrongCount: dbValid.wrongCount + dWrong,
      correctCount: dbValid.correctCount + dCorrect,
      repetitions: dbValid.repetitions + dRep,
      exposures: dbValid.exposures + dExp,
      streak: latestSource.streak,
      lastStudiedAt: latestSource.lastStudiedAt,
      intervalDays: latestSource.intervalDays,
      dueAt: latestSource.dueAt,
      isMastered: latestSource.isMastered,
    };
  }

  return {
    itemId: incomingValid.itemId,
    wrongCount: Math.max(dbValid.wrongCount, incomingValid.wrongCount),
    correctCount: Math.max(dbValid.correctCount, incomingValid.correctCount),
    repetitions: Math.max(dbValid.repetitions, incomingValid.repetitions),
    exposures: Math.max(dbValid.exposures, incomingValid.exposures),
    streak: latestSource.streak,
    lastStudiedAt: latestSource.lastStudiedAt,
    intervalDays: latestSource.intervalDays,
    dueAt: latestSource.dueAt,
    isMastered: latestSource.isMastered,
  };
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
   * @returns {Promise<IDBDatabase>} 열린 IDBDatabase 인스턴스
   * @throws {Error} IndexedDB를 사용할 수 없거나 열기 실패 시 발생
   */
  open() {
    if (this.db) {
      return Promise.resolve(this.db);
    }
    if (typeof indexedDB === "undefined") {
      return Promise.reject(
        new Error("이 환경은 IndexedDB를 지원하지 않습니다.")
      );
    }

    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, DB_VERSION);

      request.onupgradeneeded = () => {
        const db = request.result;

        if (!db.objectStoreNames.contains(STORES.VOCABULARY)) {
          const vocabStore = db.createObjectStore(STORES.VOCABULARY, {
            keyPath: "id",
          });
          vocabStore.createIndex("by_day", "dayNumber", { unique: false });
        }

        if (!db.objectStoreNames.contains(STORES.STAGES)) {
          const stageStore = db.createObjectStore(STORES.STAGES, {
            keyPath: "stageNumber",
          });
          stageStore.createIndex("by_day", "dayNumber", { unique: false });
        }

        if (!db.objectStoreNames.contains(STORES.PROGRESS)) {
          db.createObjectStore(STORES.PROGRESS, { keyPath: "itemId" });
        }

        if (!db.objectStoreNames.contains(STORES.SETTINGS)) {
          db.createObjectStore(STORES.SETTINGS, { keyPath: "id" });
        }
      };

      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          if (this.db === db) {
            this.db = null;
          }
        };
        this.db = db;
        resolve(db);
      };

      request.onerror = () => {
        const reason = request.error?.message ?? "DB 열기 실패";
        reject(new Error(`IndexedDB(${this.dbName}) 열기 실패: ${reason}`));
      };

      request.onblocked = () => {
        reject(
          new Error(
            `IndexedDB(${this.dbName}) 업그레이드가 다른 열린 탭에 의해 차단되었습니다.`
          )
        );
      };
    });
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

      /** @type {import("../models/types.js").StageRecord | null} */
      let unlockedNextStage = null;

      tx.oncomplete = () =>
        resolve({
          savedStage: validatedStage,
          unlockedNextStage,
        });
      tx.onerror = () => {
        const reason = tx.error?.message ?? "트랜잭션 오류";
        reject(new Error(`스테이지 저장 실패: ${reason}`));
      };
      tx.onabort = () => {
        const reason = tx.error?.message ?? "트랜잭션 중단";
        reject(new Error(`스테이지 저장 중단: ${reason}`));
      };

      store.put(validatedStage);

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

      tx.oncomplete = () =>
        resolve({
          savedStage: finalSavedStage,
          unlockedNextStage,
          savedProgressList,
        });
      tx.onerror = () => {
        const reason = tx.error?.message ?? "트랜잭션 오류";
        reject(new Error(`퀴즈 결과 저장 실패: ${reason}`));
      };
      tx.onabort = () => {
        const reason = tx.error?.message ?? "트랜잭션 중단";
        reject(new Error(`퀴즈 결과 저장 중단: ${reason}`));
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
        if (existingStage) {
          finalSavedStage = {
            ...validatedStage,
            isUnlocked: existingStage.isUnlocked || validatedStage.isUnlocked,
            isFlashcardCompleted:
              existingStage.isFlashcardCompleted ||
              validatedStage.isFlashcardCompleted,
            isFirstQuizPassed:
              existingStage.isFirstQuizPassed ||
              validatedStage.isFirstQuizPassed,
            isCleared: existingStage.isCleared || validatedStage.isCleared,
            bestFirstRate: Math.max(
              existingStage.bestFirstRate ?? 0,
              validatedStage.bestFirstRate
            ),
            bestCumulativeRate: Math.max(
              existingStage.bestCumulativeRate ?? 0,
              validatedStage.bestCumulativeRate
            ),
            stars: Math.max(existingStage.stars ?? 0, validatedStage.stars),
          };
        }
        stageStore.put(finalSavedStage);
      };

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
    const validatedNewStages = stages.map((stage) => validateStageRecord(stage));
    const importedDays = new Set(validatedItems.map((item) => item.dayNumber));

    const mergeInfo = {
      importedDays: Array.from(importedDays).sort((a, b) => a - b),
      reusedItemCount: 0,
      preservedProgressCount: 0,
      deletedProgressCount: 0,
      /** @type {Array<{ dayNumber: number, compositionChanged: boolean, existingProgressCount: number, preservedProgressCount: number, deletedProgressCount: number }>} */
      overwrittenDays: [],
    };

    let finalItems = validatedItems;
    let workingNewStages = validatedNewStages;
    /** @type {Array<Record<string, unknown>>} */
    let combinedStages = [];
    /** @type {string[]} */
    let obsoleteItemIds = [];

    if (mode === "merge_by_day") {
      const existingItems = await this.getAllVocabularyItems();
      const existingStages = await this.getAllStages();
      const existingProgressMap = await this.getAllWordProgress();

      // 같은 Day·영어 표현의 기존 아이템이 있으면 ID를 재사용해 단어별 진도가 끊기지 않게 합니다.
      const { items: reusedItems, idRemap, reusedIds, reusedCount } =
        reuseExistingItemIds(validatedItems, existingItems);
      mergeInfo.reusedItemCount = reusedCount;
      mergeInfo.preservedProgressCount = Array.from(reusedIds).filter((id) =>
        existingProgressMap.has(id)
      ).length;

      workingNewStages = validatedNewStages.map((stage) => ({
        ...stage,
        itemIds: stage.itemIds.map((id) => idRemap.get(id) ?? id),
      }));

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
      const preserveUnchangedDayStages = options.preserveUnchangedDayStages !== false;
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
      (a, b) => a.dayNumber - b.dayNumber || a.stageIndexInDay - b.stageIndexInDay
    );

    /** @type {import("../models/types.js").StageRecord[]} */
    const normalizedStages = [];
    for (let idx = 0; idx < combinedStages.length; idx += 1) {
      const current = combinedStages[idx];
      const prevCleared = idx > 0 ? normalizedStages[idx - 1].isCleared : false;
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

    const db = await this.ensureOpen();
    const tx = db.transaction(
      [STORES.VOCABULARY, STORES.STAGES, STORES.PROGRESS],
      "readwrite"
    );

    const vocabStore = tx.objectStore(STORES.VOCABULARY);
    const stageStore = tx.objectStore(STORES.STAGES);
    const progressStore = tx.objectStore(STORES.PROGRESS);

    vocabStore.clear();
    stageStore.clear();

    if (mode === "replace_all") {
      progressStore.clear();
    } else {
      for (const oldId of obsoleteItemIds) {
        progressStore.delete(oldId);
      }
    }

    for (const item of finalItems) {
      vocabStore.put(item);
    }
    for (const stage of normalizedStages) {
      stageStore.put(stage);
    }

    await waitForTransaction(tx, "단어장 및 스테이지 적재");
    return {
      totalItems: finalItems.length,
      totalStages: normalizedStages.length,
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
    let parsed;
    if (typeof jsonInput === "string") {
      if (jsonInput.length > MAX_BACKUP_JSON_BYTES) {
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


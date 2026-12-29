/**
 * @typedef {"word" | "idiom"} ItemType
 */

/**
 * @typedef {"mixed" | "ko_to_en" | "en_to_ko"} QuizDirectionMode
 */

/**
 * @typedef {"ko_to_en" | "en_to_ko"} QuestionDirection
 */

/**
 * @typedef {Object} VocabularyItem
 * @property {string} id - 고유 식별자
 * @property {number} dayNumber - 교재 Day 번호 (1 이상 정수)
 * @property {ItemType} itemType - 항목 유형 ("word" | "idiom")
 * @property {string} english - 영어 단어 또는 관용구
 * @property {string} korean - 한국어 뜻
 * @property {string} phonetic - 발음 기호 (선택, 빈 문자열 가능)
 * @property {string} exampleEn - 영어 예문 (선택, 빈 문자열 가능)
 * @property {string} exampleKo - 한국어 예문 해석 (선택, 빈 문자열 가능)
 */

/**
 * @typedef {Object} StageRecord
 * @property {number} stageNumber - 스테이지 번호 (1부터 시작)
 * @property {number} dayNumber - 소속 Day 번호
 * @property {number} stageIndexInDay - Day 내부 순번 (1, 2, 3...)
 * @property {string[]} itemIds - 해당 스테이지에 배정된 VocabularyItem ID 배열
 * @property {boolean} isUnlocked - 해금 여부
 * @property {boolean} isFlashcardCompleted - 플래시카드 10개 숙지 완료 여부
 * @property {boolean} isFirstQuizPassed - 1차 퀴즈 통과 여부
 * @property {boolean} isCleared - 스테이지 최종 통과(누적 포함) 여부
 * @property {number} bestFirstRate - 1차 퀴즈 최고 정답률 (0~100)
 * @property {number} bestCumulativeRate - 누적 퀴즈 최고 정답률 (0~100)
 * @property {number} stars - 획득 별점 (0~3)
 */

/**
 * @typedef {Object} WordProgress
 * @property {string} itemId - VocabularyItem ID
 * @property {number} wrongCount - 누적 오답 횟수
 * @property {number} correctCount - 누적 정답 횟수
 * @property {number} streak - 연속 정답 횟수
 * @property {string | null} lastStudiedAt - 마지막 학습 시각 (ISO 8601 문자열)
 * @property {number} repetitions - 누적 인출(퀴즈 답변) 횟수
 * @property {number} exposures - 누적 노출 횟수(플래시카드 포함)
 * @property {number} intervalDays - 현재 SRS 간격(일, 신규 단어는 0)
 * @property {string | null} dueAt - 다음 복습 예정 시각 (ISO 8601, null이면 즉시 복습 대상)
 * @property {boolean} isMastered - 졸업(유지 복습 단계) 여부
 * @property {number | null} fsrsDifficulty - FSRS 난이도 D (1~10, 미초기화 시 null)
 * @property {number | null} fsrsStability - FSRS 안정성 S (일, 0 초과, 미초기화 시 null)
 * @property {number} fsrsLapses - FSRS 실패(Again) 누적 횟수
 * @property {"new" | "learning" | "review" | "relearning"} fsrsState - FSRS 학습 상태
 * @property {string | null} fsrsLastReviewAt - 마지막 FSRS 복습 시각 (ISO 8601, null이면 미복습)
 */

/**
 * @typedef {Object} AppSettings
 * @property {string} id - 설정 레코드 고정 키 ("global")
 * @property {boolean} requireFlashcardBeforeQuiz - 1차 퀴즈 해금 시 플래시카드 완료 필수 여부
 * @property {number} firstQuizPassPercent - 1차 퀴즈 통과 기준 정답률 (1~100)
 * @property {number} cumulativeQuizPassPercent - 누적 퀴즈 통과 기준 정답률 (1~100, 구 설정 호환용으로 유지하며 허용 오답 수에서 자동 계산)
 * @property {number} cumulativeAllowedWrongCount - 누적 퀴즈에서 통과 가능한 오답 수 (0~50)
 * @property {number} cumulativeQuestionCount - 누적 퀴즈 출제 문항 수 (1~50)
 * @property {number} wrongWeightMultiplier - 오답 가중치 배수 (0~10)
 * @property {QuizDirectionMode} quizDirection - 퀴즈 출제 방향 ("mixed" | "ko_to_en" | "en_to_ko")
 * @property {number} selfApproveLimitPerQuiz - 영어→한글 문항의 "유사 뜻 인정" 퀴즈당 허용 횟수 (0=비활성, 0~10)
 * @property {number} ttsRate - 영어 발음 재생 속도 (0.5~1.5)
 * @property {number} srsGraduationIntervalDays - SRS 졸업 간격 기준(일, 7~90)
 * @property {number} srsGraduationStreak - SRS 졸업 연속 정답 기준 (1~10)
 * @property {number} srsMaintenanceIntervalDays - 졸업 후 유지 복습 간격(일, 14~180)
 * @property {number} wrongRetryIntervalDays - 오답 후 재출제까지 간격(일, 0~7)
 * @property {"off" | "exposure" | "grade"} flashcardRecordMode - 플래시카드 학습 기록 방식
 * @property {string | null} hiddenPinHash - 히든 메뉴 PIN 해시 (미설정 시 null)
 * @property {string | null} hiddenPinSalt - 히든 메뉴 PIN 솔트 (미설정 시 null)
 * @property {number | null} hiddenPinHashVersion - PIN 해시 버전 (미설정: null, 구 SHA-256: 1, PBKDF2: 2)
 * @property {number} hiddenPinFailedAttempts - 연속 PIN 인증 실패 횟수 (0 이상 정수)
 * @property {string | null} hiddenPinLockedUntil - PIN 잠금 해제 시각 ISO 8601 문자열 (미잠금 시 null)
 */

/**
 * @typedef {Object} QuizQuestion
 * @property {string} itemId - 출제 대상 VocabularyItem ID
 * @property {QuestionDirection} direction - 문항 출제 방향 ("ko_to_en" | "en_to_ko")
 * @property {string} promptKorean - 한국어 뜻
 * @property {string} expectedEnglish - 영어 단어/관용구
 * @property {ItemType} itemType - 항목 유형 ("word" | "idiom")
 * @property {string} phonetic - 발음 기호
 * @property {string} exampleEn - 참고 예문
 * @property {boolean} isCumulative - 누적 퀴즈 문항 여부
 */

/**
 * @typedef {Object} ImportRowError
 * @property {number} lineNumber - 오류가 발생한 CSV 행 번호 (1부터 시작)
 * @property {string} rawLine - 원본 행 문자열
 * @property {string} reason - 오류 사유
 */

/**
 * @typedef {Object} ImportReport
 * @property {VocabularyItem[]} items - 파싱에 성공한 단어 목록
 * @property {StageRecord[]} stages - Day별 분할 생성된 스테이지 목록
 * @property {ImportRowError[]} errors - 행 단위 오류 목록
 * @property {string[]} warnings - 비율 불균형 등 비차단 경고 목록
 */

const VALID_QUIZ_DIRECTIONS = ["mixed", "ko_to_en", "en_to_ko"];

/**
 * 단어장 중복 판정과 재가져오기 ID 매칭에서 공통으로 사용하는 영어 표현 정규화입니다.
 * 앞뒤 공백 제거, 소문자 변환, 연속 공백 1칸 축소를 적용합니다.
 * @param {string} english - 원본 영어 단어/관용구
 * @returns {string} 정규화된 영어 표현
 * @throws {TypeError} 문자열이 아닐 때 발생
 */
export function normalizeVocabularyEnglish(english) {
  if (typeof english !== "string") {
    throw new TypeError("english는 문자열이어야 합니다.");
  }
  return english.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Day 번호와 정규화된 영어 표현으로 단어 매칭 키를 생성합니다.
 * CSV 파서 중복 검사와 DB 병합 ID 재사용이 동일한 기준을 쓰도록 합니다.
 * @param {number} dayNumber - Day 번호
 * @param {string} english - 영어 단어/관용구
 * @returns {string} Day와 정규화 영어 표현을 결합한 매칭 키
 */
export function buildVocabularyMatchKey(dayNumber, english) {
  return `${dayNumber}::${normalizeVocabularyEnglish(english)}`;
}

/**
 * 암호학적으로 안전한 UUID v4 문자열을 생성합니다.
 * HTTP(LAN IP) 환경에서도 동작하도록 crypto.getRandomValues 폴백을 지원합니다.
 * @returns {string} UUID v4 문자열
 * @throws {Error} Web Crypto API를 사용할 수 없는 환경일 때 예외 발생
 */
export function generateId() {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj) {
    throw new Error("Web Crypto API를 사용할 수 없는 환경입니다.");
  }

  if (typeof cryptoObj.randomUUID === "function") {
    return cryptoObj.randomUUID();
  }

  if (typeof cryptoObj.getRandomValues !== "function") {
    throw new Error("안전한 난수 생성기(getRandomValues)를 사용할 수 없습니다.");
  }

  const bytes = new Uint8Array(16);
  cryptoObj.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20, 32),
  ].join("-");
}

/**
 * 단어/관용구 도메인 객체를 생성하고 필수 필드를 검증합니다.
 * @param {Object} params - 생성 입력 파라미터
 * @param {string} [params.id] - 미지정 시 자동 생성
 * @param {number} params.dayNumber - 1 이상의 정수 Day 번호
 * @param {ItemType} params.itemType - "word" 또는 "idiom"
 * @param {string} params.english - 영단어 또는 관용구
 * @param {string} params.korean - 한국어 뜻
 * @param {string} [params.phonetic] - 발음 기호
 * @param {string} [params.exampleEn] - 영어 예문
 * @param {string} [params.exampleKo] - 한국어 예문
 * @returns {VocabularyItem} 검증된 VocabularyItem 객체
 * @throws {TypeError | RangeError} 입력 타입이나 값이 유효하지 않을 때 발생
 */
export function createVocabularyItem(params) {
  if (!params || typeof params !== "object") {
    throw new TypeError("VocabularyItem 생성 파라미터가 객체여야 합니다.");
  }

  const {
    id = generateId(),
    dayNumber,
    itemType,
    english,
    korean,
    phonetic = "",
    exampleEn = "",
    exampleKo = "",
  } = params;

  if (typeof id !== "string" || id.trim() === "") {
    throw new TypeError("id는 비어 있지 않은 문자열이어야 합니다.");
  }
  if (!Number.isInteger(dayNumber) || dayNumber < 1) {
    throw new RangeError("dayNumber는 1 이상의 정수여야 합니다.");
  }
  if (itemType !== "word" && itemType !== "idiom") {
    throw new TypeError('itemType은 "word" 또는 "idiom"이어야 합니다.');
  }
  if (typeof english !== "string" || english.trim() === "") {
    throw new TypeError("english는 비어 있지 않은 문자열이어야 합니다.");
  }
  if (typeof korean !== "string" || korean.trim() === "") {
    throw new TypeError("korean은 비어 있지 않은 문자열이어야 합니다.");
  }

  return {
    id: id.trim(),
    dayNumber,
    itemType,
    english: english.trim(),
    korean: korean.trim(),
    phonetic: typeof phonetic === "string" ? phonetic.trim() : "",
    exampleEn: typeof exampleEn === "string" ? exampleEn.trim() : "",
    exampleKo: typeof exampleKo === "string" ? exampleKo.trim() : "",
  };
}

/**
 * 스테이지 레코드를 생성하고 유효성을 검증합니다.
 * @param {Object} params - 생성 입력 파라미터
 * @param {number} params.stageNumber - 1 이상의 스테이지 번호
 * @param {number} params.dayNumber - 1 이상의 Day 번호
 * @param {number} params.stageIndexInDay - Day 내부 순번 (1 이상)
 * @param {string[]} params.itemIds - 배정된 항목 ID 배열
 * @param {boolean} [params.isUnlocked] - 해금 여부 (기본값: stageNumber === 1)
 * @returns {StageRecord} 검증된 StageRecord 객체
 * @throws {TypeError | RangeError} 입력이 유효하지 않을 때 발생
 */
export function createStageRecord(params) {
  if (!params || typeof params !== "object") {
    throw new TypeError("StageRecord 생성 파라미터가 객체여야 합니다.");
  }

  const {
    stageNumber,
    dayNumber,
    stageIndexInDay,
    itemIds,
    isUnlocked = stageNumber === 1,
  } = params;

  if (!Number.isInteger(stageNumber) || stageNumber < 1) {
    throw new RangeError("stageNumber는 1 이상의 정수여야 합니다.");
  }
  if (!Number.isInteger(dayNumber) || dayNumber < 1) {
    throw new RangeError("dayNumber는 1 이상의 정수여야 합니다.");
  }
  if (!Number.isInteger(stageIndexInDay) || stageIndexInDay < 1) {
    throw new RangeError("stageIndexInDay는 1 이상의 정수여야 합니다.");
  }
  if (
    !Array.isArray(itemIds) ||
    itemIds.length === 0 ||
    itemIds.some((id) => typeof id !== "string" || id.trim() === "")
  ) {
    throw new TypeError("itemIds는 최소 1개 이상의 유효한 문자열 ID 배열이어야 합니다.");
  }
  if (typeof isUnlocked !== "boolean") {
    throw new TypeError("isUnlocked는 boolean이어야 합니다.");
  }

  return {
    stageNumber,
    dayNumber,
    stageIndexInDay,
    itemIds: [...itemIds],
    isUnlocked,
    isFlashcardCompleted: false,
    isFirstQuizPassed: false,
    isCleared: false,
    bestFirstRate: 0,
    bestCumulativeRate: 0,
    stars: 0,
  };
}

/**
 * 단어별 학습 진도 초기 레코드를 생성합니다.
 * @param {string} itemId - VocabularyItem ID
 * @returns {WordProgress} 초기화된 WordProgress 객체
 * @throws {TypeError} itemId가 비어 있을 때 발생
 */
export function createWordProgress(itemId) {
  if (typeof itemId !== "string" || itemId.trim() === "") {
    throw new TypeError("itemId는 비어 있지 않은 문자열이어야 합니다.");
  }

  return {
    itemId: itemId.trim(),
    wrongCount: 0,
    correctCount: 0,
    streak: 0,
    lastStudiedAt: null,
    repetitions: 0,
    exposures: 0,
    intervalDays: 0,
    dueAt: null,
    isMastered: false,
    fsrsDifficulty: null,
    fsrsStability: null,
    fsrsLapses: 0,
    fsrsState: "new",
    fsrsLastReviewAt: null,
  };
}

/**
 * 앱 전역 설정 객체의 유효성을 검증합니다.
 * @param {AppSettings} settings - 검증할 설정 객체
 * @returns {AppSettings} 검증을 통과한 설정 객체
 * @throws {TypeError | RangeError} 설정 타입이나 허용 범위를 벗어날 때 발생
 */
export function validateAppSettings(settings) {
  if (!settings || typeof settings !== "object") {
    throw new TypeError("settings는 객체여야 합니다.");
  }

  if (typeof settings.id !== "string" || settings.id.trim() === "") {
    throw new TypeError("settings.id는 비어 있지 않은 문자열이어야 합니다.");
  }
  if (typeof settings.requireFlashcardBeforeQuiz !== "boolean") {
    throw new TypeError("requireFlashcardBeforeQuiz는 boolean이어야 합니다.");
  }
  if (
    !Number.isInteger(settings.firstQuizPassPercent) ||
    settings.firstQuizPassPercent < 1 ||
    settings.firstQuizPassPercent > 100
  ) {
    throw new RangeError("firstQuizPassPercent는 1~100 사이의 정수여야 합니다.");
  }
  if (
    !Number.isInteger(settings.cumulativeQuizPassPercent) ||
    settings.cumulativeQuizPassPercent < 1 ||
    settings.cumulativeQuizPassPercent > 100
  ) {
    throw new RangeError("cumulativeQuizPassPercent는 1~100 사이의 정수여야 합니다.");
  }
  if (
    !Number.isInteger(settings.cumulativeAllowedWrongCount) ||
    settings.cumulativeAllowedWrongCount < 0 ||
    settings.cumulativeAllowedWrongCount > 50
  ) {
    throw new RangeError("cumulativeAllowedWrongCount는 0~50 사이의 정수여야 합니다.");
  }
  if (
    !Number.isInteger(settings.cumulativeQuestionCount) ||
    settings.cumulativeQuestionCount < 1 ||
    settings.cumulativeQuestionCount > 50
  ) {
    throw new RangeError("cumulativeQuestionCount는 1~50 사이의 정수여야 합니다.");
  }
  if (
    typeof settings.wrongWeightMultiplier !== "number" ||
    Number.isNaN(settings.wrongWeightMultiplier) ||
    settings.wrongWeightMultiplier < 0 ||
    settings.wrongWeightMultiplier > 10
  ) {
    throw new RangeError("wrongWeightMultiplier는 0~10 사이의 숫자여야 합니다.");
  }
  if (!VALID_QUIZ_DIRECTIONS.includes(settings.quizDirection)) {
    throw new TypeError(
      'quizDirection은 "mixed", "ko_to_en", "en_to_ko" 중 하나여야 합니다.'
    );
  }
  if (
    typeof settings.ttsRate !== "number" ||
    Number.isNaN(settings.ttsRate) ||
    settings.ttsRate < 0.5 ||
    settings.ttsRate > 1.5
  ) {
    throw new RangeError("ttsRate는 0.5~1.5 사이의 숫자여야 합니다.");
  }
  if (
    !Number.isInteger(settings.srsGraduationIntervalDays) ||
    settings.srsGraduationIntervalDays < 7 ||
    settings.srsGraduationIntervalDays > 90
  ) {
    throw new RangeError("srsGraduationIntervalDays는 7~90 사이의 정수여야 합니다.");
  }
  if (
    !Number.isInteger(settings.srsGraduationStreak) ||
    settings.srsGraduationStreak < 1 ||
    settings.srsGraduationStreak > 10
  ) {
    throw new RangeError("srsGraduationStreak는 1~10 사이의 정수여야 합니다.");
  }
  if (
    !Number.isInteger(settings.srsMaintenanceIntervalDays) ||
    settings.srsMaintenanceIntervalDays < 14 ||
    settings.srsMaintenanceIntervalDays > 180
  ) {
    throw new RangeError("srsMaintenanceIntervalDays는 14~180 사이의 정수여야 합니다.");
  }
  if (
    !Number.isInteger(settings.wrongRetryIntervalDays) ||
    settings.wrongRetryIntervalDays < 0 ||
    settings.wrongRetryIntervalDays > 7
  ) {
    throw new RangeError("wrongRetryIntervalDays는 0~7 사이의 정수여야 합니다.");
  }
  if (
    settings.flashcardRecordMode !== "off" &&
    settings.flashcardRecordMode !== "exposure" &&
    settings.flashcardRecordMode !== "grade"
  ) {
    throw new TypeError(
      'flashcardRecordMode는 "off", "exposure", "grade" 중 하나여야 합니다.'
    );
  }
  if (
    !Number.isInteger(settings.selfApproveLimitPerQuiz) ||
    settings.selfApproveLimitPerQuiz < 0 ||
    settings.selfApproveLimitPerQuiz > 10
  ) {
    throw new RangeError(
      "selfApproveLimitPerQuiz는 0~10 사이의 정수여야 합니다."
    );
  }
  if (
    settings.hiddenPinHash !== null &&
    typeof settings.hiddenPinHash !== "string"
  ) {
    throw new TypeError("hiddenPinHash는 문자열 또는 null이어야 합니다.");
  }
  if (
    settings.hiddenPinSalt !== null &&
    typeof settings.hiddenPinSalt !== "string"
  ) {
    throw new TypeError("hiddenPinSalt는 문자열 또는 null이어야 합니다.");
  }
  if (settings.hiddenPinHashVersion !== null) {
    if (typeof settings.hiddenPinHashVersion !== "number" || Number.isNaN(settings.hiddenPinHashVersion)) {
      throw new TypeError("hiddenPinHashVersion은 정수 또는 null이어야 합니다.");
    }
    if (!Number.isInteger(settings.hiddenPinHashVersion) || settings.hiddenPinHashVersion < 1) {
      throw new RangeError("hiddenPinHashVersion은 1 이상의 정수 또는 null이어야 합니다.");
    }
  }
  if (
    !Number.isInteger(settings.hiddenPinFailedAttempts) ||
    settings.hiddenPinFailedAttempts < 0
  ) {
    throw new RangeError("hiddenPinFailedAttempts는 0 이상의 정수여야 합니다.");
  }
  if (
    settings.hiddenPinLockedUntil !== null &&
    typeof settings.hiddenPinLockedUntil !== "string"
  ) {
    throw new TypeError("hiddenPinLockedUntil은 문자열 또는 null이어야 합니다.");
  }

  return { ...settings };
}

/**
 * 기본 앱 설정 객체를 생성합니다.
 * 보안상 PIN 해시와 솔트는 초기값 null로 두며, 하드코딩된 비밀번호를 포함하지 않습니다.
 * @param {Partial<AppSettings>} [overrides] - 덮어쓸 설정 값
 * @returns {AppSettings} 검증된 AppSettings 객체
 * @throws {TypeError | RangeError} 덮어쓴 설정 값이 유효하지 않을 때 발생
 */
export function createDefaultSettings(overrides = {}) {
  if (!overrides || typeof overrides !== "object") {
    throw new TypeError("overrides는 객체여야 합니다.");
  }

  /** @type {AppSettings} */
  const baseSettings = {
    id: "global",
    requireFlashcardBeforeQuiz: true,
    firstQuizPassPercent: 80,
    cumulativeQuizPassPercent: 80,
    cumulativeAllowedWrongCount: 2,
    cumulativeQuestionCount: 10,
    wrongWeightMultiplier: 2.5,
    quizDirection: "mixed",
    selfApproveLimitPerQuiz: 2,
    ttsRate: 0.95,
    srsGraduationIntervalDays: 35,
    srsGraduationStreak: 3,
    srsMaintenanceIntervalDays: 60,
    wrongRetryIntervalDays: 1,
    flashcardRecordMode: "exposure",
    hiddenPinHash: null,
    hiddenPinSalt: null,
    hiddenPinHashVersion: null,
    hiddenPinFailedAttempts: 0,
    hiddenPinLockedUntil: null,
  };

  const mergedSettings = { ...baseSettings, ...overrides };

  // 구 PIN 설정(hiddenPinHashVersion 필드 없음)은 버전 1(SHA-256 + 솔트)로 자동 변환합니다.
  if (
    typeof mergedSettings.hiddenPinHash === "string" &&
    mergedSettings.hiddenPinHash.length > 0 &&
    typeof mergedSettings.hiddenPinSalt === "string" &&
    mergedSettings.hiddenPinSalt.length > 0
  ) {
    if (
      mergedSettings.hiddenPinHashVersion === undefined ||
      mergedSettings.hiddenPinHashVersion === null
    ) {
      mergedSettings.hiddenPinHashVersion = 1;
    }
  } else if (mergedSettings.hiddenPinHash === null) {
    mergedSettings.hiddenPinHashVersion = null;
  }

  // 구 설정·구 백업(cumulativeAllowedWrongCount 필드 없음)은 기존 정답률 기준으로 허용 오답 수를 환산합니다.
  if (
    overrides.cumulativeAllowedWrongCount === undefined &&
    (overrides.cumulativeQuizPassPercent !== undefined ||
      overrides.cumulativeQuestionCount !== undefined)
  ) {
    const percent =
      overrides.cumulativeQuizPassPercent ??
      baseSettings.cumulativeQuizPassPercent;
    const questionCount =
      overrides.cumulativeQuestionCount ??
      baseSettings.cumulativeQuestionCount;
    mergedSettings.cumulativeAllowedWrongCount = Math.min(
      50,
      Math.max(0, Math.round((questionCount * (100 - percent)) / 100))
    );
  }

  return validateAppSettings(mergedSettings);
}



import {
  createDefaultSettings,
  createStageRecord,
  createVocabularyItem,
  createWordProgress,
  generateId,
  validateAppSettings,
} from "../src/models/types.js";
import {
  assertDeepEqual,
  assertEqual,
  assertThrows,
  assertTrue,
} from "./assert.js";

/**
 * Unit 1 도메인 모델 테스트 케이스를 러너에 등록합니다.
 * @param {import("./assert.js").TestRunner} runner - 테스트 러너 인스턴스
 * @returns {void}
 */
export function registerTypesTests(runner) {
  runner.test("generateId: 중복되지 않는 UUID 형식 문자열 생성", () => {
    const id1 = generateId();
    const id2 = generateId();
    assertTrue(typeof id1 === "string" && id1.length === 36, "UUID 길이 확인");
    assertTrue(id1 !== id2, "생성된 ID는 서로 달라야 함");
  });

  runner.test("createDefaultSettings: 기본값 및 하드코딩된 PIN 없음 검증", () => {
    const settings = createDefaultSettings();
    assertEqual(settings.firstQuizPassPercent, 80);
    assertEqual(settings.cumulativeQuizPassPercent, 80);
    assertEqual(settings.cumulativeAllowedWrongCount, 2);
    assertEqual(settings.requireFlashcardBeforeQuiz, true);
    assertEqual(settings.cumulativeQuestionCount, 10);
    assertEqual(settings.srsGraduationIntervalDays, 35);
    assertEqual(settings.srsGraduationStreak, 3);
    assertEqual(settings.srsMaintenanceIntervalDays, 60);
    assertEqual(settings.wrongRetryIntervalDays, 1);
    assertEqual(settings.flashcardRecordMode, "exposure");
    assertEqual(settings.quizDirection, "mixed");
    assertEqual(settings.hiddenPinHash, null);
    assertEqual(settings.hiddenPinSalt, null);
    assertEqual(settings.hiddenPinHashVersion, null);
    assertEqual(settings.hiddenPinFailedAttempts, 0);
    assertEqual(settings.hiddenPinLockedUntil, null);
  });

  runner.test("createDefaultSettings: overrides 반영 및 유효하지 않은 범위 거부", () => {
    const custom = createDefaultSettings({
      firstQuizPassPercent: 90,
      requireFlashcardBeforeQuiz: false,
      quizDirection: "en_to_ko",
    });
    assertEqual(custom.firstQuizPassPercent, 90);
    assertEqual(custom.requireFlashcardBeforeQuiz, false);
    assertEqual(custom.quizDirection, "en_to_ko");

    // 구 설정처럼 정답률만 지정하면 허용 오답 수로 환산됩니다. (10문항 × 70% → 3문제까지 오답 허용)
    const derived = createDefaultSettings({ cumulativeQuizPassPercent: 70 });
    assertEqual(derived.cumulativeAllowedWrongCount, 3);

    assertThrows(
      () => createDefaultSettings({ firstQuizPassPercent: 0 }),
      RangeError
    );
    assertThrows(
      () => createDefaultSettings({ cumulativeQuizPassPercent: 101 }),
      RangeError
    );
    assertThrows(
      () => createDefaultSettings({ cumulativeAllowedWrongCount: 51 }),
      RangeError
    );
    assertThrows(
      () => createDefaultSettings({ cumulativeAllowedWrongCount: -1 }),
      RangeError
    );
    assertThrows(
      () => createDefaultSettings({ srsGraduationIntervalDays: 6 }),
      RangeError
    );
    assertThrows(
      () => createDefaultSettings({ wrongRetryIntervalDays: 8 }),
      RangeError
    );
    assertThrows(
      () => createDefaultSettings({ flashcardRecordMode: "always" }),
      TypeError
    );
    assertThrows(
      () => createDefaultSettings({ ttsRate: 2.5 }),
      RangeError
    );
    assertThrows(
      () => createDefaultSettings({ quizDirection: "random_mode" }),
      TypeError
    );
  });

  runner.test("validateAppSettings: 잘못된 타입 입력 시 TypeError 발생", () => {
    const base = createDefaultSettings();
    assertThrows(
      () => validateAppSettings({ ...base, requireFlashcardBeforeQuiz: "yes" }),
      TypeError
    );
    assertThrows(
      () => validateAppSettings({ ...base, hiddenPinHashVersion: "1" }),
      TypeError
    );
    assertThrows(
      () => validateAppSettings({ ...base, hiddenPinHashVersion: 0 }),
      RangeError
    );
    assertThrows(
      () => validateAppSettings({ ...base, hiddenPinFailedAttempts: -1 }),
      RangeError
    );
    assertThrows(
      () => validateAppSettings({ ...base, hiddenPinLockedUntil: 12345 }),
      TypeError
    );
  });

  runner.test("createDefaultSettings: 구 PIN 설정(hiddenPinHashVersion 누락) 자동 변환", () => {
    const legacyPinSettings = createDefaultSettings({
      hiddenPinHash: "a".repeat(64),
      hiddenPinSalt: "0123456789abcdef",
    });
    assertEqual(legacyPinSettings.hiddenPinHashVersion, 1);
  });

  runner.test("createVocabularyItem: 공백 정리 및 정상 생성", () => {
    const item = createVocabularyItem({
      dayNumber: 1,
      itemType: "idiom",
      english: "  take care of  ",
      korean: " ~을 돌보다 ",
      phonetic: "",
      exampleEn: "Take care of your sister.",
      exampleKo: "여동생을 돌보아라.",
    });

    assertEqual(item.dayNumber, 1);
    assertEqual(item.itemType, "idiom");
    assertEqual(item.english, "take care of");
    assertEqual(item.korean, "~을 돌보다");
    assertTrue(item.id.length > 0, "자동 ID 생성 확인");
  });

  runner.test("createVocabularyItem: 필수 필드 누락 및 잘못된 유형 시 예외 발생", () => {
    assertThrows(
      () =>
        createVocabularyItem({
          dayNumber: 0,
          itemType: "word",
          english: "apple",
          korean: "사과",
        }),
      RangeError
    );
    assertThrows(
      () =>
        createVocabularyItem({
          dayNumber: 1,
          itemType: "phrase",
          english: "apple",
          korean: "사과",
        }),
      TypeError
    );
    assertThrows(
      () =>
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "   ",
          korean: "사과",
        }),
      TypeError
    );
  });

  runner.test("createStageRecord: Stage 1 기본 해금 및 방어적 복사 확인", () => {
    const sourceIds = ["id-1", "id-2"];
    const stage1 = createStageRecord({
      stageNumber: 1,
      dayNumber: 1,
      stageIndexInDay: 1,
      itemIds: sourceIds,
    });
    const stage2 = createStageRecord({
      stageNumber: 2,
      dayNumber: 1,
      stageIndexInDay: 2,
      itemIds: ["id-3"],
    });

    sourceIds.push("mutated-id");
    assertEqual(stage1.isUnlocked, true);
    assertEqual(stage2.isUnlocked, false);
    assertDeepEqual(stage1.itemIds, ["id-1", "id-2"]);
    assertEqual(stage1.stars, 0);
  });

  runner.test("createWordProgress: 초기화 및 빈 ID 거부", () => {
    const progress = createWordProgress("item-10");
    assertDeepEqual(progress, {
      itemId: "item-10",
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
    });

    assertThrows(() => createWordProgress(""), TypeError);
  });
}


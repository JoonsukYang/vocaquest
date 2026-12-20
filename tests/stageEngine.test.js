import {
  applyAnswerToProgress,
  applyExposureToProgress,
  buildKoreanTypingHint,
  buildQuizQuestions,
  buildTypingHint,
  calculateAccuracyPercent,
  calculateStars,
  calculateWordWeight,
  canStartFirstQuiz,
  evaluateCumulativeQuizOutcome,
  evaluateFirstQuizOutcome,
  gradeKoreanAnswer,
  gradeTypingAnswer,
  normalizeEnglishAnswer,
  normalizeKoreanMeaning,
  pickCumulativeItems,
  resolveCumulativeAllowedWrongCount,
} from "../src/core/stageEngine.js";
import {
  createDefaultSettings,
  createStageRecord,
  createVocabularyItem,
  createWordProgress,
} from "../src/models/types.js";
import {
  assertEqual,
  assertThrows,
  assertTrue,
} from "./assert.js";

/**
 * 테스트 재현성을 보장하는 단순 LCG 의사난수 생성기를 만듭니다.
 * @param {number} seed - 초기 시드
 * @returns {() => number} 0 이상 1 미만 난수 함수
 */
function createSeededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/**
 * Unit 3 스테이지·가중치·채점 엔진 테스트를 러너에 등록합니다.
 * @param {import("./assert.js").TestRunner} runner - 테스트 러너 인스턴스
 * @returns {void}
 */
export function registerStageEngineTests(runner) {
  runner.test("canStartFirstQuiz: 스테이지 잠금 및 히든 메뉴 플래시카드 선행 조건 반영", () => {
    const strictSettings = createDefaultSettings({
      requireFlashcardBeforeQuiz: true,
    });
    const relaxedSettings = createDefaultSettings({
      requireFlashcardBeforeQuiz: false,
    });

    const lockedStage = createStageRecord({
      stageNumber: 2,
      dayNumber: 1,
      stageIndexInDay: 2,
      itemIds: ["w1"],
      isUnlocked: false,
    });
    assertEqual(canStartFirstQuiz(lockedStage, strictSettings).allowed, false);
    assertEqual(canStartFirstQuiz(lockedStage, relaxedSettings).allowed, false);

    const unlockedPending = createStageRecord({
      stageNumber: 1,
      dayNumber: 1,
      stageIndexInDay: 1,
      itemIds: ["w1"],
      isUnlocked: true,
    });
    assertEqual(
      canStartFirstQuiz(unlockedPending, strictSettings).allowed,
      false
    );
    assertEqual(
      canStartFirstQuiz(unlockedPending, relaxedSettings).allowed,
      true
    );

    const flashcardDone = { ...unlockedPending, isFlashcardCompleted: true };
    assertEqual(
      canStartFirstQuiz(flashcardDone, strictSettings).allowed,
      true
    );
  });

  runner.test("evaluateFirstQuizOutcome & Cumulative: 79% vs 80% 경계값 및 Stage1/Stage2 분기", () => {
    const settings = createDefaultSettings({
      firstQuizPassPercent: 80,
      cumulativeQuizPassPercent: 80,
    });

    const stage1 = createStageRecord({
      stageNumber: 1,
      dayNumber: 1,
      stageIndexInDay: 1,
      itemIds: ["w1", "w2"],
      isUnlocked: true,
    });

    const fail79 = evaluateFirstQuizOutcome(stage1, 79, 100, false, settings);
    assertEqual(fail79.accuracyPercent, 79);
    assertEqual(fail79.passed, false);
    assertEqual(fail79.updatedStage.isCleared, false);
    assertEqual(fail79.shouldUnlockNextStage, false);

    const pass80 = evaluateFirstQuizOutcome(stage1, 80, 100, false, settings);
    assertEqual(pass80.accuracyPercent, 80);
    assertEqual(pass80.passed, true);
    assertEqual(pass80.needsCumulativeQuiz, false);
    assertEqual(pass80.updatedStage.isCleared, true);
    assertEqual(pass80.shouldUnlockNextStage, true);
    assertEqual(pass80.updatedStage.stars, 1);

    const stage2 = createStageRecord({
      stageNumber: 2,
      dayNumber: 1,
      stageIndexInDay: 2,
      itemIds: ["w3", "w4"],
      isUnlocked: true,
    });
    const stage2FirstPass = evaluateFirstQuizOutcome(
      stage2,
      10,
      10,
      true,
      settings
    );
    assertEqual(stage2FirstPass.passed, true);
    assertEqual(stage2FirstPass.needsCumulativeQuiz, true);
    assertEqual(stage2FirstPass.shouldUnlockNextStage, false);
    assertEqual(stage2FirstPass.updatedStage.isCleared, false);

    const cumFail = evaluateCumulativeQuizOutcome(
      stage2FirstPass.updatedStage,
      7,
      10,
      settings
    );
    assertEqual(cumFail.passed, false);
    assertEqual(cumFail.shouldUnlockNextStage, false);
    assertEqual(cumFail.updatedStage.isCleared, false);

    const cumPass = evaluateCumulativeQuizOutcome(
      stage2FirstPass.updatedStage,
      9,
      10,
      settings
    );
    assertEqual(cumPass.passed, true);
    assertEqual(cumPass.shouldUnlockNextStage, true);
    assertEqual(cumPass.updatedStage.isCleared, true);
    assertEqual(cumPass.updatedStage.stars, 3);
  });

  runner.test("히든 메뉴 커스텀 통과 기준(90% / 70%) 및 별점 경계값 검증", () => {
    assertEqual(calculateAccuracyPercent(8, 10), 80);
    assertEqual(calculateStars(95, 0, false), 3);
    assertEqual(calculateStars(88, 0, false), 2);
    assertEqual(calculateStars(80, 0, false), 1);

    const strictSettings = createDefaultSettings({
      firstQuizPassPercent: 90,
      cumulativeQuizPassPercent: 70,
    });
    const stage2 = createStageRecord({
      stageNumber: 2,
      dayNumber: 1,
      stageIndexInDay: 2,
      itemIds: ["w1"],
      isUnlocked: true,
    });

    assertEqual(
      evaluateFirstQuizOutcome(stage2, 8, 10, true, strictSettings).passed,
      false
    );
    const first90 = evaluateFirstQuizOutcome(
      stage2,
      9,
      10,
      true,
      strictSettings
    );
    assertEqual(first90.passed, true);
    assertEqual(
      evaluateCumulativeQuizOutcome(
        first90.updatedStage,
        7,
        10,
        strictSettings
      ).passed,
      true
    );
  });

  runner.test("calculateWordWeight & pickCumulativeItems: 비복원 추출 및 오답 단어 출제 확률 편향 검증", () => {
    const cleanProgress = createWordProgress("w_clean");
    const wrongProgress = {
      ...createWordProgress("w_hard"),
      wrongCount: 6,
      streak: 0,
    };
    const masteredProgress = {
      ...createWordProgress("w_mastered"),
      wrongCount: 0,
      streak: 5,
    };

    assertEqual(calculateWordWeight(cleanProgress, 2.5), 1.0);
    // 제곱근 증가 + 상한 4로 특정 단어의 독주를 막습니다.
    assertEqual(calculateWordWeight(wrongProgress, 2.5), 4.0);
    assertEqual(calculateWordWeight(masteredProgress, 2.5), 0.5);

    const pool = [];
    for (let i = 1; i <= 9; i += 1) {
      pool.push(
        createVocabularyItem({
          id: `clean_${i}`,
          dayNumber: 1,
          itemType: "word",
          english: `clean${i}`,
          korean: `정상단어${i}`,
        })
      );
    }
    const hardWord = createVocabularyItem({
      id: "hard_word",
      dayNumber: 1,
      itemType: "word",
      english: "trouble",
      korean: "곤란",
    });
    pool.push(hardWord);

    const progressMap = new Map();
    progressMap.set("hard_word", {
      ...createWordProgress("hard_word"),
      wrongCount: 6,
      streak: 0,
    });

    const capped = pickCumulativeItems(pool, progressMap, 15, 2.5);
    assertEqual(capped.length, 10);
    assertEqual(new Set(capped.map((x) => x.id)).size, 10);

    const seededRandom = createSeededRandom(42);
    let hardPickedCount = 0;
    let clean1PickedCount = 0;

    for (let trial = 0; trial < 200; trial += 1) {
      const picked = pickCumulativeItems(pool, progressMap, 3, 2.5, seededRandom);
      const ids = picked.map((item) => item.id);
      if (ids.includes("hard_word")) {
        hardPickedCount += 1;
      }
      if (ids.includes("clean_1")) {
        clean1PickedCount += 1;
      }
    }

    assertTrue(
      hardPickedCount >= 120,
      `오답 단어는 200회 중 최소 120회 이상 뽑혀야 함 (실제: ${hardPickedCount})`
    );
    assertTrue(
      hardPickedCount > clean1PickedCount * 2,
      `오답 단어(${hardPickedCount})가 일반 단어(${clean1PickedCount})보다 훨씬 자주 등장해야 함`
    );
  });

  runner.test("gradeTypingAnswer & normalizeEnglishAnswer: 유연한 영어 채점 및 복수 정답 인정", () => {
    assertEqual(
      normalizeEnglishAnswer("  Take   Care   Of. "),
      "take care of"
    );
    assertEqual(normalizeEnglishAnswer("Don\u2019t"), "don't");

    assertTrue(
      gradeTypingAnswer("  Achieve ", "achieve").isCorrect,
      "대소문자·공백 무시"
    );
    assertTrue(
      gradeTypingAnswer("TAKE   CARE  OF", "take care of").isCorrect,
      "관용구 다중 공백 정리"
    );
    assertTrue(
      gradeTypingAnswer("grey", "gray / grey").isCorrect,
      "슬래시 구분 복수 정답 인정"
    );

    const blankResult = gradeTypingAnswer("   ", "achieve");
    assertEqual(blankResult.isBlank, true);
    assertEqual(blankResult.isCorrect, false);

    assertEqual(gradeTypingAnswer("achive", "achieve").isCorrect, false);
  });

  runner.test("gradeKoreanAnswer & normalizeKoreanMeaning: 복수 뜻·괄호 입력·접두기호·하다 어간 유연 채점", () => {
    assertEqual(normalizeKoreanMeaning("  잘 지내다. "), "잘지내다");

    assertTrue(
      gradeKoreanAnswer("성취하다", "성취하다; 이루다").isCorrect,
      "복수 뜻 중 첫 번째 정답"
    );
    assertTrue(
      gradeKoreanAnswer("이루다", "성취하다; 이루다").isCorrect,
      "복수 뜻 중 두 번째 정답"
    );
    assertTrue(
      gradeKoreanAnswer("성취", "성취하다; 이루다").isCorrect,
      "2글자 이상 명사+하다 어간 허용"
    );
    assertTrue(
      gradeKoreanAnswer("돌보다", "~을 돌보다; 처리하다").isCorrect,
      "~을 접두어 제거 후 매칭"
    );
    assertTrue(
      gradeKoreanAnswer("잘지내다", "~와 잘 지내다").isCorrect,
      "~와 접두어 및 띄어쓰기 무시"
    );
    assertTrue(
      gradeKoreanAnswer("충고하다", "조언; 충고").isCorrect,
      "명사에 하다 붙인 입력 허용"
    );
    assertTrue(
      gradeKoreanAnswer("균형(공평)", "균형; 균형을 잡다").isCorrect,
      "학생 입력에 포함된 괄호 부가설명 제거 후 정답 인정"
    );

    assertEqual(gradeKoreanAnswer("()", "균형").isBlank, true);
    assertEqual(gradeKoreanAnswer("사", "사과").isCorrect, false);
    assertEqual(gradeKoreanAnswer("바나나", "사과하다").isCorrect, false);

    const blankRes = gradeKoreanAnswer("   ", "용감한");
    assertEqual(blankRes.isBlank, true);
    assertEqual(blankRes.isCorrect, false);
  });

  runner.test("evaluateCumulativeQuizOutcome: 허용 오답 수 기준 판정", () => {
    const stage = createStageRecord({
      stageNumber: 2,
      dayNumber: 1,
      stageIndexInDay: 2,
      itemIds: ["w1"],
      isUnlocked: true,
    });
    const settings = createDefaultSettings({
      cumulativeAllowedWrongCount: 10,
    });

    // 100문제 중 10문제까지는 오답을 허용하고 11문제부터는 통과하지 못합니다.
    assertEqual(
      evaluateCumulativeQuizOutcome(stage, 90, 100, settings).passed,
      true
    );
    assertEqual(
      evaluateCumulativeQuizOutcome(stage, 89, 100, settings).passed,
      false
    );

    // 실제 출제 문항 수(3문제)가 설정된 허용 오답 수(10문제)보다 적으면 min(10, 3) = 3으로 제한됩니다.
    assertEqual(resolveCumulativeAllowedWrongCount(settings, 3), 3);
    assertEqual(resolveCumulativeAllowedWrongCount(settings, 15), 10);
    const smallPoolOutcome = evaluateCumulativeQuizOutcome(
      stage,
      0,
      3,
      settings
    );
    assertEqual(smallPoolOutcome.passed, true);
  });

  runner.test("buildTypingHint & buildKoreanTypingHint: 영어 마스킹·한국어 초성 힌트", () => {
    // 1단계 힌트: 모음을 제외한 자음만 연속되지 않게 띄엄띄엄 공개됩니다.
    assertEqual(buildTypingHint("calm", 1), "c _ l _ (4글자)");
    assertEqual(buildTypingHint("brave", 1), "b _ _ v _ (5글자)");
    assertEqual(buildTypingHint("achieve", 1), "_ c _ _ _ v _ (7글자)");
    assertEqual(buildTypingHint("advice", 1), "_ d _ _ c _ (6글자)");
    assertEqual(
      buildTypingHint("describe", 1),
      "d _ s _ r _ b _ (8글자)"
    );
    assertEqual(buildTypingHint("achieve", 2), "a c h i _ _ _ (7글자)");
    assertEqual(
      buildTypingHint("give up", 1),
      "g _ v _   _ p (2단어, 6글자)"
    );
    assertEqual(buildTypingHint("a", 1), "_ (1글자)");

    assertEqual(
      buildKoreanTypingHint("성취하다; 이루다", 1),
      "ㅅ _ _ _ (4글자)"
    );
    assertEqual(
      buildKoreanTypingHint("성취하다; 이루다", 2),
      "성 취 ㅎ ㄷ (4글자)"
    );
    assertEqual(
      buildKoreanTypingHint("~을 돌보다; 처리하다", 1),
      "ㄷ _ _ (3글자)"
    );

    assertThrows(() => buildTypingHint("", 1), TypeError);
    assertThrows(() => buildKoreanTypingHint("", 1), TypeError);
  });

  runner.test("buildQuizQuestions: 혼합(5:5)·단일 방향 출제 분배 검증", () => {
    const items = [];
    for (let i = 1; i <= 10; i += 1) {
      items.push(
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: `word${i}`,
          korean: `뜻${i}`,
        })
      );
    }

    const mixed = buildQuizQuestions(
      items,
      false,
      createSeededRandom(7),
      "mixed"
    );
    assertEqual(mixed.length, 10);
    const koToEnCount = mixed.filter((q) => q.direction === "ko_to_en").length;
    const enToKoCount = mixed.filter((q) => q.direction === "en_to_ko").length;
    assertEqual(koToEnCount, 5);
    assertEqual(enToKoCount, 5);

    const onlyEnToKo = buildQuizQuestions(
      items,
      true,
      createSeededRandom(7),
      "en_to_ko"
    );
    assertTrue(
      onlyEnToKo.every((q) => q.direction === "en_to_ko" && q.isCumulative)
    );

    assertThrows(() => buildQuizQuestions([], false), RangeError);
    assertThrows(
      () => buildQuizQuestions(items, false, Math.random, "invalid"),
      TypeError
    );
  });

  runner.test("applyAnswerToProgress: 정오답 횟수·연속정답 갱신 및 불변성 확인", () => {
    const initial = createWordProgress("w1");
    const afterCorrect = applyAnswerToProgress(
      initial,
      "w1",
      true,
      "2026-01-01T00:00:00.000Z"
    );
    assertEqual(initial.correctCount, 0, "원본 객체는 변경되지 않아야 함");
    assertEqual(afterCorrect.correctCount, 1);
    assertEqual(afterCorrect.streak, 1);

    const afterSecondCorrect = applyAnswerToProgress(
      afterCorrect,
      "w1",
      true,
      "2026-01-01T00:01:00.000Z"
    );
    assertEqual(afterSecondCorrect.streak, 2);

    const afterWrong = applyAnswerToProgress(
      afterSecondCorrect,
      "w1",
      false,
      "2026-01-01T00:02:00.000Z"
    );
    assertEqual(afterWrong.wrongCount, 1);
    assertEqual(afterWrong.streak, 0, "오답 시 연속 정답(streak) 초기화");
  });

  runner.test("SRS: 정답 시 간격 확장·졸업 전환, 오답 시 간격 초기화 및 재출제 간격 적용", () => {
    const settings = createDefaultSettings();

    const first = applyAnswerToProgress(
      null,
      "w1",
      true,
      "2026-01-01T00:00:00.000Z",
      settings
    );
    assertEqual(first.repetitions, 1);
    assertEqual(first.exposures, 1);
    assertEqual(first.intervalDays, 1);
    assertEqual(first.dueAt, "2026-01-02T00:00:00.000Z");

    const wrong = applyAnswerToProgress(
      first,
      "w1",
      false,
      "2026-01-02T00:00:00.000Z",
      settings
    );
    assertEqual(wrong.intervalDays, 0);
    assertEqual(wrong.isMastered, false);
    assertEqual(wrong.dueAt, "2026-01-03T00:00:00.000Z", "기본 재출제 간격 1일");

    const almostMastered = {
      ...createWordProgress("w2"),
      streak: 2,
      intervalDays: 16,
      repetitions: 8,
      exposures: 10,
    };
    const graduated = applyAnswerToProgress(
      almostMastered,
      "w2",
      true,
      "2026-01-01T00:00:00.000Z",
      settings
    );
    assertEqual(graduated.streak, 3);
    assertEqual(graduated.isMastered, true, "간격 35일·연속 정답 3회로 졸업");
    assertEqual(graduated.intervalDays, 60, "졸업 후 유지 복습 간격");
    assertEqual(graduated.dueAt, "2026-03-02T00:00:00.000Z");

    const exposed = applyExposureToProgress(
      graduated,
      "w2",
      "2026-01-05T00:00:00.000Z"
    );
    assertEqual(exposed.exposures, 12);
    assertEqual(exposed.repetitions, graduated.repetitions, "노출 기록은 인출 횟수를 늘리지 않음");
    assertEqual(exposed.dueAt, graduated.dueAt, "노출 기록은 기한을 바꾸지 않음");
  });

  runner.test("pickCumulativeItems: 복습 기한이 지난 단어를 우선 출제", () => {
    const nowMs = Date.parse("2026-01-10T00:00:00.000Z");
    const dueItem = createVocabularyItem({
      id: "due_word",
      dayNumber: 1,
      itemType: "word",
      english: "due",
      korean: "기한",
    });
    const futureItem = createVocabularyItem({
      id: "future_word",
      dayNumber: 1,
      itemType: "word",
      english: "future",
      korean: "미래",
    });
    const progressMap = new Map([
      [
        "due_word",
        {
          ...createWordProgress("due_word"),
          dueAt: "2026-01-09T00:00:00.000Z",
        },
      ],
      [
        "future_word",
        {
          ...createWordProgress("future_word"),
          dueAt: "2026-01-20T00:00:00.000Z",
        },
      ],
    ]);

    const picked = pickCumulativeItems(
      [futureItem, dueItem],
      progressMap,
      1,
      2.5,
      () => 0,
      { nowMs }
    );
    assertEqual(picked[0].id, "due_word");
  });
  runner.test("gradeKoreanAnswer: 복수 뜻 입력도 구분자 분리 후 하나라도 맞으면 정답", () => {
    assertTrue(
      gradeKoreanAnswer("성취, 이루다", "성취하다; 이루다").isCorrect,
      "쉼표로 나열한 복수 뜻 입력 인정"
    );
    assertTrue(
      gradeKoreanAnswer("성취하다 / 이루다", "성취하다; 이루다").isCorrect,
      "슬래시로 나열한 복수 뜻 입력 인정"
    );
    assertTrue(
      gradeKoreanAnswer("성취하다, 바나나", "성취하다; 이루다").isCorrect,
      "나열한 뜻 중 하나만 일치해도 정답"
    );
    assertEqual(
      gradeKoreanAnswer("바나나, 사과", "성취하다; 이루다").isCorrect,
      false,
      "어떤 뜻도 일치하지 않으면 오답"
    );
    const blank = gradeKoreanAnswer(" , ; ", "성취하다");
    assertEqual(blank.isBlank, true);
    assertEqual(blank.isCorrect, false);
  });

  runner.test("정답률 경계: 표시는 반올림, 통과 판정은 실제 비율 정확 비교", () => {
    const settings = createDefaultSettings({ firstQuizPassPercent: 80 });
    const stage = createStageRecord({
      stageNumber: 1,
      dayNumber: 1,
      stageIndexInDay: 1,
      itemIds: ["w1", "w2"],
      isUnlocked: true,
    });

    // 199/250 = 79.6% -> 표시는 80%로 반올림되지만 실제 비율은 80% 미만이므로 불통과
    const almost = evaluateFirstQuizOutcome(stage, 199, 250, false, settings);
    assertEqual(almost.accuracyPercent, 80);
    assertEqual(almost.passed, false);
    assertEqual(almost.updatedStage.isCleared, false);
    assertEqual(calculateAccuracyPercent(199, 250), 80);

    // 4/5 = 정확히 80% 통과
    const exact = evaluateFirstQuizOutcome(stage, 4, 5, false, settings);
    assertEqual(exact.accuracyPercent, 80);
    assertEqual(exact.passed, true);

    // 2/3 = 66.67% -> 67% 표시, 불통과
    const low = evaluateFirstQuizOutcome(stage, 2, 3, false, settings);
    assertEqual(low.accuracyPercent, 67);
    assertEqual(low.passed, false);

    // 89.9%는 표시가 90%여도 90% 기준 미달
    const strict = createDefaultSettings({ firstQuizPassPercent: 90 });
    const strictAlmost = evaluateFirstQuizOutcome(
      stage,
      899,
      1000,
      false,
      strict
    );
    assertEqual(strictAlmost.accuracyPercent, 90);
    assertEqual(strictAlmost.passed, false);
  });

  runner.test("buildTypingHint: 비-BMP 문자도 코드 포인트 기준 글자 수로 계산", () => {
    assertEqual(buildTypingHint("😀", 1), "_ (1글자)");
    assertEqual(buildTypingHint("😀😀", 2), "😀 _ (2글자)");
    assertEqual(buildTypingHint("😀😀", 1), "😀 _ (2글자)");
  });

  runner.test("pickCumulativeItems: due 부족 시 future 보충에도 오답 가중치 랜덤 반영", () => {
    const nowMs = Date.parse("2026-01-10T00:00:00.000Z");
    const pastIso = "2026-01-09T00:00:00.000Z";
    const futureIso = "2026-01-20T00:00:00.000Z";

    const dueItem = createVocabularyItem({
      id: "due",
      dayNumber: 1,
      itemType: "word",
      english: "due",
      korean: "기한",
    });
    const pool = [dueItem];
    const progressMap = new Map([
      [
        "due",
        { ...createWordProgress("due"), dueAt: pastIso },
      ],
    ]);
    for (let i = 1; i <= 9; i += 1) {
      const id = `future_clean_${i}`;
      pool.push(
        createVocabularyItem({
          id,
          dayNumber: 1,
          itemType: "word",
          english: `clean${i}`,
          korean: `정상${i}`,
        })
      );
      progressMap.set(id, {
        ...createWordProgress(id),
        dueAt: futureIso,
      });
    }
    const hardId = "future_hard";
    pool.push(
      createVocabularyItem({
        id: hardId,
        dayNumber: 1,
        itemType: "word",
        english: "trouble",
        korean: "곤란",
      })
    );
    progressMap.set(hardId, {
      ...createWordProgress(hardId),
      wrongCount: 6,
      streak: 0,
      dueAt: futureIso,
    });

    const rng = createSeededRandom(2026);
    let hardPicked = 0;
    let cleanPicked = 0;
    for (let trial = 0; trial < 200; trial += 1) {
      const picked = pickCumulativeItems(
        pool,
        progressMap,
        4,
        2.5,
        rng,
        { nowMs }
      );
      const ids = picked.map((item) => item.id);
      assertTrue(ids.includes("due"), "due 단어는 항상 우선 포함되어야 함");
      if (ids.includes(hardId)) {
        hardPicked += 1;
      }
      if (ids.includes("future_clean_1")) {
        cleanPicked += 1;
      }
    }
    assertTrue(
      hardPicked >= 90,
      `future 보충에서도 오답 단어가 가중 추출되어야 함 (실제: ${hardPicked})`
    );
    assertTrue(
      hardPicked > cleanPicked * 2,
      `오답 단어(${hardPicked})가 일반 단어(${cleanPicked})보다 자주 선택되어야 함`
    );
  });

}


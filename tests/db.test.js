import { parseCsvText } from "../src/core/csvImporter.js";
import {
  createDefaultSettings,
  createWordProgress,
} from "../src/models/types.js";
import {
  MAX_BACKUP_FIELD_LENGTH,
  MAX_BACKUP_ITEMS,
  MAX_BACKUP_JSON_BYTES,
  VocaRepository,
  deleteIndexedDb,
  mergeLatestWordProgress,
  requestPersistentStorage,
} from "../src/storage/db.js";
import {
  assertDeepEqual,
  assertEqual,
  assertTrue,
} from "./assert.js";

const TEST_DB_NAME = "vocaquest_test_db";

/**
 * 테스트용 Day CSV 텍스트를 생성합니다.
 * @param {number} dayNumber - Day 번호
 * @returns {string} 30개 항목(단어 27 + 관용구 3) CSV 문자열
 */
function buildTestDayCsv(dayNumber) {
  const lines = ["day,type,english,korean"];
  for (let i = 1; i <= 27; i += 1) {
    lines.push(`${dayNumber},word,word_${dayNumber}_${i},뜻_${i}`);
  }
  for (let i = 1; i <= 3; i += 1) {
    lines.push(`${dayNumber},idiom,idiom_${dayNumber}_${i},숙어_${i}`);
  }
  return lines.join("\n");
}

/**
 * 비동기 함수 호출 시 기대한 예외가 발생하는지 검증합니다.
 * @param {() => Promise<unknown>} asyncFn - 비동기 함수
 * @param {Function} [ExpectedError] - 기대하는 예외 클래스
 * @returns {Promise<Error>} 발생한 예외
 */
async function assertRejects(asyncFn, ExpectedError = Error) {
  let caught = null;
  try {
    await asyncFn();
  } catch (err) {
    caught = err;
  }
  if (!caught) {
    throw new Error("예상된 비동기 예외가 발생하지 않았습니다.");
  }
  if (ExpectedError && !(caught instanceof ExpectedError)) {
    throw new Error(
      `비동기 예외 타입 불일치 (기대: ${ExpectedError.name}, 실제: ${caught.constructor.name})`
    );
  }
  return caught;
}

/**
 * Unit 4 IndexedDB 영속성 및 JSON 백업/복원 테스트를 등록합니다.
 * @param {import("./assert.js").TestRunner} runner - 테스트 러너 인스턴스
 * @returns {void}
 */
export function registerDbTests(runner) {
  if (typeof indexedDB === "undefined") {
    return;
  }

  runner.test("IndexedDB: 설정 저장 후 DB 재연결(새로고침 시뮬레이션) 시 값 유지", async () => {
    await deleteIndexedDb(TEST_DB_NAME);

    const repo1 = new VocaRepository(TEST_DB_NAME);
    const initial = await repo1.getSettings();
    assertEqual(initial.firstQuizPassPercent, 80);

    const updated = createDefaultSettings({
      firstQuizPassPercent: 90,
      cumulativeQuizPassPercent: 85,
      requireFlashcardBeforeQuiz: false,
      cumulativeQuestionCount: 15,
    });
    await repo1.saveSettings(updated);
    repo1.close();

    // 새 인스턴스로 다시 열어 영구 저장 확인
    const repo2 = new VocaRepository(TEST_DB_NAME);
    const reloaded = await repo2.getSettings();
    assertEqual(reloaded.firstQuizPassPercent, 90);
    assertEqual(reloaded.cumulativeQuizPassPercent, 85);
    assertEqual(reloaded.requireFlashcardBeforeQuiz, false);
    assertEqual(reloaded.cumulativeQuestionCount, 15);
    repo2.close();
  });

  runner.test("IndexedDB: Day1 임포트 → Stage 클리어 해금 → Day2 병합 임포트 시 기존 진도 보존", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);

    const day1Report = parseCsvText(buildTestDayCsv(1));
    const res1 = await repo.importDeck(day1Report.items, day1Report.stages, {
      mode: "merge_by_day",
    });
    assertEqual(res1.totalItems, 30);
    assertEqual(res1.totalStages, 3);

    // Stage 1 클리어 -> Stage 2 해금
    const stage1 = await repo.getStage(1);
    const clearedStage1 = {
      ...stage1,
      isFlashcardCompleted: true,
      isFirstQuizPassed: true,
      isCleared: true,
      bestFirstRate: 90,
      stars: 2,
    };
    const unlockResult = await repo.saveStageAndUnlockNext(clearedStage1, true);
    assertTrue(unlockResult.unlockedNextStage !== null, "Stage 2가 해금되어야 함");
    assertEqual(unlockResult.unlockedNextStage.stageNumber, 2);
    assertEqual(unlockResult.unlockedNextStage.isUnlocked, true);

    // Day 2 추가 임포트 (Stage 3이 아직 클리어 전이므로 Stage 4는 잠금 상태여야 함)
    const day2Report = parseCsvText(buildTestDayCsv(2));
    const res2 = await repo.importDeck(day2Report.items, day2Report.stages, {
      mode: "merge_by_day",
    });
    assertEqual(res2.totalItems, 60);
    assertEqual(res2.totalStages, 6);

    const stagesAfterMerge = await repo.getAllStages();
    assertEqual(stagesAfterMerge[0].isCleared, true, "기존 Stage 1 클리어 유지");
    assertEqual(stagesAfterMerge[0].stars, 2);
    assertEqual(stagesAfterMerge[1].isUnlocked, true, "기존 Stage 2 해금 유지");
    assertEqual(stagesAfterMerge[2].isCleared, false, "Stage 3은 미클리어");
    assertEqual(
      stagesAfterMerge[3].isUnlocked,
      false,
      "Stage 3 미클리어 상태이므로 Day2 첫 Stage 4는 잠겨 있어야 함"
    );
    assertEqual(stagesAfterMerge[3].dayNumber, 2);

    // Stage 3 클리어 시 Stage 4가 자동 해금되는지 확인
    await repo.saveStageAndUnlockNext(
      { ...stagesAfterMerge[2], isCleared: true, isFirstQuizPassed: true },
      true
    );
    const stage4 = await repo.getStage(4);
    assertEqual(stage4.isUnlocked, true);

    repo.close();
  });

  runner.test("IndexedDB: 동일 Day 재가져오기 시 단어 진도와 스테이지 상태 보존, 사라진 단어 진도만 삭제", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);

    const day1Report = parseCsvText(buildTestDayCsv(1));
    await repo.importDeck(day1Report.items, day1Report.stages, {
      mode: "merge_by_day",
    });

    const targetItem = day1Report.items[0];
    await repo.saveWordProgressBatch([
      {
        ...createWordProgress(targetItem.id),
        wrongCount: 3,
        correctCount: 5,
        streak: 2,
        lastStudiedAt: "2026-12-08T12:00:00.000Z",
      },
    ]);

    const stage1 = await repo.getStage(1);
    await repo.saveStageAndUnlockNext(
      {
        ...stage1,
        isFlashcardCompleted: true,
        isFirstQuizPassed: true,
        isCleared: true,
        stars: 2,
      },
      true
    );

    // 같은 Day CSV를 다시 파싱하면 새 UUID가 발급되지만, 병합 시 기존 ID가 재사용돼야 합니다.
    const reReport = parseCsvText(buildTestDayCsv(1));
    assertTrue(
      reReport.items[0].id !== day1Report.items[0].id,
      "재파싱 시 새 UUID가 발급됨을 확인"
    );
    const reResult = await repo.importDeck(reReport.items, reReport.stages, {
      mode: "merge_by_day",
    });
    assertEqual(reResult.totalItems, 30);
    assertEqual(reResult.reusedItemCount, 30);
    assertEqual(reResult.preservedProgressCount, 1);
    assertEqual(reResult.deletedProgressCount, 0);

    const preservedProgress = await repo.getWordProgress(targetItem.id);
    assertTrue(preservedProgress !== null, "재가져오기 후 진도가 유지되어야 함");
    assertEqual(preservedProgress.wrongCount, 3);
    assertEqual(preservedProgress.correctCount, 5);

    const preservedStage1 = await repo.getStage(1);
    assertEqual(preservedStage1.isCleared, true, "Stage 1 클리어 상태 보존");
    assertEqual(preservedStage1.stars, 2);
    assertEqual(preservedStage1.isUnlocked, true);

    // 한 단어가 사라진 CSV로 다시 가져오면 그 단어 진도만 삭제되고 나머지는 유지됩니다.
    const modifiedCsv = buildTestDayCsv(1).replace(
      "word_1_1,뜻_1",
      "word_1_1_replaced,뜻_1"
    );
    const modifiedReport = parseCsvText(modifiedCsv);
    const modifiedResult = await repo.importDeck(
      modifiedReport.items,
      modifiedReport.stages,
      { mode: "merge_by_day" }
    );
    assertEqual(modifiedResult.totalItems, 30);
    assertEqual(modifiedResult.deletedProgressCount, 1);
    assertEqual(
      await repo.getWordProgress(targetItem.id),
      null,
      "사라진 단어의 진도만 삭제되어야 함"
    );

    repo.close();
  });

  runner.test("IndexedDB: JSON 내보내기 → 전체 초기화 → JSON 복원 및 손상 JSON 거부", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);

    const day1Report = parseCsvText(buildTestDayCsv(1));
    await repo.importDeck(day1Report.items, day1Report.stages);
    await repo.saveSettings(
      createDefaultSettings({
        firstQuizPassPercent: 75,
        hiddenPinHash: "c".repeat(64),
        hiddenPinSalt: "00112233445566778899aabbccddeeff",
        hiddenPinHashVersion: 2,
      })
    );

    const targetItem = day1Report.items[0];
    await repo.saveWordProgressBatch([
      {
        ...createWordProgress(targetItem.id),
        wrongCount: 3,
        correctCount: 5,
        streak: 2,
        lastStudiedAt: "2026-12-08T12:00:00.000Z",
      },
    ]);

    const backupJson = await repo.exportBackupJson();
    const parsedExport = JSON.parse(backupJson);
    assertEqual(parsedExport.settings.hiddenPinHash, null, "백업에서 PIN 해시 제외");
    assertEqual(parsedExport.settings.hiddenPinSalt, null, "백업에서 PIN 솔트 제외");
    assertEqual(parsedExport.settings.hiddenPinHashVersion, null);

    // 전체 초기화 후 빈 상태 확인
    await repo.clearAllData();
    assertEqual((await repo.getAllVocabularyItems()).length, 0);
    assertEqual((await repo.getAllStages()).length, 0);
    assertEqual((await repo.getAllWordProgress()).size, 0);

    // 복원 수행
    const restoreSummary = await repo.importBackupJson(backupJson);
    assertEqual(restoreSummary.itemCount, 30);
    assertEqual(restoreSummary.stageCount, 3);
    assertEqual(restoreSummary.progressCount, 1);
    assertEqual(restoreSummary.pinResetRequired, true);

    const restoredItems = await repo.getAllVocabularyItems();
    const restoredProgress = await repo.getWordProgress(targetItem.id);
    const restoredSettings = await repo.getSettings();

    assertEqual(restoredItems.length, 30);
    assertDeepEqual(restoredProgress, {
      itemId: targetItem.id,
      wrongCount: 3,
      correctCount: 5,
      streak: 2,
      lastStudiedAt: "2026-12-08T12:00:00.000Z",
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
    assertEqual(restoredSettings.firstQuizPassPercent, 75);

    // 잘못된 JSON 복원 시도 시 예외가 발생하고 기존 데이터(30개)는 보존되어야 함
    await assertRejects(() => repo.importBackupJson("{broken json"), SyntaxError);
    await assertRejects(
      () => repo.importBackupJson({ version: 999 }),
      RangeError
    );
    assertEqual((await repo.getAllVocabularyItems()).length, 30);

    repo.close();
  });

  runner.test("IndexedDB: SRS 필드 없는 구 백업 복원 시 기본값 보완", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);

    const report = parseCsvText(buildTestDayCsv(1));
    const oldSettings = createDefaultSettings();
    delete oldSettings.srsGraduationIntervalDays;
    delete oldSettings.srsGraduationStreak;
    delete oldSettings.srsMaintenanceIntervalDays;
    delete oldSettings.wrongRetryIntervalDays;
    delete oldSettings.flashcardRecordMode;

    await repo.importBackupJson({
      version: 1,
      vocabularyItems: report.items,
      stages: report.stages,
      wordProgress: [
        {
          itemId: report.items[0].id,
          wrongCount: 1,
          correctCount: 2,
          streak: 1,
          lastStudiedAt: "2026-12-08T12:00:00.000Z",
        },
      ],
      settings: oldSettings,
    });

    const progress = await repo.getWordProgress(report.items[0].id);
    assertEqual(progress.repetitions, 3);
    assertEqual(progress.exposures, 3);
    assertEqual(progress.intervalDays, 0);
    assertEqual(progress.dueAt, null);
    assertEqual(progress.isMastered, false);
    assertEqual(progress.fsrsDifficulty, null);
    assertEqual(progress.fsrsStability, null);
    assertEqual(progress.fsrsLapses, 0);
    assertEqual(progress.fsrsState, "new");
    assertEqual(progress.fsrsLastReviewAt, null);

    const settings = await repo.getSettings();
    assertEqual(settings.srsGraduationIntervalDays, 35);
    assertEqual(settings.flashcardRecordMode, "exposure");

    repo.close();
  });

  runner.test("IndexedDB: FSRS 필드 저장·백업 왕복 및 구 백업/잘못된 FSRS 값 검증", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);
    try {
      const report = parseCsvText(buildTestDayCsv(1));
      await repo.importDeck(report.items, report.stages, {
        mode: "replace_all",
      });
      const fsrsItemId = report.items[0].id;
      const fsrsProgress = {
        ...createWordProgress(fsrsItemId),
        correctCount: 2,
        repetitions: 2,
        exposures: 2,
        intervalDays: 12,
        dueAt: "2026-01-13T00:00:00.000Z",
        lastStudiedAt: "2026-01-01T00:00:00.000Z",
        fsrsDifficulty: 5.5,
        fsrsStability: 12.5,
        fsrsLapses: 1,
        fsrsState: "relearning",
        fsrsLastReviewAt: "2026-01-01T00:00:00.000Z",
      };
      await repo.saveWordProgressBatch([fsrsProgress]);
      const stored = await repo.getWordProgress(fsrsItemId);
      assertEqual(stored.fsrsDifficulty, 5.5);
      assertEqual(stored.fsrsStability, 12.5);
      assertEqual(stored.fsrsLapses, 1);
      assertEqual(stored.fsrsState, "relearning");
      assertEqual(stored.fsrsLastReviewAt, "2026-01-01T00:00:00.000Z");

      const exported = JSON.parse(await repo.exportBackupJson());
      const exportedProgress = exported.wordProgress.find(
        (p) => p.itemId === fsrsItemId
      );
      assertEqual(exportedProgress.fsrsDifficulty, 5.5);
      assertEqual(exportedProgress.fsrsStability, 12.5);
      assertEqual(exportedProgress.fsrsLapses, 1);
      assertEqual(exportedProgress.fsrsState, "relearning");
      assertEqual(exportedProgress.fsrsLastReviewAt, "2026-01-01T00:00:00.000Z");

      // 구 버전 백업: FSRS 필드가 전혀 없어도 기본값으로 보완되어 복원됩니다.
      const legacyProgress = {
        itemId: report.items[1].id,
        wrongCount: 2,
        correctCount: 3,
        streak: 1,
        lastStudiedAt: "2026-01-01T00:00:00.000Z",
        repetitions: 5,
        exposures: 6,
        intervalDays: 7,
        dueAt: "2026-01-08T00:00:00.000Z",
        isMastered: false,
      };
      await repo.importBackupJson({
        version: 1,
        vocabularyItems: report.items,
        stages: report.stages,
        wordProgress: [legacyProgress],
      });
      const restoredLegacy = await repo.getWordProgress(report.items[1].id);
      assertEqual(restoredLegacy.wrongCount, 2);
      assertEqual(restoredLegacy.intervalDays, 7);
      assertEqual(restoredLegacy.fsrsDifficulty, null);
      assertEqual(restoredLegacy.fsrsStability, null);
      assertEqual(restoredLegacy.fsrsLapses, 0);
      assertEqual(restoredLegacy.fsrsState, "new");
      assertEqual(restoredLegacy.fsrsLastReviewAt, null);

      const baseBackup = {
        version: 1,
        vocabularyItems: report.items,
        stages: report.stages,
        wordProgress: [],
      };
      const invalidOverrides = [
        { fsrsDifficulty: 0 },
        { fsrsDifficulty: 11 },
        { fsrsStability: 0 },
        { fsrsStability: -1 },
        { fsrsLapses: -1 },
        { fsrsLapses: 1.5 },
        { fsrsState: "unknown" },
        { fsrsLastReviewAt: "not-a-date" },
      ];
      for (const override of invalidOverrides) {
        await assertRejects(
          () =>
            repo.importBackupJson({
              ...baseBackup,
              wordProgress: [{ ...createWordProgress(fsrsItemId), ...override }],
            }),
          Error
        );
      }
    } finally {
      repo.close();
    }
  });

  runner.test("requestPersistentStorage: 지원 여부 및 상태 객체 정상 반환", async () => {
    const status = await requestPersistentStorage();
    assertEqual(typeof status.supported, "boolean");
    assertEqual(typeof status.persisted, "boolean");
    assertTrue(
      typeof status.message === "string" && status.message.length > 0,
      "상태 안내 메시지 포함"
    );
  });

  runner.test("IndexedDB: saveQuizResult 단일 트랜잭션 저장 및 오류 시 롤백 보장", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);

    const day1Report = parseCsvText(buildTestDayCsv(1));
    await repo.importDeck(day1Report.items, day1Report.stages, {
      mode: "replace_all",
    });

    const stage1 = await repo.getStage(1);
    const clearedStage1 = {
      ...stage1,
      isFlashcardCompleted: true,
      isFirstQuizPassed: true,
      isCleared: true,
      bestFirstRate: 90,
      stars: 2,
    };
    const progressEntry = {
      ...createWordProgress(stage1.itemIds[0]),
      correctCount: 1,
      streak: 1,
    };

    const saved = await repo.saveQuizResult([progressEntry], clearedStage1, true);
    assertEqual(saved.savedStage.isCleared, true);
    assertEqual(saved.unlockedNextStage.stageNumber, 2);
    assertEqual((await repo.getStage(1)).isCleared, true);
    assertEqual((await repo.getStage(2)).isUnlocked, true);
    assertEqual((await repo.getWordProgress(stage1.itemIds[0])).correctCount, 1);

    // stage validation 실패 시 progress도 저장되지 않아야 함
    await assertRejects(
      () =>
        repo.saveQuizResult(
          [{ ...createWordProgress(stage1.itemIds[1]), correctCount: 99 }],
          { ...clearedStage1, stars: 9 },
          false
        ),
      RangeError
    );
    assertEqual(await repo.getWordProgress(stage1.itemIds[1]), null);
    repo.close();
  });

  runner.test("IndexedDB: 백업 검증 강화 (itemIds 참조 무결성, rate 0~100, stars 0~3, stageNumber 중복 차단)", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);

    const report = parseCsvText(buildTestDayCsv(1));
    await repo.importDeck(report.items, report.stages, { mode: "replace_all" });

    // 1. rate > 100 차단
    await assertRejects(
      () =>
        repo.importBackupJson({
          version: 1,
          vocabularyItems: report.items,
          stages: [{ ...report.stages[0], bestFirstRate: 101 }],
          wordProgress: [],
        }),
      RangeError
    );

    // 2. stars > 3 차단
    await assertRejects(
      () =>
        repo.importBackupJson({
          version: 1,
          vocabularyItems: report.items,
          stages: [{ ...report.stages[0], stars: 4 }],
          wordProgress: [],
        }),
      RangeError
    );

    // 3. stageNumber 중복 차단
    await assertRejects(
      () =>
        repo.importBackupJson({
          version: 1,
          vocabularyItems: report.items,
          stages: [
            report.stages[0],
            { ...report.stages[1], stageNumber: report.stages[0].stageNumber },
          ],
          wordProgress: [],
        }),
      RangeError
    );

    // 4. 존재하지 않는 itemId 참조 차단
    await assertRejects(
      () =>
        repo.importBackupJson({
          version: 1,
          vocabularyItems: report.items,
          stages: [{ ...report.stages[0], itemIds: ["missing-item-id"] }],
          wordProgress: [],
        }),
      RangeError
    );

    // 실패 후에도 기존 DB 데이터 유지
    assertEqual((await repo.getAllVocabularyItems()).length, 30);
    repo.close();
  });

  runner.test("IndexedDB: 스테이지 상태 승계는 stageIndex가 아닌 실제 itemIds 집합 기준, 구성 변경 스테이지 초기화", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);

    const csv = [
      "day,type,english,korean",
      "1,word,alpha,알파",
      "1,word,beta,베타",
      "1,word,gamma,감마",
      "1,word,delta,델타",
    ].join("\n");
    const initial = parseCsvText(csv, {
      stageSize: 2,
      shuffleFn: (arr) => [...arr],
    });
    await repo.importDeck(initial.items, initial.stages, {
      mode: "merge_by_day",
    });

    // Stage 1(alpha, beta)을 클리어, Stage 2(gamma, delta)는 미클리어 상태로 만듦
    const s1 = await repo.getStage(1);
    await repo.saveStageAndUnlockNext(
      {
        ...s1,
        isFlashcardCompleted: true,
        isFirstQuizPassed: true,
        isCleared: true,
        bestFirstRate: 100,
        stars: 3,
      },
      true
    );

    // Case A: gamma -> epsilon 변경으로 Stage 2 구성만 바뀌고 Stage 1(alpha, beta) 구성은 유지된 경우
    const modifiedCsv = csv.replace("1,word,gamma,감마", "1,word,epsilon,입실론");
    const modified = parseCsvText(modifiedCsv, {
      stageSize: 2,
      shuffleFn: (arr) => [...arr],
    });
    await repo.importDeck(modified.items, modified.stages, {
      mode: "merge_by_day",
    });

    const afterModified = await repo.getAllStages();
    assertEqual(afterModified[0].isCleared, true, "구성이 동일한 Stage 1은 클리어 상태 승계");
    assertEqual(afterModified[0].stars, 3);
    assertEqual(afterModified[1].isCleared, false, "구성이 바뀐 Stage 2는 초기화");
    assertEqual(afterModified[1].isFlashcardCompleted, false);

    // Case B: stageIndexInDay 순서가 바뀌어도(Stage 1 <-> Stage 2) 실제 itemIds 집합 기준으로 상태 승계
    const swapped = parseCsvText(modifiedCsv, {
      stageSize: 2,
      shuffleFn: (arr) => [...arr],
    });
    const swappedStages = [
      { ...swapped.stages[1], stageIndexInDay: 1, stageNumber: 1 },
      { ...swapped.stages[0], stageIndexInDay: 2, stageNumber: 2 },
    ];
    await repo.importDeck(swapped.items, swappedStages, {
      mode: "merge_by_day",
      preserveUnchangedDayStages: false,
    });
    const afterSwap = await repo.getAllStages();
    assertEqual(afterSwap[0].isCleared, false, "stageIndex 1로 이동한 미클리어 집합은 미클리어 유지");
    assertEqual(afterSwap[1].isCleared, true, "stageIndex 2로 이동한 alpha/beta 집합은 클리어 승계");
    assertEqual(afterSwap[1].stars, 3);

    repo.close();
  });

  runner.test("IndexedDB: 구 설정 및 구 PIN 해시 버전 누락 백업 자동 변환", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);
    const report = parseCsvText(buildTestDayCsv(1));

    const legacySettings = {
      id: "global",
      requireFlashcardBeforeQuiz: true,
      firstQuizPassPercent: 80,
      cumulativeQuizPassPercent: 70,
      cumulativeQuestionCount: 10,
      wrongWeightMultiplier: 2.5,
      quizDirection: "mixed",
      selfApproveLimitPerQuiz: 2,
      ttsRate: 0.95,
      hiddenPinHash: "b".repeat(64),
      hiddenPinSalt: "00112233445566778899aabbccddeeff",
    };

    await repo.importBackupJson({
      version: 1,
      vocabularyItems: report.items,
      stages: report.stages,
      wordProgress: [],
      settings: legacySettings,
    });

    const loaded = await repo.getSettings();
    assertEqual(loaded.hiddenPinHashVersion, 1);
    assertEqual(loaded.cumulativeAllowedWrongCount, 3);
    repo.close();
  });

  runner.test("IndexedDB: 백업 JSON 크기·건수·필드 길이 상한 초과 시 적재 중단", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);
    assertTrue(MAX_BACKUP_JSON_BYTES > 0 && MAX_BACKUP_ITEMS > 0);

    const tooLongItem = {
      id: "w1",
      dayNumber: 1,
      itemType: "word",
      english: "e".repeat(MAX_BACKUP_FIELD_LENGTH + 1),
      korean: "뜻",
    };
    await assertRejects(
      () =>
        repo.importBackupJson({
          version: 1,
          vocabularyItems: [tooLongItem],
          stages: [],
          wordProgress: [],
        }),
      RangeError
    );

    const hugeJsonString = " ".repeat(MAX_BACKUP_JSON_BYTES + 1);
    await assertRejects(() => repo.importBackupJson(hugeJsonString), RangeError);
    repo.close();
  });

  runner.test("IndexedDB: 다중 탭 동시 저장 시 최신 진도 재조회·병합 및 단건 반환", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repoTabA = new VocaRepository(TEST_DB_NAME);
    const repoTabB = new VocaRepository(TEST_DB_NAME);

    const report = parseCsvText(buildTestDayCsv(1));
    await repoTabA.importDeck(report.items, report.stages, {
      mode: "replace_all",
    });

    const itemId = report.items[0].id;
    const base = {
      ...createWordProgress(itemId),
      correctCount: 1,
      wrongCount: 0,
      streak: 1,
      repetitions: 1,
      exposures: 1,
      lastStudiedAt: "2026-12-10T01:00:00.000Z",
    };
    await repoTabA.saveWordProgressBatch([base]);

    const baseMapA = new Map([[itemId, { ...base }]]);
    const baseMapB = new Map([[itemId, { ...base }]]);

    // Tab B가 먼저 정답 +1 저장
    const updateB = {
      ...base,
      correctCount: 2,
      streak: 2,
      repetitions: 2,
      exposures: 2,
      lastStudiedAt: "2026-12-10T01:01:00.000Z",
    };
    const savedB = await repoTabB.saveWordProgressBatch([updateB], {
      baseProgressMap: baseMapB,
    });
    assertEqual(savedB.length, 1);
    assertEqual(savedB[0].correctCount, 2);

    // Tab A는 오래된 base를 기준으로 오답 +1 저장 -> DB 최신(Tab B) 재조회 후 병합되어 둘 다 보존됨
    const updateA = {
      ...base,
      wrongCount: 1,
      streak: 0,
      repetitions: 2,
      exposures: 2,
      lastStudiedAt: "2026-12-10T01:02:00.000Z",
    };
    const savedA = await repoTabA.saveWordProgressBatch([updateA], {
      baseProgressMap: baseMapA,
    });
    assertEqual(savedA[0].correctCount, 2, "Tab B의 정답 횟수 보존");
    assertEqual(savedA[0].wrongCount, 1, "Tab A의 오답 횟수 합산");
    assertEqual(savedA[0].repetitions, 3);
    assertEqual(savedA[0].exposures, 3);

    const mergedUnit = mergeLatestWordProgress(updateB, updateA, base);
    assertEqual(mergedUnit.correctCount, 2);
    assertEqual(mergedUnit.wrongCount, 1);

    repoTabA.close();
    repoTabB.close();
  });
  runner.test("IndexedDB: saveStageAndUnlockNext가 오래된 스냅샷으로 최신 통과/클리어/별점/해금을 덮어쓰지 않음", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);
    try {
      const report = parseCsvText(buildTestDayCsv(1));
      await repo.importDeck(report.items, report.stages, {
        mode: "replace_all",
      });
      const initialStage1 = await repo.getStage(1);
      const initialStage2 = await repo.getStage(2);
      assertEqual(initialStage2.isUnlocked, false);

      const latestStage1 = {
        ...initialStage1,
        isFlashcardCompleted: true,
        isFirstQuizPassed: true,
        isCleared: true,
        bestFirstRate: 95,
        bestCumulativeRate: 88,
        stars: 3,
      };
      await repo.saveStageAndUnlockNext(latestStage1, true);

      // 최신 상태를 모르는 오래된 스냅샷(모든 플래그 false, 점수 0) 저장
      const mergedResult = await repo.saveStageAndUnlockNext(
        { ...initialStage1, itemIds: [...initialStage1.itemIds] },
        false
      );
      assertEqual(mergedResult.savedStage.isFlashcardCompleted, true);
      assertEqual(mergedResult.savedStage.isFirstQuizPassed, true);
      assertEqual(mergedResult.savedStage.isCleared, true);
      assertEqual(mergedResult.savedStage.bestFirstRate, 95);
      assertEqual(mergedResult.savedStage.bestCumulativeRate, 88);
      assertEqual(mergedResult.savedStage.stars, 3);
      assertDeepEqual(
        mergedResult.savedStage.itemIds,
        initialStage1.itemIds,
        "itemIds는 최신 DB 레코드 값 유지"
      );

      const storedStage1 = await repo.getStage(1);
      const storedStage2 = await repo.getStage(2);
      assertEqual(storedStage1.isCleared, true);
      assertEqual(storedStage1.stars, 3);
      assertEqual(storedStage2.isUnlocked, true, "다음 스테이지 해금 유지");

      // 다른 탭에서 단어 구성이 바뀐 오래된 스냅샷은 거부하고 DB를 유지
      await assertRejects(
        () =>
          repo.saveStageAndUnlockNext(
            {
              ...initialStage1,
              itemIds: ["stale-changed-item-id"],
              isCleared: false,
            },
            false
          ),
        Error
      );
      const afterStale = await repo.getStage(1);
      assertDeepEqual(afterStale.itemIds, initialStage1.itemIds);
      assertEqual(afterStale.isCleared, true);
    } finally {
      repo.close();
    }
  });

  runner.test("IndexedDB: 동시 merge_by_day import에서도 양쪽 Day 데이터 보존 및 중복 ID 없음", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repoA = new VocaRepository(TEST_DB_NAME);
    const repoB = new VocaRepository(TEST_DB_NAME);
    try {
      const day1 = parseCsvText(buildTestDayCsv(1));
      const day2 = parseCsvText(buildTestDayCsv(2));
      await Promise.all([
        repoA.importDeck(day1.items, day1.stages, { mode: "merge_by_day" }),
        repoB.importDeck(day2.items, day2.stages, { mode: "merge_by_day" }),
      ]);

      const items = await repoA.getAllVocabularyItems();
      const stages = await repoA.getAllStages();
      assertEqual(items.length, 60, "두 Day의 단어 60개가 모두 보존되어야 함");
      assertEqual(stages.length, 6, "두 Day의 스테이지 6개가 모두 보존되어야 함");
      assertEqual(new Set(items.map((item) => item.id)).size, 60);
      const itemIdSet = new Set(items.map((item) => item.id));
      assertEqual(
        new Set(stages.flatMap((stage) => stage.itemIds)).size, 60,
        "스테이지에 배정된 단어 ID도 중복 없이 60개"
      );
      for (const stage of stages) {
        assertEqual(new Set(stage.itemIds).size, stage.itemIds.length);
        for (const itemId of stage.itemIds) {
          assertTrue(itemIdSet.has(itemId), "모든 스테이지 참조가 유효해야 함");
        }
      }
    } finally {
      repoA.close();
      repoB.close();
    }
  });

  runner.test("IndexedDB: importDeck 정규화 중복 remap 시 중복 ID 거부 및 기존 데이터 유지", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);
    try {
      const report = parseCsvText(
        "day,type,english,korean\n1,idiom,give up,포기하다"
      );
      assertEqual(report.errors.length, 0);
      await repo.importDeck(report.items, report.stages, {
        mode: "replace_all",
      });
      const existingItem = report.items[0];
      const dupA = { ...existingItem, id: "dup-a" };
      const dupB = { ...existingItem, id: "dup-b" };
      const duplicateStage = {
        ...report.stages[0],
        itemIds: ["dup-a", "dup-b"],
      };
      await assertRejects(
        () =>
          repo.importDeck([dupA, dupB], [duplicateStage], {
            mode: "merge_by_day",
          }),
        RangeError
      );
      const items = await repo.getAllVocabularyItems();
      const stages = await repo.getAllStages();
      assertEqual(items.length, 1);
      assertEqual(items[0].id, existingItem.id);
      assertDeepEqual(stages[0].itemIds, [existingItem.id]);
    } finally {
      repo.close();
    }
  });

  runner.test("mergeLatestWordProgress: 두 탭 정답/오답 병합 시 보수적 SRS 정책 일치", () => {
    const base = {
      ...createWordProgress("word-policy"),
      correctCount: 1,
      wrongCount: 0,
      streak: 1,
      repetitions: 1,
      exposures: 1,
      intervalDays: 3,
      dueAt: "2026-12-15T00:00:00.000Z",
      lastStudiedAt: "2026-12-10T00:00:00.000Z",
      isMastered: false,
    };
    const tabBKnown = {
      ...base,
      correctCount: 2,
      streak: 2,
      repetitions: 2,
      exposures: 2,
      intervalDays: 7,
      dueAt: "2026-12-20T00:00:00.000Z",
      lastStudiedAt: "2026-12-10T01:00:00.000Z",
    };
    const tabAWrong = {
      ...base,
      wrongCount: 1,
      streak: 0,
      repetitions: 2,
      exposures: 2,
      intervalDays: 1,
      dueAt: "2026-12-11T00:00:00.000Z",
      lastStudiedAt: "2026-12-10T02:00:00.000Z",
      isMastered: false,
    };
    const merged = mergeLatestWordProgress(tabBKnown, tabAWrong, base);
    assertEqual(merged.correctCount, 2, "정답 카운트 합산");
    assertEqual(merged.wrongCount, 1, "오답 카운트 합산");
    assertEqual(merged.repetitions, 3);
    assertEqual(merged.exposures, 3);
    assertEqual(merged.streak, 0, "오답 충돌 시 연속 정답 초기화");
    assertEqual(merged.intervalDays, 0, "오답 충돌 시 간격 초기화");
    assertEqual(merged.isMastered, false);
    assertEqual(merged.dueAt, "2026-12-11T00:00:00.000Z", "더 이른 기한 사용");
    assertEqual(merged.lastStudiedAt, "2026-12-10T02:00:00.000Z");

    // 정답만 증가한 두 탭은 카운트 합산 + 최신 lastStudiedAt 쪽 SRS 상태 사용(문서화된 한계)
    const tabBOnlyCorrect = { ...tabBKnown, correctCount: 2, streak: 2 };
    const tabAOnlyCorrect = {
      ...base,
      correctCount: 2,
      streak: 2,
      repetitions: 2,
      exposures: 2,
      lastStudiedAt: "2026-12-10T03:00:00.000Z",
      intervalDays: 16,
      dueAt: "2026-12-26T00:00:00.000Z",
    };
    const mergedCorrect = mergeLatestWordProgress(
      tabBOnlyCorrect,
      tabAOnlyCorrect,
      base
    );
    assertEqual(mergedCorrect.correctCount, 3);
    assertEqual(mergedCorrect.repetitions, 3);
    assertEqual(mergedCorrect.exposures, 3);
    assertEqual(mergedCorrect.streak, 2);
    assertEqual(mergedCorrect.intervalDays, 16);
    assertEqual(mergedCorrect.lastStudiedAt, "2026-12-10T03:00:00.000Z");
  });

  runner.test("mergeLatestWordProgress: FSRS 상태(lapses·보수적 S/D·state·최신 시각) 병합", () => {
    const base = {
      ...createWordProgress("word-fsrs"),
      correctCount: 1,
      wrongCount: 0,
      streak: 1,
      repetitions: 1,
      exposures: 1,
      intervalDays: 10,
      dueAt: "2026-12-20T00:00:00.000Z",
      lastStudiedAt: "2026-12-10T00:00:00.000Z",
      isMastered: false,
      fsrsDifficulty: 5,
      fsrsStability: 10,
      fsrsLapses: 0,
      fsrsState: "review",
      fsrsLastReviewAt: "2026-12-10T00:00:00.000Z",
    };
    const tabBKnown = {
      ...base,
      correctCount: 2,
      streak: 2,
      repetitions: 2,
      exposures: 2,
      intervalDays: 14,
      dueAt: "2026-12-24T00:00:00.000Z",
      lastStudiedAt: "2026-12-10T01:00:00.000Z",
      fsrsDifficulty: 4.5,
      fsrsStability: 18,
      fsrsLapses: 0,
      fsrsState: "review",
      fsrsLastReviewAt: "2026-12-10T01:00:00.000Z",
    };
    const tabAWrong = {
      ...base,
      wrongCount: 1,
      streak: 0,
      repetitions: 2,
      exposures: 2,
      intervalDays: 0,
      dueAt: "2026-12-11T00:00:00.000Z",
      lastStudiedAt: "2026-12-10T02:00:00.000Z",
      fsrsDifficulty: 7.5,
      fsrsStability: 3,
      fsrsLapses: 1,
      fsrsState: "relearning",
      fsrsLastReviewAt: "2026-12-10T02:00:00.000Z",
    };

    const merged = mergeLatestWordProgress(tabBKnown, tabAWrong, base);
    assertEqual(merged.correctCount, 2);
    assertEqual(merged.wrongCount, 1);
    assertEqual(merged.fsrsLapses, 1);
    assertEqual(merged.fsrsStability, 3, "동시 오답 시 더 작은 안정성 사용");
    assertEqual(merged.fsrsDifficulty, 7.5, "동시 오답 시 더 큰 난이도 사용");
    assertEqual(merged.fsrsState, "relearning", "보수적 FSRS 상태 선택");
    assertEqual(merged.fsrsLastReviewAt, "2026-12-10T02:00:00.000Z");
    assertEqual(merged.dueAt, "2026-12-11T00:00:00.000Z");
    assertEqual(merged.intervalDays, 0);
    assertEqual(merged.isMastered, false);

    // 양쪽 모두 오답이면 lapses 증가분을 합산합니다.
    const tabAAlsoWrong = {
      ...tabAWrong,
      lastStudiedAt: "2026-12-10T03:00:00.000Z",
      dueAt: "2026-12-11T01:00:00.000Z",
      fsrsDifficulty: 8,
      fsrsStability: 2,
      fsrsLastReviewAt: "2026-12-10T03:00:00.000Z",
    };
    const mergedBothWrong = mergeLatestWordProgress(
      tabAWrong,
      tabAAlsoWrong,
      base
    );
    assertEqual(mergedBothWrong.wrongCount, 2);
    assertEqual(mergedBothWrong.fsrsLapses, 2, "양쪽 오답 lapses 증가분 합산");
    assertEqual(mergedBothWrong.fsrsStability, 2);
    assertEqual(mergedBothWrong.fsrsDifficulty, 8);
    assertEqual(mergedBothWrong.fsrsState, "relearning");
    assertEqual(
      mergedBothWrong.fsrsLastReviewAt,
      "2026-12-10T03:00:00.000Z"
    );
    assertEqual(
      mergedBothWrong.dueAt,
      "2026-12-11T00:00:00.000Z",
      "더 이른 기한 사용"
    );

    // 정답만 증가하면 최신 fsrsLastReviewAt 쪽 FSRS 상태를 채택합니다.
    const tabCLaterCorrect = {
      ...base,
      correctCount: 2,
      streak: 2,
      repetitions: 2,
      exposures: 2,
      intervalDays: 20,
      dueAt: "2026-12-30T00:00:00.000Z",
      lastStudiedAt: "2026-12-10T05:00:00.000Z",
      fsrsDifficulty: 4,
      fsrsStability: 25,
      fsrsLapses: 0,
      fsrsState: "review",
      fsrsLastReviewAt: "2026-12-10T05:00:00.000Z",
    };
    const mergedCorrect = mergeLatestWordProgress(
      tabBKnown,
      tabCLaterCorrect,
      base
    );
    assertEqual(mergedCorrect.correctCount, 3);
    assertEqual(mergedCorrect.fsrsStability, 25);
    assertEqual(mergedCorrect.fsrsDifficulty, 4);
    assertEqual(mergedCorrect.fsrsLastReviewAt, "2026-12-10T05:00:00.000Z");

    // 한 탭의 플래시카드 노출(lastStudiedAt만 최신)과 다른 탭의 퀴즈(fsrsLastReviewAt 최신) 병합 시
    // 복습 상태 필드는 모두 최신 FSRS 복습 쪽을 따르고 lastStudiedAt만 최신 시각을 유지합니다.
    const quizBase = {
      ...base,
      dueAt: "2026-12-20T00:00:00.000Z",
      lastStudiedAt: "2026-12-10T00:00:00.000Z",
      fsrsLastReviewAt: "2026-12-10T00:00:00.000Z",
    };
    const tabBExposure = {
      ...quizBase,
      exposures: 2,
      lastStudiedAt: "2026-12-20T03:00:00.000Z",
    };
    const tabAQuiz = {
      ...quizBase,
      correctCount: 2,
      streak: 2,
      repetitions: 2,
      exposures: 2,
      intervalDays: 32,
      dueAt: "2027-01-21T02:00:00.000Z",
      lastStudiedAt: "2026-12-20T02:00:00.000Z",
      fsrsDifficulty: 4.9,
      fsrsStability: 32,
      fsrsState: "review",
      fsrsLastReviewAt: "2026-12-20T02:00:00.000Z",
    };
    const mergedExposureAndQuiz = mergeLatestWordProgress(
      tabBExposure,
      tabAQuiz,
      quizBase
    );
    assertEqual(
      mergedExposureAndQuiz.lastStudiedAt,
      "2026-12-20T03:00:00.000Z",
      "lastStudiedAt은 최신 노출 시각 유지"
    );
    assertEqual(mergedExposureAndQuiz.intervalDays, 32);
    assertEqual(mergedExposureAndQuiz.dueAt, "2027-01-21T02:00:00.000Z");
    assertEqual(mergedExposureAndQuiz.streak, 2);
    assertEqual(mergedExposureAndQuiz.fsrsStability, 32);
    assertEqual(
      mergedExposureAndQuiz.fsrsLastReviewAt,
      "2026-12-20T02:00:00.000Z"
    );

    // 구(legacy) 레코드(wrongCount=1, fsrsLapses=0)를 양쪽 탭에서 모두 정답 처리하면
    // 시딩으로 인한 fsrsLapses 이중 합산이 발생하지 않아야 합니다.
    const legacyBase = {
      ...createWordProgress("word-legacy"),
      wrongCount: 1,
      correctCount: 1,
      streak: 1,
      repetitions: 2,
      exposures: 2,
      intervalDays: 1,
      dueAt: "2026-12-11T00:00:00.000Z",
      lastStudiedAt: "2026-12-10T00:00:00.000Z",
    };
    const legacyTabARight = {
      ...legacyBase,
      correctCount: 2,
      streak: 2,
      repetitions: 3,
      exposures: 3,
      intervalDays: 2,
      dueAt: "2026-12-13T00:00:00.000Z",
      lastStudiedAt: "2026-12-11T00:00:00.000Z",
      fsrsDifficulty: 7,
      fsrsStability: 2,
      fsrsLapses: 1,
      fsrsState: "review",
      fsrsLastReviewAt: "2026-12-11T00:00:00.000Z",
    };
    const legacyTabBRight = {
      ...legacyTabARight,
      lastStudiedAt: "2026-12-11T01:00:00.000Z",
      fsrsLastReviewAt: "2026-12-11T01:00:00.000Z",
    };
    const mergedLegacyBothRight = mergeLatestWordProgress(
      legacyTabARight,
      legacyTabBRight,
      legacyBase
    );
    assertEqual(mergedLegacyBothRight.wrongCount, 1);
    assertEqual(
      mergedLegacyBothRight.fsrsLapses,
      1,
      "구 레코드 동시 정답 시 fsrsLapses 이중 합산 금지"
    );

    // 한쪽은 정답, 다른 쪽은 오답이면 lapses는 정확히 1 증가해 2가 됩니다.
    const legacyTabBWrong = {
      ...legacyBase,
      wrongCount: 2,
      streak: 0,
      repetitions: 3,
      exposures: 3,
      intervalDays: 0,
      dueAt: "2026-12-12T01:00:00.000Z",
      lastStudiedAt: "2026-12-11T01:00:00.000Z",
      fsrsDifficulty: 8.5,
      fsrsStability: 0.5,
      fsrsLapses: 2,
      fsrsState: "relearning",
      fsrsLastReviewAt: "2026-12-11T01:00:00.000Z",
    };
    const mergedLegacyRightAndWrong = mergeLatestWordProgress(
      legacyTabARight,
      legacyTabBWrong,
      legacyBase
    );
    assertEqual(mergedLegacyRightAndWrong.wrongCount, 2);
    assertEqual(
      mergedLegacyRightAndWrong.fsrsLapses,
      2,
      "구 레코드 정답+오답 병합 시 lapses는 2"
    );

    // 양쪽 모두 미시딩 노출만 있는 경우 fsrsLapses는 0을 유지합니다.
    const legacyExposeA = {
      ...legacyBase,
      exposures: 3,
      lastStudiedAt: "2026-12-11T00:00:00.000Z",
    };
    const legacyExposeB = {
      ...legacyBase,
      exposures: 3,
      lastStudiedAt: "2026-12-11T01:00:00.000Z",
    };
    const mergedLegacyExpose = mergeLatestWordProgress(
      legacyExposeA,
      legacyExposeB,
      legacyBase
    );
    assertEqual(
      mergedLegacyExpose.fsrsLapses,
      0,
      "미시딩 노출 병합 시 fsrsLapses=0 유지"
    );
  });

  runner.test("IndexedDB: saveWordProgressBatch 배치 내 중복 itemId 거부", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);
    try {
      const report = parseCsvText(buildTestDayCsv(1));
      await repo.importDeck(report.items, report.stages, {
        mode: "replace_all",
      });
      const itemId = report.items[0].id;
      const initial = {
        ...createWordProgress(itemId),
        correctCount: 1,
      };
      await repo.saveWordProgressBatch([initial]);
      await assertRejects(
        () =>
          repo.saveWordProgressBatch([
            { ...initial, correctCount: 2 },
            { ...initial, correctCount: 3 },
          ]),
        RangeError
      );
      const stored = await repo.getWordProgress(itemId);
      assertEqual(stored.correctCount, 1, "거부된 배치는 기존 값을 변경하지 않음");
    } finally {
      repo.close();
    }
  });

  runner.test("IndexedDB: importBackupJson UTF-8 바이트/객체 크기와 진도·날짜 무결성 검증", async () => {
    await deleteIndexedDb(TEST_DB_NAME);
    const repo = new VocaRepository(TEST_DB_NAME);
    try {
      const report = parseCsvText(buildTestDayCsv(1));
      const baseBackup = {
        version: 1,
        vocabularyItems: report.items,
        stages: report.stages,
        wordProgress: [],
      };
      const targetId = report.items[0].id;
      const validProgress = createWordProgress(targetId);

      // UTF-8 바이트 기준 상한 검사(문자 수는 상한 이하이지만 바이트는 초과)
      const multibytePayload =
        '"' + "가".repeat(Math.floor(MAX_BACKUP_JSON_BYTES / 3) + 1) + '"';
      assertTrue(multibytePayload.length < MAX_BACKUP_JSON_BYTES);
      await assertRejects(
        () => repo.importBackupJson(multibytePayload),
        RangeError
      );

      // 객체 입력도 직렬화 바이트 상한 검사
      const oversizedObject = {
        version: 1,
        vocabularyItems: "가".repeat(
          Math.floor(MAX_BACKUP_JSON_BYTES / 3) + 1
        ),
        stages: [],
        wordProgress: [],
      };
      await assertRejects(
        () => repo.importBackupJson(oversizedObject),
        RangeError
      );

      // wordProgress.itemId 중복
      await assertRejects(
        () =>
          repo.importBackupJson({
            ...baseBackup,
            wordProgress: [validProgress, { ...validProgress }],
          }),
        RangeError
      );

      // orphan wordProgress.itemId
      await assertRejects(
        () =>
          repo.importBackupJson({
            ...baseBackup,
            wordProgress: [createWordProgress("missing-item-id")],
          }),
        RangeError
      );

      // stage.itemIds 내부 중복
      const duplicateStage = {
        ...report.stages[0],
        itemIds: [
          report.stages[0].itemIds[0],
          report.stages[0].itemIds[0],
        ],
      };
      await assertRejects(
        () =>
          repo.importBackupJson({
            ...baseBackup,
            stages: [duplicateStage],
          }),
        RangeError
      );

      // 해석 불가능한 날짜 문자열 차단
      await assertRejects(
        () =>
          repo.importBackupJson({
            ...baseBackup,
            wordProgress: [
              { ...validProgress, lastStudiedAt: "not-a-date" },
            ],
          }),
        RangeError
      );
      await assertRejects(
        () =>
          repo.importBackupJson({
            ...baseBackup,
            wordProgress: [{ ...validProgress, dueAt: "not-a-date" }],
          }),
        RangeError
      );

      // null/누락 날짜는 구 백업 호환을 위해 허용
      const summary = await repo.importBackupJson({
        ...baseBackup,
        wordProgress: [
          { ...validProgress, lastStudiedAt: null, dueAt: null },
        ],
      });
      assertEqual(summary.progressCount, 1);
    } finally {
      repo.close();
    }
  });

  runner.test("IndexedDB: 기존 상위 버전(v2/v3) DB에서 데이터 보존 열기 및 누락 스토어·인덱스 비파괴 복구", async () => {
    const HIGHER_DB = `${TEST_DB_NAME}_higher_ver`;
    await deleteIndexedDb(HIGHER_DB);
    try {
      const seededItem = {
        id: "v2-item-1",
        dayNumber: 1,
        itemType: "word",
        english: "preserve",
        korean: "보존하다",
        phonetic: "",
        exampleEn: "",
        exampleKo: "",
      };
      const seededStage = {
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: ["v2-item-1"],
        isUnlocked: true,
        isFlashcardCompleted: true,
        isFirstQuizPassed: true,
        isCleared: true,
        bestFirstRate: 100,
        bestCumulativeRate: 0,
        stars: 3,
      };
      const seededProgress = {
        ...createWordProgress("v2-item-1"),
        correctCount: 5,
        streak: 5,
        repetitions: 5,
        exposures: 5,
        intervalDays: 16,
        lastStudiedAt: "2026-01-10T00:00:00.000Z",
        dueAt: "2026-01-26T00:00:00.000Z",
      };

      // 1. 기존 브라우저에 v2 DB가 있고 모든 필수 스토어가 있는 경우 -> 그대로 열어 데이터 보존
      await new Promise((resolve, reject) => {
        const req = indexedDB.open(HIGHER_DB, 2);
        req.onupgradeneeded = () => {
          const db = req.result;
          db.createObjectStore("vocabulary_items", { keyPath: "id" }).createIndex(
            "by_day",
            "dayNumber",
            { unique: false }
          );
          db.createObjectStore("stages", { keyPath: "stageNumber" }).createIndex(
            "by_day",
            "dayNumber",
            { unique: false }
          );
          db.createObjectStore("word_progress", { keyPath: "itemId" });
          db.createObjectStore("app_settings", { keyPath: "id" });
          db.createObjectStore("extra_v2_store", { keyPath: "k" });
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(
            ["vocabulary_items", "stages", "word_progress"],
            "readwrite"
          );
          tx.objectStore("vocabulary_items").put(seededItem);
          tx.objectStore("stages").put(seededStage);
          tx.objectStore("word_progress").put(seededProgress);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });

      const repoV2 = new VocaRepository(HIGHER_DB);
      try {
        const db = await repoV2.open();
        assertEqual(db.version, 2, "상위 버전(v2) DB는 강제 하향/삭제 없이 그대로 열려야 함");
        const items = await repoV2.getItemsByDay(1);
        assertEqual(items.length, 1);
        assertEqual(items[0].english, "preserve");
        const progress = await repoV2.getWordProgress("v2-item-1");
        assertEqual(progress.correctCount, 5);
        assertEqual(progress.intervalDays, 16);
      } finally {
        repoV2.close();
      }

      // 2. 상위 버전(v3) DB에 word_progress 스토어와 by_day 인덱스가 빠진 경우 -> v4로 비파괴 보완
      await deleteIndexedDb(HIGHER_DB);
      await new Promise((resolve, reject) => {
        const req = indexedDB.open(HIGHER_DB, 3);
        req.onupgradeneeded = () => {
          const db = req.result;
          db.createObjectStore("vocabulary_items", { keyPath: "id" });
          db.createObjectStore("stages", { keyPath: "stageNumber" });
          db.createObjectStore("app_settings", { keyPath: "id" });
        };
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction(["vocabulary_items", "stages"], "readwrite");
          tx.objectStore("vocabulary_items").put(seededItem);
          tx.objectStore("stages").put(seededStage);
          tx.oncomplete = () => {
            db.close();
            resolve();
          };
          tx.onerror = () => reject(tx.error);
        };
        req.onerror = () => reject(req.error);
      });

      const repoV3 = new VocaRepository(HIGHER_DB);
      try {
        const db = await repoV3.open();
        assertEqual(db.version, 4, "누락 스토어·인덱스는 현재 버전+1로 보완");
        const items = await repoV3.getItemsByDay(1);
        assertEqual(items.length, 1, "기존 단어 데이터 보존 확인");
        assertEqual(items[0].english, "preserve");
        await repoV3.saveWordProgressBatch([seededProgress]);
        const progress = await repoV3.getWordProgress("v2-item-1");
        assertEqual(progress.correctCount, 5, "복구된 스토어에 진도 저장 확인");
      } finally {
        repoV3.close();
      }
    } finally {
      await deleteIndexedDb(HIGHER_DB);
    }
  });

}


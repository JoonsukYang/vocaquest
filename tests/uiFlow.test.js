import { importCsvBytes } from "../src/core/csvImporter.js";
import { SpeechService } from "../src/core/speechService.js";
import {
  buildQuizQuestions,
  canStartFirstQuiz,
  evaluateCumulativeQuizOutcome,
  evaluateFirstQuizOutcome,
  pickCumulativeItems,
} from "../src/core/stageEngine.js";
import {
  createDefaultSettings,
  createStageRecord,
  createVocabularyItem,
} from "../src/models/types.js";
import { VocaRepository, deleteIndexedDb } from "../src/storage/db.js";
import { renderFlashcardView } from "../src/ui/flashcardView.js";
import { renderQuizView } from "../src/ui/quizView.js";
import { renderStageMapView } from "../src/ui/stageMapView.js";
import { assertEqual, assertTrue } from "./assert.js";

const UI_TEST_DB = "vocaquest_ui_flow_test_db";

/**
 * 테스트용 무음 SpeechService를 생성합니다.
 * @returns {SpeechService} 무음 스텁 서비스
 */
function createSilentSpeechService() {
  return new SpeechService({ synth: null, UtteranceCtor: null });
}

/**
 * 비동기 클릭 핸들러와 마이크로태스크 큐가 모두 완료될 때까지 대기합니다.
 * @returns {Promise<void>}
 */
function flushAsync() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * DOM에 실제 연결된 숨김 테스트 컨테이너를 생성합니다.
 * @returns {HTMLDivElement} document.body에 부착된 테스트 컨테이너
 */
function createMountedTestHost() {
  const host = document.createElement("div");
  host.style.position = "fixed";
  host.style.left = "-9999px";
  host.style.top = "-9999px";
  host.setAttribute("aria-hidden", "true");
  document.body.appendChild(host);
  return host;
}

/**
 * Unit 6 메인 UI 및 양방향 E2E 스테이지 흐름 테스트를 러너에 등록합니다.
 * @param {import("./assert.js").TestRunner} runner - 테스트 러너 인스턴스
 * @returns {void}
 */
export function registerUiFlowTests(runner) {
  if (typeof document === "undefined") {
    return;
  }

  runner.test("stageMapView: 빈 상태 샘플 버튼 및 1차 퀴즈 잠금 사유 노출", () => {
    const host = createMountedTestHost();
    try {
      const settings = createDefaultSettings({
        requireFlashcardBeforeQuiz: true,
      });

      renderStageMapView(
        host,
        {
          stages: [],
          itemsById: new Map(),
          progressMap: new Map(),
          settings,
        },
        {
          onLoadSampleCsv: async () => {},
          onOpenFlashcard: () => {},
          onStartFirstQuiz: () => {},
          onStartCumulativeQuiz: () => {},
          onShowBlockedReason: () => {},
        }
      );
      assertTrue(
        host.querySelector("#load-sample-csv-btn") !== null,
        "빈 상태에서는 샘플 불러오기 버튼이 있어야 함"
      );

      const item = createVocabularyItem({
        dayNumber: 1,
        itemType: "word",
        english: "brave",
        korean: "용감한",
      });
      const stage1 = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: [item.id],
        isUnlocked: true,
      });

      let blockedMessage = "";
      renderStageMapView(
        host,
        {
          stages: [stage1],
          itemsById: new Map([[item.id, item]]),
          progressMap: new Map(),
          settings,
        },
        {
          onLoadSampleCsv: async () => {},
          onOpenFlashcard: () => {},
          onStartFirstQuiz: () => {
            throw new Error(
              "플래시카드 미완료 상태에서 퀴즈가 시작되면 안 됨"
            );
          },
          onStartCumulativeQuiz: () => {},
          onShowBlockedReason: (reason) => {
            blockedMessage = reason;
          },
        }
      );

      const lockedQuizBtn = Array.from(host.querySelectorAll("button")).find(
        (btn) => btn.textContent.includes("1차 퀴즈 🔒")
      );
      assertTrue(
        lockedQuizBtn !== undefined,
        "잠긴 1차 퀴즈 버튼이 있어야 함"
      );
      lockedQuizBtn.click();
      assertTrue(
        blockedMessage.includes("플래시카드"),
        "차단 사유가 콜백으로 전달되어야 함"
      );
    } finally {
      host.remove();
    }
  });

  runner.test("flashcardView: '몰라요' 순환 후 2장 모두 '외웠어요' 시 완료 및 리스너 정리", async () => {
    const host = createMountedTestHost();
    let cleanup = () => {};

    try {
      const items = [
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "alpha",
          korean: "알파",
        }),
        createVocabularyItem({
          dayNumber: 1,
          itemType: "idiom",
          english: "give up",
          korean: "포기하다",
        }),
      ];
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: items.map((i) => i.id),
        isUnlocked: true,
      });

      let completed = false;
      cleanup = renderFlashcardView(
        host,
        {
          stage,
          items,
          settings: createDefaultSettings(),
          speechService: createSilentSpeechService(),
          decisionCooldownMs: 0,
        },
        {
          onComplete: async () => {
            completed = true;
          },
          onStartQuizAfterComplete: () => {},
          onBackToMap: () => {},
          onSpeechWarning: () => {},
        }
      );

      assertEqual(
        host.querySelector(".flashcard-english").textContent,
        "alpha"
      );
      assertEqual(
        host.querySelector("#fc-known-btn").disabled,
        true,
        "뜻 확인 전에는 외웠어요 버튼 비활성화"
      );

      host.querySelector("#fc-unknown-btn").click();
      assertEqual(completed, false);
      assertEqual(
        host.querySelector(".flashcard-english").textContent,
        "give up"
      );

      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
      assertTrue(
        host.querySelector(".flashcard-card").classList.contains("flipped"),
        "Space 키로 카드가 뒤집혀야 함"
      );
      assertEqual(
        host.querySelector("#fc-known-btn").disabled,
        false,
        "뜻 확인 후에는 외웠어요 버튼 활성화"
      );

      host.querySelector("#fc-known-btn").click();
      assertEqual(
        host.querySelector(".flashcard-english").textContent,
        "alpha"
      );
      assertEqual(
        host.querySelector("#fc-known-btn").disabled,
        true,
        "다음 카드에서는 다시 뜻 확인 전까지 비활성화"
      );
      window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space" }));
      host.querySelector("#fc-known-btn").click();

      await flushAsync();
      assertEqual(completed, true);
      assertTrue(
        host.querySelector("#fc-start-quiz-btn") !== null,
        "완료 후 1차 퀴즈 시작 버튼이 표시되어야 함"
      );
    } finally {
      cleanup();
      host.remove();
    }
  });

  runner.test("flashcardView: A/E 키로 단어·예문 발음 재생 (예문 없으면 단어로 폴백)", () => {
    const host = createMountedTestHost();
    let cleanup = () => {};

    try {
      const items = [
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "brave",
          korean: "용감한",
          exampleEn: "He is a brave boy.",
        }),
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "calm",
          korean: "차분한",
        }),
      ];
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: items.map((i) => i.id),
        isUnlocked: true,
      });

      /** speak 호출 인자를 기록하는 스텁 SpeechService입니다. */
      const spoken = [];
      const speechStub = {
        speak(text) {
          spoken.push(text);
          return { ok: true };
        },
        stop() {},
      };

      cleanup = renderFlashcardView(
        host,
        {
          stage,
          items,
          settings: createDefaultSettings(),
          speechService: speechStub,
          decisionCooldownMs: 0,
        },
        {
          onComplete: async () => {},
          onStartQuizAfterComplete: () => {},
          onBackToMap: () => {},
          onSpeechWarning: () => {},
        }
      );

      // 렌더 직후 자동 발음(autoSpeak)으로 첫 단어가 1회 재생됩니다.
      assertEqual(spoken.length, 1);
      assertEqual(spoken[0], "brave");

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "A" }));
      assertEqual(spoken.length, 2);
      assertEqual(spoken[1], "brave", "A 키로 단어 발음을 재생해야 함");

      window.dispatchEvent(new KeyboardEvent("keydown", { key: "e" }));
      assertEqual(spoken.length, 3);
      assertEqual(spoken[2], "He is a brave boy.", "E 키로 예문을 재생해야 함");

      host.querySelector("#fc-unknown-btn").click();
      assertEqual(
        host.querySelector(".flashcard-english").textContent,
        "calm"
      );

      // 다음 카드의 자동 발음 1회(spoken[3]) 이후 E 키를 누릅니다.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "E" }));
      assertEqual(spoken.length, 5);
      assertEqual(
        spoken[4],
        "calm",
        "예문이 없는 단어는 E 키 시 단어 발음으로 폴백해야 함"
      );
    } finally {
      cleanup();
      host.remove();
    }
  });

  runner.test("flashcardView: 뜻 확인 전 → 키/오른쪽 스와이프 차단 및 단건 진도만 갱신", async () => {
    const host = createMountedTestHost();
    let cleanup = () => {};

    try {
      const items = [
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "alpha",
          korean: "알파",
        }),
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "beta",
          korean: "베타",
        }),
      ];
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: items.map((i) => i.id),
        isUnlocked: true,
      });

      const warnings = [];
      const recordedBatches = [];
      cleanup = renderFlashcardView(
        host,
        {
          stage,
          items,
          settings: createDefaultSettings(),
          speechService: createSilentSpeechService(),
          decisionCooldownMs: 0,
        },
        {
          onRecordProgress: async (batch) => {
            recordedBatches.push(batch);
            return batch;
          },
          onComplete: async () => {},
          onStartQuizAfterComplete: () => {},
          onBackToMap: () => {},
          onSpeechWarning: (msg) => warnings.push(msg),
        }
      );

      // 뜻 확인 전 ArrowRight 차단
      const liveRegion = host.querySelector("#fc-aria-live");
      assertEqual(liveRegion.getAttribute("aria-live"), "polite");
      assertTrue(liveRegion.textContent.includes("alpha"));

      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", repeat: false })
      );
      assertEqual(host.querySelector(".flashcard-english").textContent, "alpha");
      assertEqual(recordedBatches.length, 0);
      assertTrue(warnings.length >= 1);

      // 뒤집은 후 다시 앞면으로 돌려도 1회 이상 뜻을 확인했으므로 활성화 유지
      host.querySelector("#fc-flip-btn").click();
      assertTrue(liveRegion.textContent.includes("알파"));
      assertEqual(host.querySelector("#fc-known-btn").disabled, false);
      host.querySelector("#fc-flip-btn").click();
      assertEqual(host.querySelector("#fc-known-btn").disabled, false);

      host.querySelector("#fc-known-btn").click();
      await flushAsync();
      assertEqual(host.querySelector(".flashcard-english").textContent, "beta");
      assertTrue(liveRegion.textContent.includes("beta"));
      assertEqual(recordedBatches.length, 1);
      assertEqual(recordedBatches[0].length, 1, "카드 1장당 해당 진도 1건만 저장");
      assertEqual(recordedBatches[0][0].itemId, items[0].id);
    } finally {
      cleanup();
      host.remove();
    }
  });

  runner.test("flashcardView: 빠른 더블탭 쿨다운 및 키보드 repeat 무시로 2장 건너뛰기 방지", () => {
    const host = createMountedTestHost();
    let cleanup = () => {};

    try {
      const items = [
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "one",
          korean: "하나",
        }),
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "two",
          korean: "둘",
        }),
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "three",
          korean: "셋",
        }),
      ];
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: items.map((i) => i.id),
        isUnlocked: true,
      });

      let fakeNow = 1000;
      cleanup = renderFlashcardView(
        host,
        {
          stage,
          items,
          settings: createDefaultSettings(),
          speechService: createSilentSpeechService(),
          decisionCooldownMs: 220,
          nowFn: () => fakeNow,
        },
        {
          onComplete: async () => {},
          onStartQuizAfterComplete: () => {},
          onBackToMap: () => {},
          onSpeechWarning: () => {},
        }
      );

      // 첫 카드 뜻 확인 후 클릭 -> "one"에서 "two"로 이동
      host.querySelector("#fc-flip-btn").click();
      host.querySelector("#fc-known-btn").click();
      assertEqual(host.querySelector(".flashcard-english").textContent, "two");

      // 50ms 뒤 빠른 더블탭 -> 무시되어 여전히 "two" 유지
      fakeNow += 50;
      host.querySelector("#fc-unknown-btn").click();
      assertEqual(host.querySelector(".flashcard-english").textContent, "two");

      // 250ms 경과 후 repeat 키 이벤트 -> 무시되어 여전히 "two" 유지
      fakeNow += 250;
      host.querySelector("#fc-flip-btn").click();
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", repeat: true })
      );
      assertEqual(host.querySelector(".flashcard-english").textContent, "two");

      // 정상 단일 키 이벤트 -> "three"로 이동
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", repeat: false })
      );
      assertEqual(
        host.querySelector(".flashcard-english").textContent,
        "three"
      );
    } finally {
      cleanup();
      host.remove();
    }
  });

  runner.test("quizView: 양방향(한→영 & 영→한), 초성 힌트, 유사 뜻 자가 인정 및 진도 반영", async () => {
    const host = createMountedTestHost();
    let cleanup = () => {};

    try {
      const items = [
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "brave",
          korean: "용감한",
        }),
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "calm",
          korean: "침착한",
        }),
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "achieve",
          korean: "성취하다; 이루다",
        }),
      ];
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: items.map((i) => i.id),
        isUnlocked: true,
      });

      const questions = [
        {
          itemId: items[0].id,
          direction: "ko_to_en",
          promptKorean: items[0].korean,
          expectedEnglish: items[0].english,
          itemType: items[0].itemType,
          phonetic: "",
          exampleEn: "",
          isCumulative: false,
        },
        {
          itemId: items[1].id,
          direction: "en_to_ko",
          promptKorean: items[1].korean,
          expectedEnglish: items[1].english,
          itemType: items[1].itemType,
          phonetic: "",
          exampleEn: "",
          isCumulative: false,
        },
        {
          itemId: items[2].id,
          direction: "en_to_ko",
          promptKorean: items[2].korean,
          expectedEnglish: items[2].english,
          itemType: items[2].itemType,
          phonetic: "",
          exampleEn: "",
          isCumulative: false,
        },
      ];

      let finishedPayload = null;
      cleanup = renderQuizView(
        host,
        {
          stage,
          mode: "first",
          questions,
          progressMap: new Map(),
          settings: createDefaultSettings({ firstQuizPassPercent: 60 }),
          speechService: createSilentSpeechService(),
        },
        {
          onQuizFinished: async (payload) => {
            finishedPayload = payload;
            return {
              accuracyPercent: 67,
              passed: true,
              needsCumulativeQuiz: false,
              shouldUnlockNextStage: true,
              updatedStage: { ...stage, isCleared: true, stars: 1 },
            };
          },
          onRetryQuiz: () => {},
          onStartCumulativeQuiz: () => {},
          onGoNextStage: () => {},
          onOpenFlashcard: () => {},
          onBackToMap: () => {},
          onSpeechWarning: () => {},
        }
      );

      // 1번 문항(한→영): 스펠링 힌트 & 빈 입력 차단 & 정답 제출
      host.querySelector("#quiz-spell-hint-btn").click();
      assertTrue(
        host.querySelector("#quiz-hint-area").textContent.startsWith("b _ _ v _")
      );
      host.querySelector("#quiz-submit-btn").click();
      assertTrue(host.querySelector("#quiz-next-btn") === null);

      host.querySelector("#quiz-answer-input").value = "BRAVE";
      host.querySelector("#quiz-submit-btn").click();
      const feedbackBox = host.querySelector(".quiz-feedback");
      assertTrue(feedbackBox.classList.contains("correct"));
      assertEqual(feedbackBox.getAttribute("aria-live"), "polite");
      const quizLive = host.querySelector("#quiz-aria-live");
      assertEqual(quizLive.getAttribute("aria-live"), "polite");
      assertTrue(quizLive.textContent.includes("정답입니다"));
      host.querySelector("#quiz-next-btn").click();

      // 2번 문항(영→한): 초성 힌트 확인 후 '모르겠음'(오답) -> 건너뛰기 시 자가 인정 버튼 미노출 확인
      assertEqual(host.querySelector(".quiz-korean").textContent, "calm");
      host.querySelector("#quiz-spell-hint-btn").click();
      assertEqual(
        host.querySelector("#quiz-hint-area").textContent,
        "ㅊ _ _ (3글자)"
      );
      host.querySelector("#quiz-skip-btn").click();
      assertTrue(
        host.querySelector(".quiz-feedback").classList.contains("wrong")
      );
      assertTrue(
        host.querySelector("#quiz-self-approve-btn") === null,
        "건너뛰기(모르겠음)에서는 유사 뜻 인정 버튼이 나오면 안 됨"
      );
      host.querySelector("#quiz-next-btn").click();

      // 3번 문항(영→한): 유사 표현("달성하다") 입력 -> 오답 표시 후 '유사 뜻으로 맞음 인정하기' 클릭
      assertEqual(host.querySelector(".quiz-korean").textContent, "achieve");
      host.querySelector("#quiz-answer-input").value = "달성하다";
      host.querySelector("#quiz-submit-btn").click();
      assertTrue(
        host.querySelector(".quiz-feedback").classList.contains("wrong")
      );
      const approveBtn = host.querySelector("#quiz-self-approve-btn");
      assertTrue(approveBtn !== null, "직접 입력 오답 시 자가 인정 버튼 노출");
      approveBtn.click();
      assertTrue(
        host.querySelector(".quiz-feedback").classList.contains("correct"),
        "자가 인정 후 정답 상태로 전환되어야 함"
      );
      host.querySelector("#quiz-next-btn").click();

      await flushAsync();
      assertTrue(finishedPayload !== null);
      assertEqual(finishedPayload.correctCount, 2);
      assertEqual(finishedPayload.totalCount, 3);
      assertEqual(finishedPayload.wrongQuestions.length, 1);
      assertEqual(finishedPayload.wrongQuestions[0].expectedEnglish, "calm");

      const braveProgress = finishedPayload.updatedProgressList.find(
        (p) => p.itemId === items[0].id
      );
      assertEqual(
        braveProgress.fsrsStability,
        1.2931,
        "힌트 사용 후 정답은 Hard 등급으로 반영되어야 함"
      );
      const achieveProgress = finishedPayload.updatedProgressList.find(
        (p) => p.itemId === items[2].id
      );
      assertEqual(
        achieveProgress.wrongCount,
        0,
        "유사 뜻 인정 시 wrongCount가 증가하지 않아야 함"
      );
      assertEqual(achieveProgress.correctCount, 1);
      assertEqual(
        achieveProgress.fsrsStability,
        1.2931,
        "유사 뜻 자가 인정은 Hard 등급으로 반영되어야 함"
      );
      assertEqual(achieveProgress.fsrsLapses, 0);
      assertTrue(
        host.querySelector("#result-next-stage-btn") !== null,
        "통과 시 다음 스테이지 버튼 표시"
      );
    } finally {
      cleanup();
      host.remove();
    }
  });

  runner.test("quizView: 도중 '← 그만두기' 시 이미 푼 문항의 오답 진도만 저장", async () => {
    const host = createMountedTestHost();
    let cleanup = () => {};

    try {
      const items = [
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "brave",
          korean: "용감한",
        }),
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "calm",
          korean: "침착한",
        }),
      ];
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: items.map((i) => i.id),
        isUnlocked: true,
      });
      const questions = items.map((item) => ({
        itemId: item.id,
        direction: "ko_to_en",
        promptKorean: item.korean,
        expectedEnglish: item.english,
        itemType: item.itemType,
        phonetic: "",
        exampleEn: "",
        isCumulative: false,
      }));

      /** @type {import("../src/models/types.js").WordProgress[]} */
      let savedPartial = [];
      cleanup = renderQuizView(
        host,
        {
          stage,
          mode: "first",
          questions,
          progressMap: new Map(),
          settings: createDefaultSettings(),
          speechService: createSilentSpeechService(),
        },
        {
          onQuizFinished: async () => {
            throw new Error("중간 이탈 시 onQuizFinished가 호출되면 안 됨");
          },
          onExitWithProgress: async (partialList) => {
            savedPartial = partialList;
          },
          onRetryQuiz: () => {},
          onStartCumulativeQuiz: () => {},
          onGoNextStage: () => {},
          onOpenFlashcard: () => {},
          onBackToMap: () => {},
          onSpeechWarning: () => {},
        }
      );

      // 1번 문항만 오답('모르겠음') 후 다음 문항에서 그만두기 클릭
      host.querySelector("#quiz-skip-btn").click();
      host.querySelector("#quiz-next-btn").click();
      host.querySelector("#quiz-exit-btn").click();
      await flushAsync();

      assertEqual(savedPartial.length, 1, "푼 1개 단어 진도만 저장되어야 함");
      assertEqual(savedPartial[0].itemId, items[0].id);
      assertEqual(savedPartial[0].wrongCount, 1);
    } finally {
      cleanup();
      host.remove();
    }
  });

  runner.test("quizView: 완료 저장 실패 시 재시도 버튼 노출 및 재시도 성공 복구", async () => {
    const host = createMountedTestHost();
    let cleanup = () => {};

    try {
      const item = createVocabularyItem({
        dayNumber: 1,
        itemType: "word",
        english: "brave",
        korean: "용감한",
      });
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: [item.id],
        isUnlocked: true,
      });
      const questions = [
        {
          itemId: item.id,
          direction: "ko_to_en",
          promptKorean: item.korean,
          expectedEnglish: item.english,
          itemType: item.itemType,
          phonetic: "",
          exampleEn: "",
          isCumulative: false,
        },
      ];

      let attempts = 0;
      cleanup = renderQuizView(
        host,
        {
          stage,
          mode: "first",
          questions,
          progressMap: new Map(),
          settings: createDefaultSettings(),
          speechService: createSilentSpeechService(),
        },
        {
          onQuizFinished: async () => {
            attempts += 1;
            if (attempts === 1) {
              throw new Error("일시적 트랜잭션 실패");
            }
            return {
              accuracyPercent: 100,
              passed: true,
              needsCumulativeQuiz: false,
              shouldUnlockNextStage: true,
              updatedStage: { ...stage, isCleared: true, stars: 3 },
            };
          },
          onRetryQuiz: () => {},
          onStartCumulativeQuiz: () => {},
          onGoNextStage: () => {},
          onOpenFlashcard: () => {},
          onBackToMap: () => {},
          onSpeechWarning: () => {},
        }
      );

      host.querySelector("#quiz-answer-input").value = "brave";
      host.querySelector("#quiz-submit-btn").click();
      host.querySelector("#quiz-next-btn").click();
      await flushAsync();

      const retryBtn = host.querySelector("#quiz-save-retry-btn");
      assertTrue(retryBtn !== null, "저장 실패 시 재시도 버튼이 표시되어야 함");
      assertTrue(
        host.querySelector("#quiz-save-error-banner").textContent.includes("일시적 트랜잭션 실패")
      );

      retryBtn.click();
      await flushAsync();
      assertEqual(attempts, 2);
      assertTrue(
        host.querySelector("#result-next-stage-btn") !== null,
        "재시도 성공 후 결과 화면이 렌더링되어야 함"
      );
    } finally {
      cleanup();
      host.remove();
    }
  });

  if (typeof fetch === "function" && typeof indexedDB !== "undefined") {
    runner.test("E2E 통합 흐름: 샘플 CSV → Stage1 클리어 → Stage2 해금 & 양방향 누적 퀴즈까지 연결", async () => {
      await deleteIndexedDb(UI_TEST_DB);
      const repo = new VocaRepository(UI_TEST_DB);

      const response = await fetch("../data/sample_vocab.csv");
      const buffer = await response.arrayBuffer();
      const report = importCsvBytes(buffer);
      await repo.importDeck(report.items, report.stages, {
        mode: "replace_all",
      });

      const settings = await repo.getSettings();
      assertEqual(settings.quizDirection, "mixed");

      const items = await repo.getAllVocabularyItems();
      const itemsById = new Map(items.map((item) => [item.id, item]));

      let stage1 = await repo.getStage(1);
      assertEqual(canStartFirstQuiz(stage1, settings).allowed, false);
      stage1 = { ...stage1, isFlashcardCompleted: true };
      assertEqual(canStartFirstQuiz(stage1, settings).allowed, true);

      const s1Outcome = evaluateFirstQuizOutcome(
        stage1,
        9,
        10,
        false,
        settings
      );
      assertEqual(s1Outcome.shouldUnlockNextStage, true);
      await repo.saveStageAndUnlockNext(
        s1Outcome.updatedStage,
        s1Outcome.shouldUnlockNextStage
      );

      let stage2 = await repo.getStage(2);
      assertEqual(stage2.isUnlocked, true);
      stage2 = { ...stage2, isFlashcardCompleted: true };

      const s2FirstOutcome = evaluateFirstQuizOutcome(
        stage2,
        8,
        10,
        true,
        settings
      );
      assertEqual(s2FirstOutcome.needsCumulativeQuiz, true);
      assertEqual(s2FirstOutcome.shouldUnlockNextStage, false);

      const stage1Pool = stage1.itemIds.map((id) => itemsById.get(id));
      const picked = pickCumulativeItems(
        stage1Pool,
        new Map(),
        settings.cumulativeQuestionCount,
        settings.wrongWeightMultiplier
      );
      const cumQuestions = buildQuizQuestions(
        picked,
        true,
        Math.random,
        settings.quizDirection
      );
      assertEqual(cumQuestions.length, 10);
      assertTrue(
        cumQuestions.some((q) => q.direction === "ko_to_en") &&
          cumQuestions.some((q) => q.direction === "en_to_ko"),
        "혼합 모드 누적 퀴즈에 한→영, 영→한 문제가 모두 포함되어야 함"
      );

      const s2CumOutcome = evaluateCumulativeQuizOutcome(
        s2FirstOutcome.updatedStage,
        9,
        10,
        settings
      );
      assertEqual(s2CumOutcome.shouldUnlockNextStage, true);
      await repo.saveStageAndUnlockNext(
        s2CumOutcome.updatedStage,
        s2CumOutcome.shouldUnlockNextStage
      );

      const stage3 = await repo.getStage(3);
      assertEqual(stage3.isUnlocked, true);
      repo.close();
    });
  }
  runner.test("flashcardView: 완료 저장 실패 시 오류/재시도 노출, 성공 시에만 완료 전환", async () => {
    const host = createMountedTestHost();
    let cleanup = () => {};
    const unhandled = [];
    const onUnhandled = (event) => {
      unhandled.push(event.reason);
      event.preventDefault();
    };
    window.addEventListener("unhandledrejection", onUnhandled);

    try {
      const item = createVocabularyItem({
        dayNumber: 1,
        itemType: "word",
        english: "alpha",
        korean: "알파",
      });
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: [item.id],
        isUnlocked: true,
      });

      let completeAttempts = 0;
      let completed = false;
      cleanup = renderFlashcardView(
        host,
        {
          stage,
          items: [item],
          settings: createDefaultSettings(),
          speechService: createSilentSpeechService(),
          decisionCooldownMs: 0,
        },
        {
          onComplete: async () => {
            completeAttempts += 1;
            if (completeAttempts === 1) {
              throw new Error("완료 저장 실패");
            }
            completed = true;
          },
          onStartQuizAfterComplete: () => {},
          onBackToMap: () => {},
          onSpeechWarning: () => {},
        }
      );

      host.querySelector("#fc-flip-btn").click();
      host.querySelector("#fc-known-btn").click();
      await new Promise((resolve) => setTimeout(resolve, 20));

      const errorBox = host.querySelector("#flashcard-save-error");
      assertTrue(errorBox !== null && !errorBox.hidden, "오류 배너 표시");
      assertTrue(errorBox.textContent.includes("완료 저장 실패"));
      assertEqual(completeAttempts, 1);
      assertEqual(completed, false);
      assertTrue(
        host.querySelector("#fc-start-quiz-btn") === null,
        "저장 성공 전에는 완료 화면으로 전환되면 안 됨"
      );
      const retryBtn = host.querySelector("#flashcard-save-retry-btn");
      assertTrue(retryBtn !== null, "저장 다시 시도 버튼 제공");

      retryBtn.click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assertEqual(completeAttempts, 2);
      assertEqual(completed, true);
      assertTrue(host.querySelector("#fc-start-quiz-btn") !== null);
      assertEqual(errorBox.hidden, true);
      assertEqual(unhandled.length, 0, "unhandled rejection 없음");
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
      cleanup();
      host.remove();
    }
  });

  runner.test("flashcardView: 단건 진도 저장 실패 시 카드 유지·오류 표시 후 재시도로 진행", async () => {
    const host = createMountedTestHost();
    let cleanup = () => {};
    const unhandled = [];
    const onUnhandled = (event) => {
      unhandled.push(event.reason);
      event.preventDefault();
    };
    window.addEventListener("unhandledrejection", onUnhandled);

    try {
      const items = [
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "alpha",
          korean: "알파",
        }),
        createVocabularyItem({
          dayNumber: 1,
          itemType: "word",
          english: "beta",
          korean: "베타",
        }),
      ];
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: items.map((item) => item.id),
        isUnlocked: true,
      });

      let recordedAttempts = 0;
      cleanup = renderFlashcardView(
        host,
        {
          stage,
          items,
          settings: createDefaultSettings(),
          speechService: createSilentSpeechService(),
          decisionCooldownMs: 0,
        },
        {
          onRecordProgress: async (batch) => {
            recordedAttempts += 1;
            if (recordedAttempts === 1) {
              throw new Error("진도 저장 실패");
            }
            return batch;
          },
          onComplete: async () => {},
          onStartQuizAfterComplete: () => {},
          onBackToMap: () => {},
          onSpeechWarning: () => {},
        }
      );

      host.querySelector("#fc-flip-btn").click();
      host.querySelector("#fc-known-btn").click();
      await new Promise((resolve) => setTimeout(resolve, 20));

      assertEqual(recordedAttempts, 1);
      assertEqual(
        host.querySelector(".flashcard-english").textContent,
        "alpha",
        "저장 실패 시 현재 카드 유지"
      );
      const errorBox = host.querySelector("#flashcard-save-error");
      assertTrue(errorBox !== null && !errorBox.hidden);
      assertTrue(errorBox.textContent.includes("진도 저장 실패"));

      host.querySelector("#flashcard-save-retry-btn").click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assertEqual(recordedAttempts, 2);
      assertEqual(
        host.querySelector(".flashcard-english").textContent,
        "beta",
        "재시도 성공 후 다음 카드로 진행"
      );
      assertEqual(errorBox.hidden, true);
      assertEqual(unhandled.length, 0, "unhandled rejection 없음");
    } finally {
      window.removeEventListener("unhandledrejection", onUnhandled);
      cleanup();
      host.remove();
    }
  });

  runner.test("flashcardView: 버튼 포커스 중 Space 키 기본 동작을 가로채지 않음", () => {
    const host = createMountedTestHost();
    let cleanup = () => {};
    try {
      const item = createVocabularyItem({
        dayNumber: 1,
        itemType: "word",
        english: "alpha",
        korean: "알파",
      });
      const stage = createStageRecord({
        stageNumber: 1,
        dayNumber: 1,
        stageIndexInDay: 1,
        itemIds: [item.id],
        isUnlocked: true,
      });
      cleanup = renderFlashcardView(
        host,
        {
          stage,
          items: [item],
          settings: createDefaultSettings(),
          speechService: createSilentSpeechService(),
          decisionCooldownMs: 0,
        },
        {
          onComplete: async () => {},
          onStartQuizAfterComplete: () => {},
          onBackToMap: () => {},
          onSpeechWarning: () => {},
        }
      );

      const flipBtn = host.querySelector("#fc-flip-btn");
      flipBtn.focus();
      const buttonSpace = new KeyboardEvent("keydown", {
        code: "Space",
        key: " ",
        bubbles: true,
        cancelable: true,
      });
      flipBtn.dispatchEvent(buttonSpace);
      assertEqual(buttonSpace.defaultPrevented, false);
      assertEqual(
        host.querySelector(".flashcard-card").classList.contains("flipped"),
        false,
        "버튼에 포커스가 있으면 Space로 카드가 뒤집히지 않아야 함"
      );

      const windowSpace = new KeyboardEvent("keydown", {
        code: "Space",
        key: " ",
        bubbles: true,
        cancelable: true,
      });
      window.dispatchEvent(windowSpace);
      assertEqual(
        host.querySelector(".flashcard-card").classList.contains("flipped"),
        true,
        "일반 포커스에서는 Space로 카드가 뒤집혀야 함"
      );
    } finally {
      cleanup();
      host.remove();
    }
  });

}

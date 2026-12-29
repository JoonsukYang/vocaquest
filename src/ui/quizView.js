import {
  applyAnswerToProgress,
  buildKoreanTypingHint,
  buildTypingHint,
  gradeKoreanAnswer,
  gradeTypingAnswer,
  resolveCumulativeAllowedWrongCount,
} from "../core/stageEngine.js";

/**
 * 1차 또는 누적 양방향 타이핑 퀴즈 화면 및 결과 화면을 렌더링합니다.
 * 중단("← 그만두기") 시에도 이미 푼 문항의 정오답 진도는 저장해 오답 가중치에 반영합니다.
 * @param {HTMLElement} container - 렌더링 대상 컨테이너
 * @param {Object} params - 퀴즈 파라미터
 * @param {import("../models/types.js").StageRecord} params.stage - 현재 스테이지
 * @param {"first" | "cumulative"} params.mode - 퀴즈 유형
 * @param {import("../models/types.js").QuizQuestion[]} params.questions - 출제 문항 목록
 * @param {Map<string, import("../models/types.js").WordProgress>} params.progressMap - 현재 진도 Map
 * @param {import("../models/types.js").AppSettings} params.settings - 앱 설정
 * @param {import("../core/speechService.js").SpeechService} params.speechService - TTS 서비스
 * @param {Object} handlers - 액션 콜백
 * @param {(payload: {
 *   correctCount: number,
 *   totalCount: number,
 *   updatedProgressList: import("../models/types.js").WordProgress[],
 *   wrongQuestions: import("../models/types.js").QuizQuestion[]
 * }) => Promise<{
 *   accuracyPercent: number,
 *   passed: boolean,
 *   needsCumulativeQuiz: boolean,
 *   shouldUnlockNextStage: boolean,
 *   updatedStage: import("../models/types.js").StageRecord
 * }>} handlers.onQuizFinished - 퀴즈 완료 시 DB 저장 및 결과 판정 콜백
 * @param {(partialProgressList: import("../models/types.js").WordProgress[]) => Promise<void>} [handlers.onExitWithProgress] - 퀴즈 도중 이탈 시 푼 진도 저장 및 복귀 콜백
 * @param {() => void} handlers.onRetryQuiz - 같은 퀴즈 다시 도전 콜백
 * @param {() => void} handlers.onStartCumulativeQuiz - 누적 퀴즈로 이동 콜백
 * @param {(stageNumber: number) => void} handlers.onGoNextStage - 다음 스테이지 이동 콜백
 * @param {() => void} handlers.onOpenFlashcard - 플래시카드 복습 이동 콜백
 * @param {() => void} handlers.onBackToMap - 스테이지 맵 복귀 콜백
 * @param {(message: string) => void} handlers.onSpeechWarning - TTS 경고 콜백
 * @returns {() => void} 뷰 정리 함수
 */
export function renderQuizView(container, params, handlers) {
  if (!(container instanceof HTMLElement)) {
    throw new TypeError("container는 HTMLElement여야 합니다.");
  }

  const { stage, mode, questions, progressMap, settings, speechService } =
    params;

  if (!Array.isArray(questions) || questions.length === 0) {
    throw new RangeError("출제할 퀴즈 문항이 없습니다.");
  }

  const cumulativeAllowedWrongCount =
    mode === "cumulative"
      ? resolveCumulativeAllowedWrongCount(settings, questions.length)
      : 0;
  const passThresholdLabel =
    mode === "first"
      ? `${settings.firstQuizPassPercent}%`
      : `틀려도 되는 문제 ${cumulativeAllowedWrongCount}개`;
  const modeTitle = mode === "first" ? "1차 퀴즈" : "누적 복습 퀴즈";

  /** @type {Map<string, import("../models/types.js").WordProgress>} */
  const workingProgress = new Map();
  for (const [id, prog] of progressMap.entries()) {
    workingProgress.set(id, { ...prog });
  }

  /** @type {Set<string>} */
  const answeredItemIds = new Set();
  let currentIndex = 0;
  let correctCount = 0;
  let selfApprovedCount = 0;
  let hintLevel = 0;
  // 이번 퀴즈에서 "유사 뜻 인정"을 사용할 수 있는 남은 횟수 (히든 메뉴 설정, 기본 2회)
  const selfApproveRemaining =
    Number.isInteger(settings.selfApproveLimitPerQuiz) &&
    settings.selfApproveLimitPerQuiz > 0
      ? settings.selfApproveLimitPerQuiz
      : 0;
  let selfApproveUsedCount = 0;
  /** @type {import("../models/types.js").QuizQuestion[]} */
  const wrongQuestions = [];
  let isDisposed = false;

  /**
   * 이번 퀴즈에서 실제로 풀었던 단어들의 최신 진도 목록을 반환합니다.
   * @returns {import("../models/types.js").WordProgress[]} 진도 배열
   */
  function getAnsweredProgressList() {
    /** @type {import("../models/types.js").WordProgress[]} */
    const list = [];
    for (const id of answeredItemIds) {
      const prog = workingProgress.get(id);
      if (prog) {
        list.push(prog);
      }
    }
    return list;
  }

  /**
   * TTS 발음을 재생합니다.
   * @param {string} text - 영어 텍스트
   * @returns {void}
   */
  function playAudio(text) {
    const res = speechService.speak(text, {
      rate: settings.ttsRate,
      onError: (msg) => handlers.onSpeechWarning(msg),
    });
    if (!res.ok && res.status !== "UNSUPPORTED" && res.message) {
      handlers.onSpeechWarning(res.message);
    }
  }

  /**
   * 현재 문항을 렌더링합니다.
   * @returns {void}
   */
  function renderQuestion() {
    if (isDisposed) {
      return;
    }

    const question = questions[currentIndex];
    const isEnToKo = question.direction === "en_to_ko";
    hintLevel = 0;

    container.innerHTML = "";

    const card = document.createElement("section");
    card.className = "card quiz-container";

    // 상단 바
    const topbar = document.createElement("div");
    topbar.className = "view-topbar";

    const exitBtn = document.createElement("button");
    exitBtn.type = "button";
    exitBtn.id = "quiz-exit-btn";
    exitBtn.className = "btn btn-secondary";
    exitBtn.textContent = "← 그만두기";
    exitBtn.addEventListener("click", async () => {
      exitBtn.disabled = true;
      speechService.stop();
      try {
        const partialList = getAnsweredProgressList();
        if (
          partialList.length > 0 &&
          typeof handlers.onExitWithProgress === "function"
        ) {
          await handlers.onExitWithProgress(partialList);
        } else {
          handlers.onBackToMap();
        }
      } catch (error) {
        console.error("[Quiz Exit Save Error]", error);
        exitBtn.disabled = false;
        handlers.onSpeechWarning(
          `진행 기록 저장 중 오류가 발생했습니다: ${error.message}`
        );
      }
    });

    const headerTitle = document.createElement("strong");
    headerTitle.textContent = `Stage ${stage.stageNumber} · ${modeTitle}`;

    const counterEl = document.createElement("span");
    counterEl.className = "status-pill";
    counterEl.textContent = `${currentIndex + 1} / ${questions.length} (통과 기준 ${passThresholdLabel})`;

    topbar.append(exitBtn, headerTitle, counterEl);

    // 진행 막대
    const track = document.createElement("div");
    track.className = "progress-track";
    const fill = document.createElement("div");
    fill.className = "progress-fill";
    fill.style.width = `${Math.round((currentIndex / questions.length) * 100)}%`;
    track.appendChild(fill);

    // 문제 제시 박스
    const promptBox = document.createElement("div");
    promptBox.className = "quiz-prompt-box";

    const badgeRow = document.createElement("div");
    badgeRow.style.display = "flex";
    badgeRow.style.flexWrap = "wrap";
    badgeRow.style.justifyContent = "center";
    badgeRow.style.gap = "8px";

    const directionBadge = document.createElement("span");
    directionBadge.className = "badge badge-active";
    directionBadge.textContent = isEnToKo
      ? "영어 → 한글 뜻"
      : "한글 → 영어 스펠링";
    badgeRow.appendChild(directionBadge);

    const typeBadge = document.createElement("span");
    typeBadge.className =
      question.itemType === "idiom" ? "badge badge-idiom" : "badge badge-word";
    typeBadge.textContent = question.itemType === "idiom" ? "관용구" : "단어";
    badgeRow.appendChild(typeBadge);

    if (question.isCumulative) {
      const cumBadge = document.createElement("span");
      cumBadge.className = "badge badge-cleared";
      cumBadge.textContent = "이전 스테이지 누적";
      badgeRow.appendChild(cumBadge);
    }

    const promptHeading = document.createElement("h2");
    promptHeading.className = "quiz-korean";
    promptHeading.textContent = isEnToKo
      ? question.expectedEnglish
      : question.promptKorean;

    promptBox.append(badgeRow, promptHeading);

    if (isEnToKo && question.phonetic) {
      const phoneticEl = document.createElement("div");
      phoneticEl.className = "flashcard-phonetic";
      phoneticEl.textContent = question.phonetic;
      promptBox.appendChild(phoneticEl);
    }

    const hintArea = document.createElement("div");
    hintArea.id = "quiz-hint-area";
    hintArea.className = "quiz-hint-text";
    hintArea.hidden = true;

    const helperRow = document.createElement("div");
    helperRow.className = "quiz-button-row";

    const speakHintBtn = document.createElement("button");
    speakHintBtn.type = "button";
    speakHintBtn.id = "quiz-speak-btn";
    speakHintBtn.className = "btn btn-secondary";
    speakHintBtn.textContent = "🔊 발음 듣기";
    // 한글 뜻 → 영어 스펠링 문제에서는 영어 발음이 곧 정답 힌트가 되므로 비활성화합니다.
    speakHintBtn.disabled = !isEnToKo;
    speakHintBtn.title = isEnToKo
      ? "영어 단어 발음을 들려줍니다"
      : "영어 단어를 맞히는 문제에서는 발음이 정답 힌트가 되어 사용할 수 없습니다";
    speakHintBtn.addEventListener("click", () => {
      playAudio(question.expectedEnglish);
    });

    const spellHintBtn = document.createElement("button");
    spellHintBtn.type = "button";
    spellHintBtn.id = "quiz-spell-hint-btn";
    spellHintBtn.className = "btn btn-secondary";
    spellHintBtn.textContent = isEnToKo ? "💡 초성 힌트" : "💡 글자 힌트";
    spellHintBtn.addEventListener("click", () => {
      // 힌트는 1단계(초성/첫 글자)만 제공합니다. (절반 힌트 단계 제거)
      hintLevel = 1;
      hintArea.textContent = isEnToKo
        ? buildKoreanTypingHint(question.promptKorean, hintLevel)
        : buildTypingHint(question.expectedEnglish, hintLevel);
      hintArea.hidden = false;
      spellHintBtn.textContent = "💡 힌트 표시됨";
      spellHintBtn.disabled = true;
      inputEl.focus();
    });

    helperRow.append(speakHintBtn, spellHintBtn);
    promptBox.append(hintArea, helperRow);

    // 입력 폼 & 피드백 컨테이너
    const interactionHost = document.createElement("div");
    const gradeLiveRegion = document.createElement("div");
    gradeLiveRegion.id = "quiz-aria-live";
    gradeLiveRegion.className = "sr-only";
    gradeLiveRegion.setAttribute("role", "status");
    gradeLiveRegion.setAttribute("aria-live", "polite");
    gradeLiveRegion.setAttribute("aria-atomic", "true");

    const form = document.createElement("form");
    form.className = "quiz-form";
    form.noValidate = true;

    const inputEl = document.createElement("input");
    inputEl.type = "text";
    inputEl.id = "quiz-answer-input";
    inputEl.className = "quiz-input";
    inputEl.name = "quiz-answer";
    inputEl.setAttribute(
      "aria-label",
      isEnToKo ? "정답: 한국어 뜻 입력" : "정답: 영어 단어 입력"
    );
    inputEl.placeholder = isEnToKo
      ? "한국어 뜻을 입력하세요"
      : question.itemType === "idiom"
        ? "영어 관용구를 입력하세요 (예: give up)"
        : "영단어를 입력하세요";
    inputEl.autocomplete = "off";
    inputEl.setAttribute("autocapitalize", "none");
    inputEl.setAttribute("autocorrect", "off");
    inputEl.spellcheck = false;

    const inlineNotice = document.createElement("div");
    inlineNotice.className = "shortcut-hint";
    inlineNotice.style.color = "var(--danger-text)";
    inlineNotice.style.textAlign = "left";
    inlineNotice.hidden = true;

    const btnRow = document.createElement("div");
    btnRow.className = "quiz-button-row";

    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.id = "quiz-submit-btn";
    submitBtn.className = "btn btn-primary";
    submitBtn.style.flex = "1";
    submitBtn.textContent = "정답 확인 (Enter)";

    const skipBtn = document.createElement("button");
    skipBtn.type = "button";
    skipBtn.id = "quiz-skip-btn";
    skipBtn.className = "btn btn-secondary";
    skipBtn.textContent = "모르겠음";

    btnRow.append(submitBtn, skipBtn);
    form.append(inputEl, inlineNotice, btnRow);
    interactionHost.appendChild(form);

    /**
     * 답안 채점 후 즉시 피드백 화면을 표시합니다.
     * @param {string} rawInput - 입력 문자열
     * @param {boolean} isSkip - 건너뛰기 여부
     * @returns {void}
     */
    function submitAnswer(rawInput, isSkip) {
      const grade = isEnToKo
        ? gradeKoreanAnswer(rawInput, question.promptKorean)
        : gradeTypingAnswer(rawInput, question.expectedEnglish);

      if (!isSkip && grade.isBlank) {
        inlineNotice.textContent = isEnToKo
          ? "한국어 뜻을 입력하거나 '모르겠음' 버튼을 눌러 주세요."
          : "단어를 입력하거나 '모르겠음' 버튼을 눌러 주세요.";
        inlineNotice.hidden = false;
        inputEl.focus();
        return;
      }

      const isCorrect = !isSkip && grade.isCorrect;
      const progressBeforeQuestion = workingProgress.get(question.itemId)
        ? { ...workingProgress.get(question.itemId) }
        : null;

      if (isCorrect) {
        correctCount += 1;
      } else {
        wrongQuestions.push(question);
      }

      answeredItemIds.add(question.itemId);
      const updated = applyAnswerToProgress(
        progressBeforeQuestion,
        question.itemId,
        isCorrect,
        undefined,
        settings,
        { usedHint: hintLevel > 0, selfApproved: false }
      );
      workingProgress.set(question.itemId, updated);

      // 정답일 때는 예문을, 오답/건너뛰기일 때는 단어 발음을 들려줍니다.
      if (isCorrect && question.exampleEn) {
        playAudio(question.exampleEn);
      } else {
        playAudio(question.expectedEnglish);
      }
      renderFeedback(
        isCorrect,
        isSkip,
        isSkip ? "(건너뜀)" : rawInput.trim(),
        progressBeforeQuestion
      );
    }

    /**
     * 정오답 피드백 및 다음 문제 버튼을 렌더링합니다.
     * 영어→한글 오답 시 유사어 자가 인정 버튼을 제공합니다.
     * @param {boolean} isCorrect - 정답 여부
     * @param {boolean} isSkip - 건너뛰기 여부
     * @param {string} submittedText - 학생이 입력한 문자열
     * @param {import("../models/types.js").WordProgress | null} progressBeforeQuestion - 채점 전 진도 스냅샷
     * @returns {void}
     */
    function renderFeedback(
      isCorrect,
      isSkip,
      submittedText,
      progressBeforeQuestion
    ) {
      interactionHost.innerHTML = "";

      const box = document.createElement("div");
      box.className = `quiz-feedback ${isCorrect ? "correct" : "wrong"}`;
      box.setAttribute("role", "status");
      box.setAttribute("aria-live", "polite");

      const statusTitle = document.createElement("strong");
      statusTitle.textContent = isCorrect
        ? "정답입니다! 🎉"
        : "아쉬워요! 다시 한번 확인해 보세요.";

      const answerLine = document.createElement("div");
      answerLine.textContent = isEnToKo
        ? `정답 뜻: ${question.promptKorean} (${question.expectedEnglish})`
        : `정답: ${question.expectedEnglish} — ${question.promptKorean}${
            question.phonetic ? ` ${question.phonetic}` : ""
          }`;

      box.append(statusTitle, answerLine);
      gradeLiveRegion.textContent = `${statusTitle.textContent} ${answerLine.textContent}`;

      if (!isCorrect && submittedText) {
        const userLine = document.createElement("div");
        userLine.className = "quiz-feedback-userline";
        userLine.textContent = `내 입력: ${submittedText}`;
        box.appendChild(userLine);
      }

      if (question.exampleEn) {
        const exampleLine = document.createElement("div");
        exampleLine.className = "quiz-feedback-example";
        exampleLine.textContent = `예문: ${question.exampleEn}`;
        box.appendChild(exampleLine);
      }

      if (
        !isCorrect &&
        !isSkip &&
        isEnToKo &&
        selfApproveRemaining - selfApproveUsedCount > 0
      ) {
        const overrideBtn = document.createElement("button");
        overrideBtn.type = "button";
        overrideBtn.id = "quiz-self-approve-btn";
        overrideBtn.className = "btn btn-secondary";
        overrideBtn.textContent = `유사 뜻으로 맞음 인정하기 (남은 ${
          selfApproveRemaining - selfApproveUsedCount
        }회)`;
        overrideBtn.addEventListener("click", () => {
          selfApproveUsedCount += 1;
          correctCount += 1;
          selfApprovedCount += 1;
          const wrongIdx = wrongQuestions.lastIndexOf(question);
          if (wrongIdx !== -1) {
            wrongQuestions.splice(wrongIdx, 1);
          }
          const correctedProgress = applyAnswerToProgress(
            progressBeforeQuestion,
            question.itemId,
            true,
            undefined,
            settings,
            { usedHint: hintLevel > 0, selfApproved: true }
          );
          workingProgress.set(question.itemId, correctedProgress);

          box.className = "quiz-feedback correct";
          statusTitle.textContent = "유사 뜻으로 정답 인정되었습니다 ✓";
          gradeLiveRegion.textContent = `${statusTitle.textContent} ${answerLine.textContent}`;
          // 인정 = 정답 처리이므로 정답과 동일하게 예문을 들려줍니다.
          if (question.exampleEn) {
            playAudio(question.exampleEn);
          }
          overrideBtn.remove();
          nextBtn.focus();
        });
        box.appendChild(overrideBtn);
      }

      const nextBtn = document.createElement("button");
      nextBtn.type = "button";
      nextBtn.id = "quiz-next-btn";
      nextBtn.className = "btn btn-primary";
      const isLast = currentIndex === questions.length - 1;
      nextBtn.textContent = isLast ? "결과 확인하기 →" : "다음 문제 →";

      nextBtn.addEventListener("click", async () => {
        nextBtn.disabled = true;
        if (!isLast) {
          currentIndex += 1;
          renderQuestion();
        } else {
          await finishQuiz();
        }
      });

      box.appendChild(nextBtn);
      interactionHost.appendChild(box);

      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => nextBtn.focus());
      } else {
        nextBtn.focus();
      }
    }

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      submitAnswer(inputEl.value, false);
    });

    skipBtn.addEventListener("click", () => {
      submitAnswer("", true);
    });

    card.append(topbar, track, promptBox, interactionHost, gradeLiveRegion);
    container.appendChild(card);

    if (isEnToKo) {
      playAudio(question.expectedEnglish);
    }
    inputEl.focus();
  }

  /**
   * 퀴즈 종료 후 진도와 스테이지 결과를 저장하고 결과 요약 화면을 렌더링합니다.
   * 저장 실패 시 점수와 진도를 유지한 채 재시도 버튼을 표시합니다.
   * @returns {Promise<void>}
   */
  async function finishQuiz() {
    let outcome;
    try {
      outcome = await handlers.onQuizFinished({
        correctCount,
        totalCount: questions.length,
        updatedProgressList: getAnsweredProgressList(),
        wrongQuestions,
      });
    } catch (error) {
      console.error("[Quiz Finish Save Error]", error);
      if (isDisposed) {
        return;
      }
      renderSaveErrorScreen(error);
      return;
    }

    if (isDisposed) {
      return;
    }

    container.innerHTML = "";

    const resultCard = document.createElement("section");
    resultCard.className = "card quiz-container";

    const header = document.createElement("h2");
    header.style.margin = "0";
    header.textContent = outcome.passed
      ? `${modeTitle} 통과! 🎉`
      : `${modeTitle} 통과 실패 💪`;

    const scoreSummary = document.createElement("p");
    scoreSummary.style.margin = "0";
    scoreSummary.style.fontSize = "17px";
    scoreSummary.style.fontWeight = "700";
    const selfNote =
      selfApprovedCount > 0 ? ` (유사 뜻 인정 ${selfApprovedCount}건 포함)` : "";
    scoreSummary.textContent = `점수: ${correctCount} / ${questions.length} (${outcome.accuracyPercent}%) · 통과 기준 ${passThresholdLabel}${selfNote}`;

    resultCard.append(header, scoreSummary);

    if (outcome.passed && outcome.shouldUnlockNextStage) {
      const unlockMsg = document.createElement("div");
      unlockMsg.className = "toast-banner";
      unlockMsg.textContent = `Stage ${stage.stageNumber} 클리어! (★ ${outcome.updatedStage.stars}개) 다음 스테이지가 해금되었습니다!`;
      resultCard.appendChild(unlockMsg);
    } else if (outcome.passed && outcome.needsCumulativeQuiz) {
      const cumMsg = document.createElement("div");
      cumMsg.className = "toast-banner";
      cumMsg.textContent = `1차 퀴즈를 통과했습니다! 이제 지금까지 클리어한 단어를 섞은 누적 퀴즈를 통과하면 스테이지가 클리어됩니다.`;
      resultCard.appendChild(cumMsg);
    } else if (!outcome.passed) {
      const failMsg = document.createElement("div");
      failMsg.className = "error-banner";
      failMsg.textContent = `통과 기준(${passThresholdLabel})을 충족하지 못했습니다. 틀린 단어를 확인하고 다시 도전해 보세요.`;
      resultCard.appendChild(failMsg);
    }

    if (wrongQuestions.length > 0) {
      const wrongTitle = document.createElement("h3");
      wrongTitle.style.margin = "8px 0 0";
      wrongTitle.style.fontSize = "15px";
      wrongTitle.textContent = `틀린 단어 복습 (${wrongQuestions.length}개)`;
      resultCard.appendChild(wrongTitle);

      const list = document.createElement("ul");
      list.className = "wrong-review-list";

      for (const wq of wrongQuestions) {
        const li = document.createElement("li");
        li.className = "wrong-review-item";

        const textWrap = document.createElement("div");
        const enStrong = document.createElement("strong");
        enStrong.textContent = wq.expectedEnglish;
        const koSpan = document.createElement("span");
        koSpan.textContent = ` — ${wq.promptKorean}`;
        textWrap.append(enStrong, koSpan);

        const listenBtn = document.createElement("button");
        listenBtn.type = "button";
        listenBtn.className = "btn btn-secondary";
        listenBtn.textContent = "🔊";
        listenBtn.setAttribute(
          "aria-label",
          `${wq.expectedEnglish} 발음 듣기`
        );
        listenBtn.addEventListener("click", () => playAudio(wq.expectedEnglish));

        li.append(textWrap, listenBtn);
        list.appendChild(li);
      }

      resultCard.appendChild(list);
    }

    const actions = document.createElement("div");
    actions.className = "quiz-button-row";

    if (outcome.passed && outcome.needsCumulativeQuiz) {
      const goCumBtn = document.createElement("button");
      goCumBtn.type = "button";
      goCumBtn.id = "result-start-cumulative-btn";
      goCumBtn.className = "btn btn-success";
      goCumBtn.textContent = `누적 퀴즈 도전하기 (${settings.cumulativeQuestionCount}문제) →`;
      goCumBtn.addEventListener("click", () => handlers.onStartCumulativeQuiz());
      actions.appendChild(goCumBtn);
    } else if (outcome.passed && outcome.shouldUnlockNextStage) {
      const nextStageBtn = document.createElement("button");
      nextStageBtn.type = "button";
      nextStageBtn.id = "result-next-stage-btn";
      nextStageBtn.className = "btn btn-primary";
      nextStageBtn.textContent = `Stage ${stage.stageNumber + 1} 도전하기 →`;
      nextStageBtn.addEventListener("click", () =>
        handlers.onGoNextStage(stage.stageNumber + 1)
      );
      actions.appendChild(nextStageBtn);
    } else {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.id = "result-retry-btn";
      retryBtn.className = "btn btn-primary";
      retryBtn.textContent = "다시 도전하기";
      retryBtn.addEventListener("click", () => handlers.onRetryQuiz());
      actions.appendChild(retryBtn);

      const fcBtn = document.createElement("button");
      fcBtn.type = "button";
      fcBtn.className = "btn btn-secondary";
      fcBtn.textContent = "플래시카드 다시 보기";
      fcBtn.addEventListener("click", () => handlers.onOpenFlashcard());
      actions.appendChild(fcBtn);
    }

    const mapBtn = document.createElement("button");
    mapBtn.type = "button";
    mapBtn.id = "result-map-btn";
    mapBtn.className = "btn btn-secondary";
    mapBtn.textContent = "스테이지 맵으로";
    mapBtn.addEventListener("click", () => handlers.onBackToMap());
    actions.appendChild(mapBtn);

    resultCard.appendChild(actions);
    container.appendChild(resultCard);
  }

  /**
   * 퀴즈 완료 저장 실패 시 재시도 버튼을 포함한 오류 화면을 렌더링합니다.
   * @param {Error} error - 저장 실패 예외
   * @returns {void}
   */
  function renderSaveErrorScreen(error) {
    container.innerHTML = "";

    const errorCard = document.createElement("section");
    errorCard.className = "card quiz-container";

    const header = document.createElement("h2");
    header.style.margin = "0";
    header.textContent = `${modeTitle} 결과 저장 실패`;

    const errorBanner = document.createElement("div");
    errorBanner.id = "quiz-save-error-banner";
    errorBanner.className = "error-banner";
    errorBanner.setAttribute("role", "alert");
    errorBanner.textContent = `학습 진도와 스테이지 상태를 저장하지 못했습니다: ${error?.message ?? "알 수 없는 오류"}`;

    const hint = document.createElement("p");
    hint.style.margin = "0";
    hint.style.fontSize = "14px";
    hint.style.color = "var(--text-secondary)";
    hint.textContent = `이번 퀴즈 점수(${correctCount} / ${questions.length})는 화면에 유지되고 있습니다. 아래 버튼으로 저장을 다시 시도해 주세요.`;

    const actions = document.createElement("div");
    actions.className = "quiz-button-row";

    const retrySaveBtn = document.createElement("button");
    retrySaveBtn.type = "button";
    retrySaveBtn.id = "quiz-save-retry-btn";
    retrySaveBtn.className = "btn btn-primary";
    retrySaveBtn.textContent = "저장 다시 시도";
    retrySaveBtn.addEventListener("click", async () => {
      retrySaveBtn.disabled = true;
      await finishQuiz();
    });

    const mapBtn = document.createElement("button");
    mapBtn.type = "button";
    mapBtn.id = "quiz-save-map-btn";
    mapBtn.className = "btn btn-secondary";
    mapBtn.textContent = "스테이지 맵으로";
    mapBtn.addEventListener("click", () => handlers.onBackToMap());

    actions.append(retrySaveBtn, mapBtn);
    errorCard.append(header, errorBanner, hint, actions);
    container.appendChild(errorCard);
  }

  renderQuestion();

  return () => {
    isDisposed = true;
    speechService.stop();
  };
}


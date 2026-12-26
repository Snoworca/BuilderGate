// FR-DEC-022 AC-6: the texts BuilderGate itself puts into Telegram, in the frame languages of the result text.
import type { DecisionTerminalLang } from '../decisionTerminalText.js';

export interface TelegramDecisionText {
  meta: (id: string, items: number, asker: string) => string;
  background: string;
  references: string;
  seeWindowHtml: string;
  seeWindowMermaid: string;
  shortened: string;
  pros: string;
  cons: string;
  reason: string;
  chooseUpTo: (min: number, max: number | null) => string;
  ownAnswer: string;
  textAnswer: string;
  deferred: string;
  deferredShort: string;
  ownShort: string;
  noAnswer: string;
  write: string;
  askMore: string;
  fillRest: string;
  submit: string;
  submitLeft: (left: number) => string;
  chosen: (no: number, answer: string, answered: number, total: number) => string;
  /** Item numbers with how many explanations each has. */
  explained: (items: ReadonlyArray<readonly [number, number]>) => string;
  explaining: (itemNos: readonly number[]) => string;
  askingFailed: (itemNos: readonly number[]) => string;
  revisedTo: (version: number) => string;
  defaultQuestion: string;
  questionDelivered: string;
  /** Typed, but its Enter was not pressed. */
  questionEnterLeft: string;
  questionSending: string;
  questionFailed: string;
  hold: Readonly<Record<string, string>>;
  answeredIn: Readonly<Record<'telegram' | 'web', string>>;
  delivered: string;
  /** Typed, but its Enter was not pressed. */
  enterLeft: string;
  delivering: string;
  recorded: string;
  failed: (reason: string) => string;
  failure: Readonly<Record<string, string>>;
  cancelled: string;
  dismissed: string;
  superseded: (by: string | null) => string;
  promptQuestion: (id: string, no: number, title: string) => string;
  promptAnswer: (id: string, no: number, title: string) => string;
  promptQuestionHint: string;
  promptAnswerHint: string;
  explanationArrived: (id: string, no: number, title: string) => string;
  answeredItems: (answered: number, total: number) => string;
  pendingCommand: string;
  pendingTitle: (count: number) => string;
  pendingHint: string;
  pendingNone: string;
  pendingMore: (count: number) => string;
  requestHere: (id: string) => string;
  unusable: string;
  revised: string;
  sentAgain: string;
  questionWaiting: string;
  missing: (itemNos: readonly number[]) => string;
  tooMany: (max: number) => string;
  refused: Readonly<Record<string, string>>;
  refusedOther: string;
  wordsOnly: string;
  test: string;
}

export const TELEGRAM_DECISION_TEXT: Readonly<Record<DecisionTerminalLang, TelegramDecisionText>> = {
  en: {
    meta: (id, items, asker) => `${id} · ${items} ${items === 1 ? 'question' : 'questions'}${asker ? ` · ${asker}` : ''}`,
    background: 'Background',
    references: 'References',
    seeWindowHtml: 'The background is a page. See it in the BuilderGate decision window.',
    seeWindowMermaid: 'There is a diagram here. See it in the BuilderGate decision window.',
    shortened: 'Too long for one message, so some of it was left out. The full text is in the BuilderGate decision window.',
    pros: 'Pros: ',
    cons: 'Cons: ',
    reason: 'Why recommended: ',
    chooseUpTo: (min, max) => (max === null ? (min > 1 ? `Choose at least ${min}.` : 'You can choose more than one.') : min > 1 ? `Choose ${min} to ${max}.` : `Choose up to ${max}.`),
    ownAnswer: 'My own answer:',
    textAnswer: 'My answer:',
    deferred: 'Decide later',
    deferredShort: 'later',
    ownShort: 'own',
    noAnswer: 'no answer',
    write: '✏️ Write my own',
    askMore: '💬 Ask more',
    fillRest: '★ Fill the rest with recommendations',
    submit: 'Submit',
    submitLeft: (left) => `Submit (${left} left)`,
    chosen: (no, answer, answered, total) => `${no}: ${answer} · ${answered} of ${total} answered`,
    explained: (items) => `Explained: ${items.map(([no, count]) => `question ${no}${count > 1 ? ` (${count})` : ''}`).join(', ')}`,
    explaining: (itemNos) => `Being explained: ${itemNos.map((no) => `question ${no}`).join(', ')}`,
    askingFailed: (itemNos) => `Could not be sent: ${itemNos.map((no) => `question ${no}`).join(', ')}`,
    revisedTo: (version) => `The agent changed this request (version ${version}).`,
    defaultQuestion: 'Explain this item in more detail',
    questionDelivered: 'It was typed into the session. Waiting for the answer',
    questionEnterLeft: 'The text is typed, but Enter is still to be pressed. Please check the input of the session in BuilderGate',
    questionSending: 'Typing it into the session',
    questionFailed: 'It could not be typed into the session. See the BuilderGate decision window.',
    hold: {
      AGENT_NOT_FOREGROUND: 'Waiting: no agent is running in the session',
      AGENT_LOOKED_FOR: 'Waiting: checking whether an agent is running in the session',
      BRACKETED_PASTE_OFF: 'Waiting: the session input is not ready',
      AWAITING_INPUT: 'Waiting: the session shows a choice. Typing now could pick an option, so it goes in when the choice is closed',
      SUBAGENT_VIEW: 'Waiting: the session shows a subagent; it goes in when the main conversation is back',
      REPLAY_PENDING: 'Waiting: the session screen is being restored',
    },
    answeredIn: { telegram: 'Answered in Telegram.', web: 'Answered in BuilderGate.' },
    delivered: 'The answer was typed into the session. If the agent is working, it may read it a little later.',
    enterLeft: 'The text is typed, but Enter is still to be pressed. Please check the input of the session in BuilderGate.',
    delivering: 'Typing the answer into the session.',
    recorded: 'The answer was recorded and not sent to the session.',
    failed: (reason) => `The answer could not be typed: ${reason} You can send it again in BuilderGate.`,
    failure: {
      SESSION_GONE: 'the session is closed.',
      PASTE_NOT_ACCEPTED: 'the terminal did not take it.',
      INPUT_BUSY: 'the terminal input was busy.',
    },
    cancelled: 'The agent cancelled this request.',
    dismissed: 'Closed in BuilderGate without an answer.',
    superseded: (by) => (by ? `Replaced by a new request, ${by}.` : 'Replaced by a new request.'),
    promptQuestion: (id, no, title) => `${id}, question ${no} "${title}": what would you like to know?`,
    promptAnswer: (id, no, title) => `${id}, question ${no} "${title}": write your answer.`,
    promptQuestionHint: 'Your question',
    promptAnswerHint: 'Your answer',
    explanationArrived: (id, no, title) => `💬 The explanation for ${id}, question ${no} "${title}" has arrived. Tap the message above to go to it.`,
    answeredItems: (answered, total) => `${answered} of ${total} answered`,
    pendingCommand: 'Show the requests that wait for an answer',
    pendingTitle: (count) => `${count} ${count === 1 ? 'request waits' : 'requests wait'} for an answer`,
    pendingHint: 'Press a number to go to its request.',
    pendingNone: 'No request waits for an answer.',
    pendingMore: (count) => `${count} more in the BuilderGate decision window.`,
    requestHere: (id) => `${id} is here. Tap the quoted message to go to it.`,
    unusable: 'This button can no longer be used.',
    revised: 'The agent changed this request. Please read it again and then answer.',
    sentAgain: 'This request was sent twice. Please use its other message.',
    questionWaiting: 'The explanation for this question has not arrived yet. You can ask again when it does.',
    missing: (itemNos) => `Not answered yet: ${itemNos.join(', ')}`,
    tooMany: (max) => `You can choose up to ${max}. Tap a chosen one to clear it first.`,
    refused: {
      DECISION_TARGET_GONE: 'The session that asked is closed, so the question could not be sent.',
      DECISION_QUESTION_TOO_LONG: 'The question is too long. Please write it shorter.',
      DECISION_TEXT_TOO_LONG: 'The answer is longer than this question allows. Please write it shorter.',
      DECISION_QUESTION_WAITING: 'The explanation for this question has not arrived yet.',
      DECISION_STATE_CONFLICT: 'This request is already closed.',
    },
    refusedOther: 'It could not be saved. Please try again in the BuilderGate decision window.',
    wordsOnly: 'A decision request can only be answered with words. Please reply to the input message with text.',
    test: 'BuilderGate: decision requests will arrive in this chat.',
  },
  ko: {
    meta: (id, items, asker) => `${id} · 질문 ${items}개${asker ? ` · ${asker}` : ''}`,
    background: '배경',
    references: '참고',
    seeWindowHtml: '배경이 화면으로 작성되어 있습니다. BuilderGate 결정 창에서 보실 수 있습니다.',
    seeWindowMermaid: '여기에 도표가 있습니다. BuilderGate 결정 창에서 보실 수 있습니다.',
    shortened: '한 메시지에 담기에는 길어 일부를 줄였습니다. 전체 내용은 BuilderGate 결정 창에 있습니다.',
    pros: '장점: ',
    cons: '단점: ',
    reason: '권고 이유: ',
    chooseUpTo: (min, max) => (max === null ? (min > 1 ? `${min}개 이상 골라 주세요.` : '여러 개를 고를 수 있습니다.') : min > 1 ? `${min}개에서 ${max}개까지 골라 주세요.` : `${max}개까지 고를 수 있습니다.`),
    ownAnswer: '직접 쓴 답:',
    textAnswer: '쓴 답:',
    deferred: '지금 정하지 않음',
    deferredShort: '나중에',
    ownShort: '직접',
    noAnswer: '답하지 않음',
    write: '✏️ 직접 쓰기',
    askMore: '💬 더 물어보기',
    fillRest: '★ 남은 것은 권고안으로',
    submit: '제출',
    submitLeft: (left) => `제출 (${left}개 남음)`,
    chosen: (no, answer, answered, total) => `${no}번: ${answer} · ${total}개 가운데 ${answered}개에 답함`,
    explained: (items) => `설명이 온 질문: ${items.map(([no, count]) => `${no}번${count > 1 ? `(${count}개)` : ''}`).join(', ')}`,
    explaining: (itemNos) => `설명을 기다리는 질문: ${itemNos.map((no) => `${no}번`).join(', ')}`,
    askingFailed: (itemNos) => `전달하지 못한 질문: ${itemNos.map((no) => `${no}번`).join(', ')}`,
    revisedTo: (version) => `에이전트가 요청 내용을 바꾸었습니다(버전 ${version}).`,
    defaultQuestion: '이 항목을 더 자세히 설명해 주세요',
    questionDelivered: '에이전트에 전달했습니다. 답을 기다립니다',
    questionEnterLeft: '글은 넣었고 Enter 가 남았습니다. BuilderGate에서 세션 입력란을 확인해 주세요',
    questionSending: '세션에 넣는 중',
    questionFailed: '세션에 넣지 못했습니다. BuilderGate 결정 창에서 확인해 주세요.',
    hold: {
      AGENT_NOT_FOREGROUND: '기다리는 중: 세션에 에이전트가 떠 있지 않습니다',
      AGENT_LOOKED_FOR: '기다리는 중: 세션에 에이전트가 떠 있는지 확인하고 있습니다',
      BRACKETED_PASTE_OFF: '기다리는 중: 세션 입력란이 준비되지 않았습니다',
      AWAITING_INPUT: '기다리는 중: 세션에 선택지 창이 떠 있습니다. 지금 넣으면 엉뚱한 선택지가 눌릴 수 있어, 창이 닫히면 바로 넣습니다',
      SUBAGENT_VIEW: '기다리는 중: 세션에 보조 에이전트 화면이 떠 있습니다. 본 대화로 돌아오면 바로 넣습니다',
      REPLAY_PENDING: '기다리는 중: 세션 화면을 복구하고 있습니다',
    },
    answeredIn: { telegram: 'Telegram에서 답했습니다.', web: 'BuilderGate에서 답했습니다.' },
    delivered: '답을 세션에 넣었습니다. 작업 중이면 조금 뒤에 읽을 수 있습니다.',
    enterLeft: '글은 넣었고 Enter 가 남았습니다. BuilderGate에서 세션 입력란을 확인해 주세요.',
    delivering: '답을 세션에 넣는 중입니다.',
    recorded: '세션에 넣지 않고 기록만 했습니다.',
    failed: (reason) => `답을 넣지 못했습니다: ${reason} BuilderGate에서 다시 보낼 수 있습니다.`,
    failure: {
      SESSION_GONE: '세션이 닫혔습니다.',
      PASTE_NOT_ACCEPTED: '터미널이 입력을 받지 않았습니다.',
      INPUT_BUSY: '터미널 입력이 바빴습니다.',
    },
    cancelled: '에이전트가 이 요청을 취소했습니다.',
    dismissed: 'BuilderGate에서 답하지 않고 닫았습니다.',
    superseded: (by) => (by ? `새 요청 ${by}(으)로 바뀌었습니다.` : '새 요청으로 바뀌었습니다.'),
    promptQuestion: (id, no, title) => `${id}의 ${no}번 「${title}」에 대해 무엇이 궁금하세요?`,
    promptAnswer: (id, no, title) => `${id}의 ${no}번 「${title}」의 답을 직접 써 주세요.`,
    promptQuestionHint: '궁금한 점',
    promptAnswerHint: '직접 쓰는 답',
    explanationArrived: (id, no, title) => `💬 ${id}의 ${no}번 「${title}」 설명이 왔습니다. 위 메시지를 누르면 이동합니다.`,
    answeredItems: (answered, total) => `${total}개 가운데 ${answered}개에 답함`,
    pendingCommand: '답을 기다리는 요청 보기',
    pendingTitle: (count) => `답을 기다리는 요청 ${count}개`,
    pendingHint: '번호를 누르면 그 요청으로 갑니다.',
    pendingNone: '답을 기다리는 요청이 없습니다.',
    pendingMore: (count) => `이 밖에 ${count}개가 더 있습니다. BuilderGate 결정 창에서 보실 수 있습니다.`,
    requestHere: (id) => `${id} 요청입니다. 위에 인용된 메시지를 누르면 이동합니다.`,
    unusable: '이 버튼은 이제 쓸 수 없습니다.',
    revised: '에이전트가 요청 내용을 바꾸었습니다. 바뀐 내용을 확인한 뒤 다시 답해 주세요.',
    sentAgain: '같은 요청이 두 번 전송되어 이 메시지를 지웠습니다. 남은 메시지에서 답해 주세요.',
    questionWaiting: '이 질문의 설명이 아직 오지 않았습니다. 설명이 오면 이어서 물어보실 수 있습니다.',
    missing: (itemNos) => `아직 답하지 않은 질문이 있습니다: ${itemNos.join(', ')}번`,
    tooMany: (max) => `${max}개까지 고를 수 있습니다. 고른 것을 한 번 더 눌러 먼저 빼 주세요.`,
    refused: {
      DECISION_TARGET_GONE: '요청한 세션이 닫혀 질문을 전달할 수 없습니다.',
      DECISION_QUESTION_TOO_LONG: '질문이 너무 깁니다. 조금 줄여서 다시 써 주세요.',
      DECISION_TEXT_TOO_LONG: '이 질문에 쓸 수 있는 길이를 넘었습니다. 조금 줄여서 다시 써 주세요.',
      DECISION_QUESTION_WAITING: '이 질문의 설명이 아직 오지 않았습니다.',
      DECISION_STATE_CONFLICT: '이미 닫힌 결정 요청입니다.',
    },
    refusedOther: '저장하지 못했습니다. BuilderGate 결정 창에서 다시 시도해 주세요.',
    wordsOnly: '결정 요청에는 글로만 답할 수 있습니다. 입력 메시지에 글로 답장해 주세요.',
    test: 'BuilderGate 결정 요청이 이 대화로 옵니다.',
  },
};

// FR-TGS-001..003, FR-TGS-005: the texts of working with sessions from Telegram, in the languages of the decision texts.
import type { DecisionHoldReason } from '../decision/decisionDelivery.js';
import type { DecisionTerminalLang } from '../decision/decisionTerminalText.js';
import type { FileRefusal } from './telegramSessionFiles.js';

export type SessionTextHold = Exclude<DecisionHoldReason, 'AGENT_NOT_FOREGROUND' | 'EXPLANATION_UNANSWERED' | 'SESSION_BUSY' | 'SUBAGENT_VIEW'> | 'SUBAGENT_VIEW' | 'NOT_STORED' | 'DOWNLOADING' | 'BEHIND_FILES';
export type SessionTextFailure = 'OFF' | 'SESSION_GONE' | 'SESSION_CHANGED' | 'NOT_ALLOWED' | 'NO_AGENT' | 'AGENT_UNSURE' | 'PASTE_NOT_ACCEPTED' | 'INPUT_BUSY' | 'NOT_READY' | 'ENTER_NOT_PRESSED' | 'FILES_OFF' | 'FILES_REFUSED' | 'UNKNOWN';
export type ChatSessionState = 'working' | 'awaiting_input' | 'idle' | 'no_agent';

export interface TelegramSessionTexts {
  delivered: string;
  /** Under delivered, when the agent was working. */
  readsLater: string;
  /** Waiting for its turn, with nothing that holds it. */
  goingIn: string;
  waiting: string;
  failed: string;
  cancelled: string;
  hold: Readonly<Record<SessionTextHold, string>>;
  failure: Readonly<Record<Exclude<SessionTextFailure, 'FILES_REFUSED'>, string>>;
  fileRefusal: Readonly<Record<FileRefusal, string>>;
  albumRefused: (refused: number, total: number) => string;
  onlyReceived: (count: number) => string;
  filesCount: (photos: number, files: number) => string;
  filesSaved: string;
  filesOn: string;
  filesOff: string;
  captionNotSent: string;
  notAFile: string;
  goneWhileWaiting: string;
  goneNotRedirected: string;
  repliedHere: (chosen: string) => string;
  notAnswerOf: (id: string) => string;
  receivedAgo: (minutes: number, isFile: boolean) => string;
  staleQuestion: string;
  notSentYet: string;
  noLead: string;
  noLeadForFile: string;
  replyUnknown: string;
  replyUnknownForFile: string;
  noneAllowed: string;
  dontSend: string;
  dontInsert: string;
  insertNow: string;
  retry: string;
  toLead: string;
  toOther: string;
  textOnly: string;
  pendingOff: string;
  sessionsCount: (total: number, allowed: number) => string;
  workspaceCount: (name: string, allowed: number, total: number) => string;
  receiver: (name: string) => string;
  asOf: (time: string) => string;
  recent: (name: string) => string;
  notAllowedSessions: (count: number) => string;
  more: (count: number) => string;
  refresh: string;
  back: string;
  state: Readonly<Record<ChatSessionState, string>>;
  role: Readonly<Record<'lead' | 'coordinator', string>>;
  nowThis: string;
  nowLead: string;
  noLeadNow: string;
  leadCannot: string;
  leadNotAllowed: string;
  chosenClosed: string;
  chosenNotAllowed: string;
  thenLead: string;
  /** The buttons under the input field; what they send is their text. */
  pickButton: string;
  leadButton: string;
  receiverLead: (name: string) => string;
  receiverNone: string;
  turnedOn: string;
  turnedOff: string;
  talkHere: string;
  cut: string;
  sessionsCommand: string;
  leadCommand: string;
  unusable: string;
  beingTyped: string;
  noOther: string;
  failedAgain: (reason: string) => string;
  /** Around a text typed into a session. */
  typedHead: string;
  typedFilesHead: string;
  typedPaths: string;
  typedAnswersFile: (name: string) => string;
  typedFoot: (tool: string, replyTo: string) => string;
}

/** The counts that are not zero, side by side. */
const counted = (parts: ReadonlyArray<readonly [number, string]>): string => parts.filter(([count]) => count > 0).map(([, words]) => words).join(' · ');

export const TELEGRAM_SESSION_TEXT: Readonly<Record<DecisionTerminalLang, TelegramSessionTexts>> = {
  en: {
    delivered: '✅ Delivered',
    readsLater: 'The agent is working, so it may read this a little later.',
    goingIn: 'It goes in shortly.',
    waiting: '⏳ Waiting',
    failed: '❌ Not delivered',
    cancelled: '🚫 Not sent',
    hold: {
      AGENT_LOOKED_FOR: 'Checking whether an agent is running in the session.',
      BRACKETED_PASTE_OFF: 'The session input is not ready yet.',
      AWAITING_INPUT: 'The session shows a choice prompt. Typing now could pick a wrong option, so the text goes in as soon as the prompt is closed.',
      REPLAY_PENDING: 'The session screen is being restored.',
      SUBAGENT_VIEW: 'The session shows a subagent. It goes in when the main conversation is back.',
      NOT_STORED: 'BuilderGate could not store the text, so it is not sent yet. Please check the disk of the computer.',
      DOWNLOADING: 'Downloading the file.',
      BEHIND_FILES: 'It goes in after the file sent before it, which is being downloaded.',
    },
    failure: {
      OFF: 'Working with sessions from Telegram was turned off.',
      SESSION_GONE: 'The session is closed.',
      SESSION_CHANGED: 'A new session was opened in this tab. It does not know the earlier conversation, so the text was not sent.',
      NOT_ALLOWED: 'This session is not allowed to receive from Telegram. You can allow it in BuilderGate, Settings, "Decision requests".',
      NO_AGENT: 'No agent is running. Texts are never typed into a shell.',
      AGENT_UNSURE: 'Nothing shows that the agent is in front: it may have ended, or another program is open. A shell or that program would have taken the text, so it was not typed.',
      PASTE_NOT_ACCEPTED: 'The terminal did not take the input.',
      INPUT_BUSY: 'The terminal input was busy.',
      NOT_READY: 'The session was not ready for the text. Please send it again in a moment.',
      ENTER_NOT_PRESSED: 'The text is in the input field, but Enter was not pressed. A choice prompt may have opened meanwhile. Please check in BuilderGate.',
      FILES_OFF: 'Receiving photos and files is off. You can turn it on in BuilderGate, Settings, "Decision requests".',
      UNKNOWN: 'It is not known whether the text went in. Please check in BuilderGate before you send it again.',
    },
    fileRefusal: {
      TOO_LARGE: 'Files over 20 MB cannot be received. Send a smaller one, or a photo of the screen.',
      NOT_DOWNLOADED: 'It could not be downloaded from Telegram.',
      NOT_SAVED: 'It could not be saved under downloads in the work folder. Please check on the computer that the folder can be written to.',
    },
    albumRefused: (refused, total) => `${refused} of ${total} could not be received, so none was sent.`,
    onlyReceived: (count) => `Send only the ${count} received`,
    filesCount: (photos, files) => counted([[photos, photos === 1 ? '1 photo' : `${photos} photos`], [files, files === 1 ? '1 file' : `${files} files`]]),
    filesSaved: 'Saved under downloads in the work folder.',
    filesOn: 'You can now send photos and files too. For a screen with small text, send it as a file to keep it sharp.',
    filesOff: 'Receiving photos and files was turned off.',
    captionNotSent: 'The caption was not sent either.',
    notAFile: 'Voice messages, stickers and locations cannot be sent to a session. Send text, a photo or a file.',
    goneWhileWaiting: 'The session was closed while the text waited.',
    goneNotRedirected: 'The session is closed. The text was not sent to the lead session instead.',
    repliedHere: (chosen) => `Sent here because it is a reply. The picked session is still ${chosen}.`,
    notAnswerOf: (id) => `It was not used as the answer to ${id}. To answer, reply to the message above that asks for it.`,
    receivedAgo: (minutes, isFile) => `${isFile ? 'File received' : 'Received'} ${minutes < 120 ? `${minutes} minutes` : `${Math.floor(minutes / 60)} hours`} late.`,
    staleQuestion: 'BuilderGate was off, so it was not sent. Send it now?',
    notSentYet: 'Not sent yet',
    noLead: 'There is no lead session. Choose the session that gets this text.',
    noLeadForFile: 'There is no lead session. Choose the session that gets this file.',
    replyUnknown: 'It is not known which session the message you replied to belongs to. Choose the session that gets this text.',
    replyUnknownForFile: 'It is not known which session the message you replied to belongs to. Choose the session that gets this file.',
    noneAllowed: 'No session is allowed yet. You can allow sessions in BuilderGate, Settings, "Decision requests".',
    dontSend: 'Do not send',
    dontInsert: 'Do not send',
    insertNow: 'Send now',
    retry: 'Send again',
    toLead: 'Send to the lead session',
    toOther: 'Send to another session',
    textOnly: 'Only text can be sent to a session.',
    pendingOff: 'Answering decision requests in Telegram is off.',
    sessionsCount: (total, allowed) => `${total} ${total === 1 ? 'session' : 'sessions'} · ${allowed} allowed`,
    workspaceCount: (name, allowed, total) => `${name} · ${allowed} / ${total} allowed`,
    receiver: (name) => `Receiver: ${name}`,
    asOf: (time) => `As of ${time}`,
    recent: (name) => `Recent: ${name}`,
    notAllowedSessions: (count) => `${count} ${count === 1 ? 'session' : 'sessions'} not allowed`,
    more: (count) => `and ${count} more`,
    refresh: 'Refresh',
    back: '‹ Back',
    state: { working: 'working', awaiting_input: 'waiting for input', idle: 'idle', no_agent: 'no agent' },
    role: { lead: 'lead session', coordinator: 'coordinator' },
    nowThis: 'You now talk to this session',
    nowLead: 'You now talk to the lead session',
    noLeadNow: 'There is no lead session now. When you write, you are asked which session gets it.',
    leadCannot: 'The lead session cannot get texts now',
    leadNotAllowed: 'The lead session is not allowed to receive from Telegram. You can allow it in BuilderGate, Settings, "Decision requests".',
    chosenClosed: 'The session was closed',
    chosenNotAllowed: 'The session is no longer allowed',
    thenLead: 'Texts that are not replies now go to the lead session.',
    pickButton: '📋 Choose a session',
    leadButton: '👑 To the lead session',
    receiverLead: (name) => `Receiver: lead session (${name})`,
    receiverNone: 'Receiver: none',
    turnedOn: 'You can now give work to sessions from here.',
    turnedOff: 'Working with sessions from Telegram was turned off.',
    talkHere: 'Talk to this session',
    cut: 'Too long for one message, so the end was left out. The rest is in this session in BuilderGate.',
    sessionsCommand: 'See the sessions and choose one',
    leadCommand: 'Talk to the lead session',
    unusable: 'This button can no longer be used.',
    beingTyped: 'The text is being typed into the session now.',
    noOther: 'No other session is allowed.',
    failedAgain: (reason) => `Not delivered this time either. ${reason}`,
    typedHead: '[BuilderGate · the user sent this from Telegram]',
    typedFilesHead: '[BuilderGate · the user sent this text and these files from Telegram]',
    typedPaths: 'Saved files:',
    typedAnswersFile: (name) => `The user replied to this file: ${name}`,
    typedFoot: (tool, replyTo) => `(The user reads on a phone. Answer with the MCP tool ${tool} and replyTo: "${replyTo}"; keep it short, with no secrets or source code.)`,
  },
  ko: {
    delivered: '✅ 전달함',
    readsLater: '에이전트가 작업 중입니다. 하던 일 때문에 조금 뒤에 읽을 수 있습니다.',
    goingIn: '곧 넣습니다.',
    waiting: '⏳ 기다리는 중',
    failed: '❌ 넣지 못함',
    cancelled: '🚫 보내지 않음',
    hold: {
      AGENT_LOOKED_FOR: '세션에 에이전트가 떠 있는지 확인하고 있습니다.',
      BRACKETED_PASTE_OFF: '세션 입력란이 아직 준비되지 않았습니다.',
      AWAITING_INPUT: '세션에 선택지 창이 떠 있습니다. 지금 넣으면 엉뚱한 선택지가 눌릴 수 있어, 창이 닫히면 바로 넣습니다.',
      REPLAY_PENDING: '세션 화면을 복구하고 있습니다.',
      SUBAGENT_VIEW: '세션에 보조 에이전트 화면이 열려 있습니다. 본 대화로 돌아오면 넣습니다.',
      NOT_STORED: 'BuilderGate 가 글을 저장하지 못해 아직 넣지 않았습니다. PC 의 디스크를 확인해 주세요.',
      DOWNLOADING: '파일을 내려받고 있습니다.',
      BEHIND_FILES: '앞에 보낸 파일을 내려받고 있습니다. 그다음에 넣습니다.',
    },
    failure: {
      OFF: '텔레그램으로 세션에 일 시키기가 꺼졌습니다.',
      SESSION_GONE: '세션이 닫혔습니다.',
      SESSION_CHANGED: '이 탭에 새 세션이 열렸습니다. 앞 대화를 모르는 세션이라 넣지 않았습니다.',
      NOT_ALLOWED: '텔레그램에서 받도록 허용하지 않은 세션입니다. BuilderGate 설정의 「결정 요청」에서 허용할 수 있습니다.',
      NO_AGENT: '에이전트가 떠 있지 않습니다. 셸에는 글을 넣지 않습니다.',
      AGENT_UNSURE: '에이전트가 앞에 떠 있는지 확인할 수 없습니다. 에이전트가 끝났거나 다른 프로그램이 열려 있을 수 있습니다. 셸이나 그 프로그램에 글이 들어갈 수 있어 넣지 않았습니다.',
      PASTE_NOT_ACCEPTED: '터미널이 입력을 받지 않았습니다.',
      INPUT_BUSY: '터미널 입력이 바빴습니다.',
      NOT_READY: '세션이 아직 준비되지 않아 넣지 못했습니다. 잠시 뒤 다시 보내 주세요.',
      ENTER_NOT_PRESSED: '글은 입력란에 있지만 Enter 는 누르지 않았습니다. 그사이 선택지 창이 떴을 수 있습니다. BuilderGate 에서 확인해 주세요.',
      FILES_OFF: '사진과 파일 받기가 꺼져 있습니다. BuilderGate 설정의 「결정 요청」에서 켤 수 있습니다.',
      UNKNOWN: '글이 들어갔는지 알 수 없습니다. 다시 보내기 전에 BuilderGate 에서 확인해 주세요.',
    },
    fileRefusal: {
      TOO_LARGE: '20 MB 를 넘어 받을 수 없습니다. 줄여서 보내거나 화면 사진으로 보내 주세요.',
      NOT_DOWNLOADED: '텔레그램에서 내려받지 못했습니다.',
      NOT_SAVED: '작업 폴더의 downloads 에 저장하지 못했습니다. PC 에서 폴더에 쓸 수 있는지 확인해 주세요.',
    },
    albumRefused: (refused, total) => `${total}개 중 ${refused}개를 받을 수 없어 모두 넣지 않았습니다.`,
    onlyReceived: (count) => `받은 ${count}개만 넣기`,
    filesCount: (photos, files) => counted([[photos, `사진 ${photos}장`], [files, `파일 ${files}개`]]),
    filesSaved: '작업 폴더의 downloads 에 저장했습니다.',
    filesOn: '이제 사진과 파일도 보낼 수 있습니다. 작은 글자가 있는 화면은 「파일」로 보내면 또렷합니다.',
    filesOff: '사진과 파일 받기를 껐습니다.',
    captionNotSent: '붙인 글도 보내지 않았습니다.',
    notAFile: '음성, 스티커, 위치는 세션에 보낼 수 없습니다. 글이나 사진, 파일로 보내 주세요.',
    goneWhileWaiting: '기다리는 동안 세션이 닫혔습니다.',
    goneNotRedirected: '세션이 닫혔습니다. 리드 세션으로 대신 보내지 않았습니다.',
    repliedHere: (chosen) => `답장이라 이 세션에 보냈습니다. 고른 세션은 ${chosen} 그대로입니다.`,
    notAnswerOf: (id) => `${id}의 답으로 쓰지 않았습니다. 답하려면 위 안내에 답장하세요.`,
    receivedAgo: (minutes, isFile) => `${minutes < 60 ? `${minutes}분` : `${Math.floor(minutes / 60)}시간`} 전에 받은 ${isFile ? '파일' : '글'}입니다.`,
    staleQuestion: 'BuilderGate 가 꺼져 있어 넣지 않았습니다. 지금 넣을까요?',
    notSentYet: '아직 보내지 않았습니다',
    noLead: '리드 세션이 없습니다. 이 글을 받을 세션을 고르세요.',
    noLeadForFile: '리드 세션이 없습니다. 이 파일을 받을 세션을 고르세요.',
    replyUnknown: '답장한 메시지가 어느 세션의 것인지 알 수 없습니다. 이 글을 받을 세션을 고르세요.',
    replyUnknownForFile: '답장한 메시지가 어느 세션의 것인지 알 수 없습니다. 이 파일을 받을 세션을 고르세요.',
    noneAllowed: '허용한 세션이 없습니다. BuilderGate 설정의 「결정 요청」에서 허용할 수 있습니다.',
    dontSend: '보내지 않기',
    dontInsert: '넣지 않기',
    insertNow: '지금 넣기',
    retry: '다시 보내기',
    toLead: '리드 세션에 보내기',
    toOther: '다른 세션에 보내기',
    textOnly: '세션에는 글만 보낼 수 있습니다.',
    pendingOff: '텔레그램으로 결정 요청에 답하기가 꺼져 있습니다.',
    sessionsCount: (total, allowed) => `세션 ${total}개 · 허용 ${allowed}개`,
    workspaceCount: (name, allowed, total) => `${name} · 허용 ${allowed} / ${total}`,
    receiver: (name) => `받는 세션: ${name}`,
    asOf: (time) => `${time} 기준`,
    recent: (name) => `최근: ${name}`,
    notAllowedSessions: (count) => `허용하지 않은 세션 ${count}개`,
    more: (count) => `이 밖에 ${count}개`,
    refresh: '새로 고침',
    back: '‹ 뒤로',
    state: { working: '작업 중', awaiting_input: '입력 기다림', idle: '쉬는 중', no_agent: '에이전트 없음' },
    role: { lead: '리드 세션', coordinator: '코디네이터' },
    nowThis: '이제 이 세션과 대화합니다',
    nowLead: '이제 리드 세션과 대화합니다',
    noLeadNow: '지금은 리드 세션이 없습니다. 글을 쓰면 받을 세션을 묻습니다.',
    leadCannot: '리드 세션은 지금 글을 받을 수 없습니다',
    leadNotAllowed: '리드 세션은 텔레그램에서 받도록 허용하지 않은 세션입니다. BuilderGate 설정의 「결정 요청」에서 허용할 수 있습니다.',
    chosenClosed: '세션이 닫혔습니다',
    chosenNotAllowed: '세션의 허용이 풀렸습니다',
    thenLead: '이제 그냥 쓴 글은 리드 세션으로 갑니다.',
    pickButton: '📋 세션 고르기',
    leadButton: '👑 리드 세션으로',
    receiverLead: (name) => `받는 세션: 리드 세션 (${name})`,
    receiverNone: '받는 세션: 없음',
    turnedOn: '이제 여기서 세션에 일을 시킬 수 있습니다.',
    turnedOff: '텔레그램으로 세션에 일 시키기를 껐습니다.',
    talkHere: '이 세션과 대화하기',
    cut: '한 메시지에 담기에는 길어 뒤를 줄였습니다. 전체는 BuilderGate 의 이 세션에 있습니다.',
    sessionsCommand: '세션을 보고 고르기',
    leadCommand: '리드 세션과 대화하기',
    unusable: '이 버튼은 이제 쓸 수 없습니다.',
    beingTyped: '지금 세션에 넣고 있습니다.',
    noOther: '허용한 다른 세션이 없습니다.',
    failedAgain: (reason) => `이번에도 넣지 못했습니다. ${reason}`,
    typedHead: '[BuilderGate · 사용자가 Telegram 에서 보낸 글]',
    typedFilesHead: '[BuilderGate · 사용자가 Telegram 에서 보낸 글과 파일]',
    typedPaths: '저장한 파일:',
    typedAnswersFile: (name) => `사용자가 이 파일에 답장했습니다: ${name}`,
    typedFoot: (tool, replyTo) => `(사용자는 휴대폰으로 읽습니다. MCP 도구 ${tool} 에 replyTo: "${replyTo}" 를 넣어 짧게 답하고, 비밀값과 소스 코드는 넣지 마세요.)`,
  },
};

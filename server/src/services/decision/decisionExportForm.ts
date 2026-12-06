// FR-DEC-017, SEC-DEC-003 AC-3 AC-4: the fixed parts of an exported decision file: its strings in ko and en, the colour
// tokens of each theme, its CSS and its one script. All are constants of the build (design I-011): nothing here is read
// from a file at run time, and nothing is built from request text.
import { createHash } from 'node:crypto';
import { frameLangOf, type DecisionTerminalLang } from './decisionTerminalText.js';
import type { DecisionExportLabels } from './decisionResultCodec.js';
import { OPTION_KEY_BRACKETED } from './decisionRequestText.js';

export type DecisionExportTheme = 'light' | 'dark';
export const DECISION_EXPORT_THEMES: readonly DecisionExportTheme[] = ['light', 'dark'];

export interface DecisionExportStrings {
  /** The top notice of a pending file: what is asked, how the result goes back, and that nothing is sent. */
  notice: readonly string[];
  /** The top notice of a file that is no longer pending. */
  archiveNotice: string;
  savedAt: string;
  background: string;
  /** FR-DEC-017 AC-15: the title of the frame that shows the HTML background. */
  backgroundHtmlTitle: string;
  pickOne: string;
  pickSome: string;
  pickAtLeast: string;
  pickAtMost: string;
  textLimit: string;
  answer: string;
  recommended: string;
  senderChoice: string;
  senderWrote: string;
  senderNote: string;
  senderOverallNote: string;
  writeOwn: string;
  later: string;
  note: string;
  noteHint: string;
  overallNote: string;
  name: string;
  nameHint: string;
  copy: string;
  save: string;
  resultText: string;
  explanations: string;
  wholeItem: string;
  agentNote: string;
  image: string;
  diagram: string;
  diagramSource: string;
  referenceSource: string;
  /** What the form script writes with; carried in the JSON block of the file. */
  labels: DecisionExportLabels;
}

// @req FR-DEC-017 AC-1 AC-2
/** Agent text is never translated; only these fixed strings follow the file language. They name no sender. */
export const DECISION_EXPORT_STRINGS: Readonly<Record<DecisionTerminalLang, DecisionExportStrings>> = {
  en: {
    notice: [
      'You were asked for a decision. Read the request below and answer each item.',
      'When you are done, press the button Copy the decision at the bottom and send the copied text back to the person who sent you this file.',
      'This file works offline. It sends nothing to the internet.',
    ],
    archiveNotice: 'This is a record of a decision request that is no longer open. It cannot be answered.',
    savedAt: 'File saved at',
    background: 'Background',
    backgroundHtmlTitle: 'Background (HTML)',
    pickOne: 'Pick one.',
    pickSome: 'Pick any number.',
    pickAtLeast: 'Pick at least {min}.',
    pickAtMost: 'Pick at most {max}.',
    textLimit: 'At most {max} characters.',
    answer: 'Your answer',
    recommended: 'Recommended',
    senderChoice: 'Sender’s choice',
    senderWrote: 'The sender wrote: ',
    senderNote: 'Note of the sender: ',
    senderOverallNote: 'Overall note of the sender: ',
    writeOwn: 'Write my own',
    later: 'Decide later',
    note: 'Note for this item',
    noteHint: 'If you have a question, write it in the note.',
    overallNote: 'Overall note',
    name: 'Your name',
    nameHint: 'Required, at most 80 characters. It is written into the result as text.',
    copy: 'Copy the decision',
    save: 'Save as a result file',
    resultText: 'Result text',
    explanations: 'Questions and answers so far',
    wholeItem: '(the whole item)',
    agentNote: '(note)',
    image: 'Image:',
    diagram: 'Diagram',
    diagramSource: 'Diagram source',
    referenceSource: 'Source:',
    labels: {
      summaryHeader: '[BuilderGate decision result {id}] {title}',
      summaryBy: 'Decided by: {name} ({at})',
      ownText: 'Own text: ',
      later: 'Decide later',
      noAnswer: '(no answer)',
      note: 'Note: ',
      overallNote: 'Overall note: ',
      separator: '----- Keep the next line whole. BuilderGate reads only that line. -----',
      needName: 'Write your name (at most 80 characters, on one line).',
      itemProblem: 'Item {no} does not follow its rules yet.',
      textCount: '{count} / {max}',
      textOver: 'Too long: {count} / {max}. Shorten it by {over}.',
      noteTooLong: 'A note is too long (at most 2,000 characters).',
      tooLarge: 'The result is too large. Shorten the notes.',
      remaining: 'Room left: {size}.',
      unanswered: 'Unanswered items: {count}.',
      copied: 'Copied. Paste it into your reply.',
      copyManually: 'Copying was refused. The text below is marked: copy it yourself.',
      saved: 'The result file was saved. Send it back.',
      sendToRoom: 'Send the result to the room',
    },
  },
  ko: {
    notice: [
      '결정을 요청받았습니다. 아래 내용을 읽고 항목마다 답해 주세요.',
      '다 고른 뒤 맨 아래의 「결정 복사」를 누르고, 복사된 글을 이 파일을 보낸 사람에게 보내 주세요.',
      '이 파일은 인터넷 없이 열립니다. 인터넷으로 아무것도 보내지 않습니다.',
    ],
    archiveNotice: '이미 닫힌 결정 요청의 기록입니다. 여기서는 답할 수 없습니다.',
    savedAt: '파일을 저장한 시각',
    background: '배경',
    backgroundHtmlTitle: '배경 (HTML)',
    pickOne: '하나를 고르세요.',
    pickSome: '여러 개를 고를 수 있습니다.',
    pickAtLeast: '{min}개 이상 고르세요.',
    pickAtMost: '{max}개까지 고를 수 있습니다.',
    textLimit: '{max}자까지 쓸 수 있습니다.',
    answer: '답',
    recommended: '권장',
    senderChoice: '보낸 사람의 선택',
    senderWrote: '보낸 사람이 쓴 답: ',
    senderNote: '보낸 사람의 요청: ',
    senderOverallNote: '보낸 사람의 전체 요청: ',
    writeOwn: '직접 쓰기',
    later: '나중에 결정',
    note: '이 항목에 남길 말',
    noteHint: '궁금한 점은 여기에 적어 주세요.',
    overallNote: '전체에 남길 말',
    name: '이름',
    nameHint: '꼭 적어 주세요. 80자까지 쓸 수 있고, 결과에 글자 그대로 들어갑니다.',
    copy: '결정 복사',
    save: '결과 파일로 저장',
    resultText: '결과 글',
    explanations: '지금까지의 질문과 답',
    wholeItem: '(항목 전체)',
    agentNote: '(덧붙인 설명)',
    image: '이미지:',
    diagram: '다이어그램',
    diagramSource: '다이어그램 원문',
    referenceSource: '출처:',
    labels: {
      summaryHeader: '[BuilderGate 결정 결과 {id}] {title}',
      summaryBy: '결정한 사람: {name} ({at})',
      ownText: '직접 적음: ',
      later: '나중에 결정',
      noAnswer: '(답 없음)',
      note: '남긴 말: ',
      overallNote: '전체에 남긴 말: ',
      separator: '----- 다음 줄은 끊지 말고 그대로 두세요. BuilderGate 는 그 줄만 읽습니다. -----',
      needName: '이름을 적어 주세요(80자까지, 한 줄).',
      itemProblem: '{no}번 항목이 아직 규칙에 맞지 않습니다.',
      textCount: '{count} / {max}자',
      textOver: '너무 깁니다: {count} / {max}자. {over}자를 줄여 주세요.',
      noteTooLong: '남길 말이 너무 깁니다(2,000자까지).',
      tooLarge: '결과가 너무 큽니다. 남길 말을 줄여 주세요.',
      remaining: '남은 크기: {size}.',
      unanswered: '답하지 않은 항목: {count}개.',
      copied: '복사했습니다. 답장에 붙여 넣으세요.',
      copyManually: '복사가 막혔습니다. 아래 글이 선택되어 있으니 직접 복사하세요.',
      saved: '결과 파일을 저장했습니다. 보낸 사람에게 돌려주세요.',
      sendToRoom: '결과를 방으로 보내기',
    },
  },
};

// @req FR-DEC-017 AC-2
/** The language of a file: the lang argument, else the request lang, else the stored ui_lang, else en. */
export function decisionExportLang(lang: unknown, requestLang: unknown, storedUiLang: unknown): DecisionTerminalLang {
  return frameLangOf(lang) ?? frameLangOf(requestLang) ?? frameLangOf(storedUiLang) ?? 'en';
}

export interface DecisionExportThemeTokens {
  bg: string;
  surface: string;
  raised: string;
  text: string;
  strong: string;
  muted: string;
  line: string;
  accentText: string;
  warnText: string;
  dangerText: string;
  button: string;
  buttonText: string;
}

// @req FR-DEC-017 AC-14
// @req NFR-DEC-001 AC-3
/** Copied from the decision window palette (frontend/src/styles/tokens.css); a file carries one of the two. */
export const DECISION_EXPORT_THEME_TOKENS: Readonly<Record<DecisionExportTheme, DecisionExportThemeTokens>> = {
  light: {
    bg: '#f3f3f3', surface: '#fbfbfb', raised: '#f1f1f1', text: '#1f1f1f', strong: '#000000', muted: '#5c5c5c', line: '#d6d6d6',
    accentText: '#0a5ea8', warnText: '#8a5d00', dangerText: '#b3261e', button: '#0a5ea8', buttonText: '#ffffff',
  },
  dark: {
    bg: '#202020', surface: '#272727', raised: '#2f2f2f', text: '#dcdcdc', strong: '#f5f5f5', muted: '#a0a0a0', line: '#3a3a3a',
    accentText: '#6cb8f6', warnText: '#d8a534', dangerText: '#f08a8a', button: '#0a5ea8', buttonText: '#ffffff',
  },
};

const DECISION_EXPORT_RULES = String.raw`*{box-sizing:border-box}
html{background:var(--bg);color:var(--text);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans KR",sans-serif}
body{margin:0 auto;max-width:860px;padding:20px 16px 48px}
h1{color:var(--strong);font-size:1.5rem;margin:16px 0 4px}
h2,h3,h4,h5,h6{color:var(--strong);margin:18px 0 6px}
a{color:var(--accent-text)}
code,pre{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.9em}
pre{background:var(--raised);border:1px solid var(--line);border-radius:6px;overflow:auto;padding:10px}
table{border-collapse:collapse;margin:10px 0}
th,td{border:1px solid var(--line);padding:4px 8px;text-align:left}
th{background:var(--raised);color:var(--strong)}
blockquote{border-left:3px solid var(--line);color:var(--muted);margin:8px 0;padding:2px 12px}
figure{margin:12px 0}
figure svg{height:auto;max-width:100%}
details{margin:4px 0}
summary{color:var(--accent-text);cursor:pointer}
.bgdr-notice{background:var(--surface);border:1px solid var(--line);border-left:4px solid var(--accent-text);border-radius:6px;padding:10px 14px}
.bgdr-notice p{margin:4px 0}
.bgdr-background-html{background:transparent;border:1px solid var(--line);border-radius:6px;display:block;height:480px;margin-top:12px;width:100%}
.bgdr-meta,.bgdr-hint,.bgdr-reason,.bgdr-question{color:var(--muted)}
.bgdr-item{background:var(--surface);border:1px solid var(--line);border-radius:8px;margin:18px 0;min-width:0;padding:12px 14px}
.bgdr-item legend{color:var(--strong);font-weight:600;padding:0 6px}
.bgdr-option{border-top:1px solid var(--line);padding:8px 0}
.bgdr-option label,.bgdr-later{align-items:baseline;display:flex;gap:8px;min-height:32px}
.bgdr-option-label{color:var(--strong)}
.bgdr-badge,.bgdr-sender{border:1px solid currentColor;border-radius:10px;font-size:.8em;margin-left:6px;padding:0 8px;white-space:nowrap}
.bgdr-badge{color:var(--accent-text)}
.bgdr-sender{color:var(--warn-text)}
.bgdr-sender-note{border-left:3px solid var(--warn-text);color:var(--text);margin:8px 0;padding:2px 10px;white-space:pre-wrap}
.bgdr-pros,.bgdr-cons{list-style:none;margin:2px 0 2px 26px;padding:0}
.bgdr-option-description{margin-left:26px}
.bgdr-ref{display:inline-block;vertical-align:top}
.bgdr-ref[open]{background:var(--raised);border:1px solid var(--line);border-radius:6px;display:block;padding:4px 10px}
.bgdr-ref-title{color:var(--strong);display:block;font-weight:600}
.bgdr-ref-source,.bgdr-image{color:var(--muted)}
.bgdr-link{text-decoration:underline dotted}
.bgdr-field{display:block;margin:10px 0}
.bgdr-field>span{color:var(--strong);display:block;margin-bottom:4px}
input[type=text],textarea{background:var(--bg);border:1px solid var(--line);border-radius:6px;color:var(--text);font:inherit;padding:6px 8px;width:100%}
.bgdr-count{color:var(--muted);font-size:.9em;margin:-6px 0 10px}
.bgdr-count[data-bgdr-over]{color:var(--danger-text);font-weight:600}
textarea[aria-invalid=true]{border-color:var(--danger-text)}
input:focus-visible,textarea:focus-visible,button:focus-visible,summary:focus-visible{outline:2px solid var(--accent-text);outline-offset:2px}
input:disabled,textarea:disabled{opacity:1}
.bgdr-qa{border-top:1px dashed var(--line);margin-top:10px;padding-top:6px}
.bgdr-q{color:var(--strong);font-weight:600;margin:6px 0 2px}
.bgdr-result{background:var(--surface);border:1px solid var(--line);border-radius:8px;margin-top:24px;padding:12px 14px}
#bgdr-status{color:var(--text);margin:10px 0;min-height:1.5em}
.bgdr-actions{display:flex;flex-wrap:wrap;gap:10px}
button{border:1px solid var(--line);border-radius:6px;cursor:pointer;font:inherit;min-height:44px;padding:8px 16px}
.bgdr-primary{background:var(--button);border-color:var(--button);color:var(--button-text)}
.bgdr-secondary{background:var(--raised);color:var(--strong)}
button:disabled{cursor:not-allowed;opacity:.55}
#bgdr-result{margin-top:10px}
@media print{html{background:#fff}:root{--bg:#fff;--surface:#fff;--raised:#fff;--text:#000;--strong:#000;--muted:#444;--line:#999;--accent-text:#00458a;--warn-text:#6b4700;--danger-text:#8f1d17}.bgdr-actions{display:none}}`;

const themeVariables = (tokens: DecisionExportThemeTokens): string => ':root{--bg:' + tokens.bg + ';--surface:' + tokens.surface + ';--raised:' + tokens.raised
  + ';--text:' + tokens.text + ';--strong:' + tokens.strong + ';--muted:' + tokens.muted + ';--line:' + tokens.line + ';--accent-text:' + tokens.accentText
  + ';--warn-text:' + tokens.warnText + ';--danger-text:' + tokens.dangerText + ';--button:' + tokens.button + ';--button-text:' + tokens.buttonText + '}\n';

// @req FR-DEC-017 AC-14
/** The style element of a file in one theme, with a print rule that goes to a light background. */
export const DECISION_EXPORT_CSS: Readonly<Record<DecisionExportTheme, string>> = {
  light: themeVariables(DECISION_EXPORT_THEME_TOKENS.light) + DECISION_EXPORT_RULES,
  dark: themeVariables(DECISION_EXPORT_THEME_TOKENS.dark) + DECISION_EXPORT_RULES,
};

/** The characters a result file name replaces with '-': path and shell marks, controls, bidi controls and white space. */
const FILE_NAME_UNSAFE = String.raw`[<>:"\/\\|?*\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\s]`;

// @req FR-DEC-017 AC-12
// @req FR-MSG-039 AC-8
/** The result file name DR-<n>-결과-<name>.txt, the rule the form script saves with. */
export function decisionResultFileName(id: string, by: string): string {
  const part = (text: string): string => text.replace(new RegExp(FILE_NAME_UNSAFE, 'gu'), '-');
  return part(id) + '-결과-' + part(by.trim()) + '.txt';
}

// @req FR-MSG-039 AC-7
/**
 * The mark only a form script with the send action carries: its send button has the attribute data-<mark>. The room route
 * reads it to tell a current export from an older one, whose result box is also spelled bgdr-result.
 */
export const DECISION_SEND_ACTION_MARK = 'bgdr-send-action';

// @req SEC-DEC-003 AC-3 AC-4 AC-11
// @req FR-DEC-017 AC-8 AC-9 AC-10 AC-11 AC-12 AC-13
// @req FR-MSG-039 AC-5 AC-7
/**
 * The one script of an exported file. It reads the inputs, builds the result text, sets textContent, copies to the
 * clipboard and offers one Blob download; it calls no network API. The answer rules live in bgdrCheck(manifest, state),
 * which has no DOM access, and bgdrResultText writes the bytes formatDecisionResultText writes.
 */
export const DECISION_EXPORT_FORM_SCRIPT = String.raw`'use strict';
var BGDR_MAX_BYTES = 65536;
var BGDR_NOTE_MAX = 2000;
var BGDR_NAME_MAX = 80;
var BGDR_KEY_BRACKETED = ${OPTION_KEY_BRACKETED};
function bgdrKeyMark(key) {
  return BGDR_KEY_BRACKETED.test(key) ? key : '(' + key + ')';
}
function bgdrCount(text) {
  var count = 0;
  for (var ch of text) count += ch ? 1 : 0;
  return count;
}
function bgdrUtf8(text) {
  var out = '';
  for (var ch of text) {
    var code = ch.codePointAt(0);
    if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
    if (code < 0x80) out += String.fromCharCode(code);
    else if (code < 0x800) out += String.fromCharCode(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) out += String.fromCharCode(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else out += String.fromCharCode(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return out;
}
function bgdrFilled(value) {
  return typeof value === 'string' && value.trim() !== '';
}
function bgdrHasText(value) {
  return typeof value === 'string' && value !== '';
}
function bgdrNameProblem(by) {
  var name = String(by).trim();
  if (name === '' || bgdrCount(name) > BGDR_NAME_MAX) return true;
  return /[\u0000-\u001f\u007f-\u009f\u2028\u2029‪-‮⁦-⁩]/.test(name);
}
function bgdrChosen(answer) {
  return (answer.selectedOptionKeys || []).length + (bgdrFilled(answer.otherText) ? 1 : 0);
}
function bgdrAnswerProblem(item, answer) {
  var keys = answer.selectedOptionKeys || [];
  var own = bgdrHasText(answer.otherText);
  if (bgdrHasText(answer.note) && bgdrCount(answer.note) > BGDR_NOTE_MAX) return 'note';
  if (item.type === 'text') {
    if (keys.length > 0 || own) return 'form';
    if (bgdrHasText(answer.text) && item.maxLength !== null && bgdrCount(answer.text) > item.maxLength) return 'maxLength';
    return '';
  }
  if (bgdrHasText(answer.text)) return 'form';
  var offered = item.options.map(function (option) { return option.key; });
  for (var index = 0; index < keys.length; index += 1) {
    if (offered.indexOf(keys[index]) < 0 || keys.indexOf(keys[index]) !== index) return 'option';
  }
  if (own && item.allowOther === false) return 'other';
  if (item.type === 'single' && keys.length + (own ? 1 : 0) > 1) return 'single';
  if (item.type === 'multiple' && item.max !== null && keys.length > item.max) return 'max';
  if (item.type === 'multiple' && item.min !== null && answer.via !== 'deferred') {
    var chosen = bgdrChosen(answer);
    if (chosen > 0 && chosen < item.min) return 'min';
  }
  return '';
}
function bgdrAnswers(item, answer) {
  if (answer.via === 'deferred') return true;
  if (bgdrFilled(answer.text)) return true;
  return bgdrChosen(answer) >= (item.type === 'multiple' && item.min !== null ? item.min : 1);
}
function bgdrCheck(manifest, state) {
  var problems = [];
  var answered = {};
  if (bgdrNameProblem(state.by)) problems.push('name');
  if (bgdrHasText(state.overallNote) && bgdrCount(state.overallNote) > BGDR_NOTE_MAX) problems.push('overallNote');
  for (var index = 0; index < state.answers.length; index += 1) {
    var answer = state.answers[index];
    var item = manifest.items[answer.itemNo - 1];
    if (!item) {
      problems.push('item:' + answer.itemNo + ':form');
      continue;
    }
    var why = bgdrAnswerProblem(item, answer);
    if (why) problems.push('item:' + item.no + ':' + why);
    if (bgdrAnswers(item, answer)) answered[item.no] = true;
  }
  return { ok: problems.length === 0, problems: problems, unanswered: manifest.items.length - Object.keys(answered).length };
}
function bgdrFill(template, values) {
  return template.replace(/\{(\w+)\}/g, function (whole, name) {
    return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : whole;
  });
}
function bgdrTextLimit(item, text, labels) {
  if (item.type !== 'text' || item.maxLength === null) return null;
  var count = bgdrCount(text);
  var over = count > item.maxLength;
  return {
    over: over,
    message: bgdrFill(over ? labels.textOver : labels.textCount, { count: String(count), max: String(item.maxLength), over: String(count - item.maxLength) })
  };
}
function bgdrTextOrNull(value) {
  return value === undefined || value === null || value === '' ? null : value;
}
function bgdrAnswerLine(item, answer, labels) {
  if (!answer) return labels.noAnswer;
  if (answer.via === 'deferred') return labels.later;
  if (item.type === 'text') return answer.text ? '"' + answer.text + '"' : labels.noAnswer;
  var parts = answer.selectedOptionKeys.map(function (key) {
    var label = '';
    for (var index = 0; index < item.options.length; index += 1) {
      if (item.options[index].key === key) {
        label = ' ' + item.options[index].label;
        break;
      }
    }
    return bgdrKeyMark(key) + label;
  });
  if (answer.otherText) parts.push(labels.ownText + answer.otherText);
  return parts.length === 0 ? labels.noAnswer : parts.join(' + ');
}
function bgdrBase64Url(text) {
  return btoa(bgdrUtf8(text)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function bgdrResultText(manifest, state) {
  var labels = manifest.labels;
  var answers = state.answers.map(function (answer) {
    var item = manifest.items[answer.itemNo - 1];
    return {
      itemNo: answer.itemNo,
      itemKey: item && item.key !== undefined ? item.key : null,
      selectedOptionKeys: (answer.selectedOptionKeys || []).slice(),
      otherText: bgdrTextOrNull(answer.otherText),
      text: bgdrTextOrNull(answer.text),
      note: bgdrTextOrNull(answer.note),
      via: answer.via || 'user'
    };
  });
  var overallNote = bgdrTextOrNull(state.overallNote);
  var lines = [
    bgdrFill(labels.summaryHeader, { id: manifest.id, title: manifest.title }),
    bgdrFill(labels.summaryBy, { name: state.by, at: state.at })
  ];
  manifest.items.forEach(function (item) {
    var answer;
    for (var index = 0; index < answers.length; index += 1) {
      if (answers[index].itemNo === item.no) {
        answer = answers[index];
        break;
      }
    }
    lines.push(item.no + '. ' + bgdrAnswerLine(item, answer, labels));
    if (answer && answer.note) lines.push('   ' + labels.note + answer.note);
  });
  if (overallNote !== null) lines.push(labels.overallNote + overallNote);
  lines.push(labels.separator);
  var payload = { v: 1, id: manifest.id, hash: manifest.hash, by: state.by, at: state.at, lang: manifest.lang, answers: answers, overallNote: overallNote };
  lines.push('BGDR1:' + bgdrBase64Url(JSON.stringify(payload)) + ';');
  return lines.join('\n');
}
function bgdrFileNamePart(text) {
  return text.replace(/${FILE_NAME_UNSAFE}/g, '-');
}
(function () {
  if (typeof document === 'undefined') return;
  var block = document.getElementById('bgdr-request');
  var nameField = document.getElementById('bgdr-name');
  var copy = document.getElementById('bgdr-copy');
  var save = document.getElementById('bgdr-save');
  var status = document.getElementById('bgdr-status');
  var result = document.getElementById('bgdr-result');
  var overall = document.getElementById('bgdr-overall');
  if (!block || !nameField || !copy || !save || !status || !result) return;
  var manifest = JSON.parse(block.textContent);
  var labels = manifest.labels;
  var send = null;
  if (window.parent !== window) {
    send = document.createElement('button');
    send.type = 'button';
    send.id = 'bgdr-send';
    send.setAttribute('data-${DECISION_SEND_ACTION_MARK}', '');
    send.className = 'bgdr-primary';
    send.textContent = labels.sendToRoom;
    copy.parentNode.appendChild(send);
  }
  function all(selector) {
    return Array.prototype.slice.call(document.querySelectorAll(selector));
  }
  function one(kind, no) {
    return document.querySelector('[data-bgdr-' + kind + '="' + no + '"]');
  }
  function readState() {
    var answers = [];
    manifest.items.forEach(function (item) {
      var no = item.no;
      var later = one('later', no);
      var noteField = one('note', no);
      var otherBox = one('other', no);
      var otherField = one('other-text', no);
      var textField = one('text', no);
      var isLater = !!(later && later.checked);
      var keys = [];
      var otherText = '';
      var text = '';
      if (!isLater) {
        keys = all('[data-bgdr-option="' + no + '"]').filter(function (box) { return box.checked; }).map(function (box) { return box.value; });
        otherText = otherBox && otherBox.checked && otherField ? otherField.value : '';
        text = textField ? textField.value : '';
      }
      var note = noteField ? noteField.value : '';
      if (!isLater && keys.length === 0 && otherText === '' && text === '' && note === '') return;
      answers.push({ itemNo: no, itemKey: item.key, selectedOptionKeys: keys, otherText: otherText || null, text: text || null, note: note || null, via: isLater ? 'deferred' : 'user' });
    });
    return { by: nameField.value.trim(), at: new Date().toISOString(), answers: answers, overallNote: overall && overall.value ? overall.value : null };
  }
  function reason(problem) {
    var parts = problem.split(':');
    if (parts[0] === 'name') return labels.needName;
    if (parts[0] === 'overallNote' || parts[2] === 'note') return labels.noteTooLong;
    return bgdrFill(labels.itemProblem, { no: parts[1] });
  }
  function size(bytes) {
    return bytes < 1024 ? bytes + ' B' : (bytes / 1024).toFixed(1) + ' KiB';
  }
  var baseline = '';
  function showTextLimits() {
    manifest.items.forEach(function (item) {
      var field = one('text', item.no);
      var counter = one('count', item.no);
      var limit = field && counter ? bgdrTextLimit(item, field.value, labels) : null;
      if (limit === null) return;
      counter.textContent = limit.message;
      if (limit.over) {
        field.setAttribute('aria-invalid', 'true');
        counter.setAttribute('data-bgdr-over', '');
      } else {
        field.removeAttribute('aria-invalid');
        counter.removeAttribute('data-bgdr-over');
      }
    });
  }
  function refresh() {
    showTextLimits();
    var state = readState();
    var verdict = bgdrCheck(manifest, state);
    var text = bgdrResultText(manifest, state);
    var bytes = bgdrUtf8(text).length;
    var ok = verdict.ok && bytes <= BGDR_MAX_BYTES;
    var parts = [];
    if (!verdict.ok) parts.push(reason(verdict.problems[0]));
    if (bytes > BGDR_MAX_BYTES) parts.push(labels.tooLarge);
    parts.push(bgdrFill(labels.remaining, { size: size(Math.max(0, BGDR_MAX_BYTES - bytes)) }));
    parts.push(bgdrFill(labels.unanswered, { count: String(verdict.unanswered) }));
    copy.disabled = !ok;
    save.disabled = !ok;
    if (send) send.disabled = !ok;
    baseline = parts.join(' ');
    status.textContent = baseline;
    return ok ? text : null;
  }
  function announce(message) {
    status.textContent = message + ' ' + baseline;
  }
  function applyLater() {
    manifest.items.forEach(function (item) {
      var later = one('later', item.no);
      var off = !!(later && later.checked);
      all('[data-bgdr-option="' + item.no + '"],[data-bgdr-other="' + item.no + '"],[data-bgdr-other-text="' + item.no + '"],[data-bgdr-text="' + item.no + '"]')
        .forEach(function (field) { field.disabled = off; });
    });
  }
  document.addEventListener('input', refresh);
  document.addEventListener('change', function () {
    applyLater();
    refresh();
  });
  copy.addEventListener('click', function () {
    var text = refresh();
    if (text === null) return;
    function manual() {
      result.hidden = false;
      result.value = text;
      result.focus();
      result.select();
      announce(labels.copyManually);
    }
    var clipboard = navigator.clipboard;
    if (!clipboard || typeof clipboard.writeText !== 'function') {
      manual();
      return;
    }
    try {
      clipboard.writeText(text).then(function () { announce(labels.copied); }, manual);
    } catch (error) {
      manual();
    }
  });
  save.addEventListener('click', function () {
    var text = refresh();
    if (text === null) return;
    var url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    var link = document.createElement('a');
    link.href = url;
    link.download = manifest.id + '-결과-' + bgdrFileNamePart(nameField.value.trim()) + '.txt';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(function () { URL.revokeObjectURL(url); }, 0);
    announce(labels.saved);
  });
  if (send) {
    send.addEventListener('click', function () {
      var text = refresh();
      if (text === null) return;
      window.parent.postMessage({ type: 'bgdr-result', text: text }, '*');
    });
  }
  refresh();
})();`;

// @req SEC-DEC-003 AC-1 AC-3
/** The CSP source of the script, computed from the constant itself. */
export const DECISION_EXPORT_SCRIPT_CSP_SOURCE = "'sha256-" + createHash('sha256').update(DECISION_EXPORT_FORM_SCRIPT, 'utf8').digest('base64') + "'";

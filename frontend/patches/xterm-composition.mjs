// @req FR-BGSTAB-039
// Patches the composition helper of @xterm/xterm 6.0.0 in lib/xterm.js and lib/xterm.mjs.
//
// xterm sends a committed composition from a setTimeout(0) and keeps the pending send in one
// boolean (xtermjs/xterm.js#6089). When the page delays its timers -- many terminals each
// arming write and snapshot timers -- that timer runs after the next compositionend, and a
// Korean syllable goes out twice or not at all. A key that ends a composition at once (a
// digit) reads the end that compositionupdate records from another delayed timer, so the
// syllable can be lost there too (#6250).
//
// The patch keeps how far into the helper textarea it has sent (_sentUpTo) and how many
// delayed sends are pending (_pendingSends). Every send goes from _sentUpTo to a boundary and
// moves _sentUpTo there, so timers that run late or out of order can neither repeat a range
// nor skip one. A key that ends a composition at once reads the textarea's current length.
//
// The bundles are one long line each, so a patch-package diff would be over 1 MB; this
// script rewrites the one class instead. It runs from postinstall, refuses any other xterm
// version, and does nothing when the bundles are already patched. Remove it, and unpin the
// version in package.json, once upstream ships a fix for #6089.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PATCHED_XTERM_VERSION = '6.0.0';
// Bump when the replacement below changes, so an install patched by an older revision is noticed.
export const PATCH_REVISION = 9;
export const PATCH_MARKER = `_bgPatchRevision(){return ${PATCH_REVISION}}`;

const XTERM_DIR = fileURLToPath(new URL('../node_modules/@xterm/xterm/', import.meta.url));
const BUNDLES = ['lib/xterm.js', 'lib/xterm.mjs'];

function fail(message) {
  throw new Error(`[xterm-composition] ${message}`);
}

/** Returns the bundle source with the composition helper replaced. */
export function patchBundle(source, name) {
  if (source.includes(PATCH_MARKER)) return source;
  if (source.includes('this._sentUpTo')) {
    fail(`${name}: patched by an older revision of this script; delete node_modules/@xterm/xterm and run npm install again`);
  }

  const ctorOld = 'this._compositionPosition={start:0,end:0},this._dataAlreadySent=""}';
  if (source.split(ctorOld).length !== 2) fail(`${name}: CompositionHelper constructor not found exactly once`);
  let s = source.replace(ctorOld, 'this._compositionPosition={start:0,end:0},this._dataAlreadySent="",this._sentUpTo=0,this._pendingSends=0,this._flushEpoch=0,this._textarea._bgCompositionHelper=this}');

  const start = s.indexOf('compositionstart(){this._isComposing=!0');
  if (start < 0) fail(`${name}: compositionstart not found`);
  const endMatch = /updateCompositionElements\(\w\)\{if\(this\._is/g;
  endMatch.lastIndex = start;
  const end = endMatch.exec(s);
  if (!end) fail(`${name}: updateCompositionElements not found after compositionstart`);
  const old = s.slice(start, end.index);

  const update = /compositionupdate\(\w\)\{.*?\}\)?,0\)\}/.exec(old);
  if (!update) fail(`${name}: compositionupdate not found`);
  const del = /triggerDataEvent\(`\$\{([\w.]+)\}`,!0\)/.exec(old);
  if (!del) fail(`${name}: the DEL constant of _handleAnyTextareaChanges not found`);
  if (!old.includes('this._isSendingComposition')) fail(`${name}: the class does not look like xterm ${PATCHED_XTERM_VERSION}`);

  const replacement = [
    // A composition that starts after every earlier one was sent starts a fresh range.
    'compositionstart(){this._isComposing=!0,this._clampSent(),',
    '0===this._pendingSends&&(this._sentUpTo=this._textarea.value.length),',
    'this._compositionPosition.start=this._textarea.value.length,',
    'this._compositionView.textContent="",this._dataAlreadySent="",',
    'this._compositionView.classList.add("active")}',
    update[0],
    'compositionend(){this._finalizeComposition(!0)}',
    // xterm empties the textarea right after handling Enter or Ctrl+C, and on blur; the next
    // key is the first chance to see that, before the IME inserts anything new.
    'keydown(e){if(this._bgEndKey=229===e.keyCode&&this._isComposing,this._clampSent(),this._isComposing||this._pendingSends>0){',
    'if(20===e.keyCode||229===e.keyCode)return!1;',
    'if(16===e.keyCode||17===e.keyCode||18===e.keyCode)return!1;',
    'this._finalizeComposition(!1)}',
    'return 229!==e.keyCode||(this._handleAnyTextareaChanges(),!1)}',
    // xterm clears the textarea on Enter, Ctrl+C and blur; never point past its end.
    '_clampSent(){this._sentUpTo>this._textarea.value.length&&(this._sentUpTo=this._textarea.value.length)}',
    '_sendUpTo(e){if(this._clampSent(),e>this._sentUpTo){',
    'const t=this._textarea.value.substring(this._sentUpTo,e);',
    'this._sentUpTo=e,this._coreService.triggerDataEvent(t,!0)}}',
    '_finalizeComposition(e){if(this._compositionView.classList.remove("active"),this._isComposing=!1,e)',
    'this._pendingSends++,setTimeout((()=>{this._pendingSends--,',
    'this._sendUpTo(this._isComposing?this._compositionPosition.start:this._textarea.value.length)}),0);',
    // A key that ends the composition at once sends everything typed so far. xterm then clears
    // the textarea for Enter and Ctrl+C, so a timer armed before this must not read the
    // shorter value as the user deleting a character.
    'else this._flushEpoch++,this._sendUpTo(this._textarea.value.length)}',
    // A character the IME inserts without composing (a digit or Space in Hangul mode) is a
    // delayed send too: it counts as pending, so a later key or composition cannot move
    // _sentUpTo past it before it goes out.
    '_handleAnyTextareaChanges(){const e=this._textarea.value,n=this._flushEpoch;',
    'this._clampSent(),0===this._pendingSends&&(this._sentUpTo=e.length),this._pendingSends++,',
    'setTimeout((()=>{if(this._pendingSends--,!this._isComposing){const t=this._textarea.value;',
    // Growth is new input. So is anything after a flush: the textarea it compares with is gone,
    // and characters typed since then may have no timer of their own.
    'if(t.length>e.length||n!==this._flushEpoch)return void this._sendUpTo(t.length);',
    `t.length<e.length?(this._coreService.triggerDataEvent(\`\${${del[1]}}\`,!0),this._clampSent()):`,
    't.length===e.length&&t!==e&&(this._coreService.triggerDataEvent(t,!0),this._sentUpTo=t.length)}}),0)}',
    // Paste and blur empty the textarea (#261): send what is pending first, as a key that ends
    // the composition at once would.
    '_bgFlush(){(this._isComposing||this._pendingSends>0)&&this._finalizeComposition(!1)}',
    // xterm sends a typed character itself from keypress (not yet in the textarea, e = 0) or from
    // an insertText input (already at its end, e = its length). A Windows Korean IME ends a
    // composition on Space and passes the Space on that way, while the commit timer is pending:
    // send the syllable first and count the character as sent, or the timer sends it again.
    // Returns true when keypress must not insert the character into the textarea.
    '_bgTyped(e){if(this._clampSent(),!this._isComposing&&0===this._pendingSends)return!1;',
    'this._compositionView.classList.remove("active"),this._isComposing=!1,this._flushEpoch++,',
    'this._sendUpTo(this._textarea.value.length-e),this._sentUpTo=this._textarea.value.length;return!0}',
    // An insertText xterm leaves to this helper (its keydown was seen). When the key that ended
    // the composition inserts its character after the commit timer already ran, nothing is
    // pending to send it, and it was lost: send it here. Only for a 229 key that ended a
    // composition, so the iOS and Safari paths, which send their own edits, are untouched.
    // A commit still pending goes first, and the character goes now rather than with the timer:
    // a page listener that sends text xterm has not sent (iOS) would otherwise send it first.
    '_bgInserted(e){if(!e.data||"insertText"!==e.inputType)return;const t=this._bgEndKey;this._bgEndKey=!1,',
    't&&!this._isComposing&&(this._bgTyped(e.data.length)||(this._clampSent(),this._sentUpTo=this._textarea.value.length),',
    'this._coreService.triggerDataEvent(e.data,!0))}',
    `_bgPatchRevision(){return ${PATCH_REVISION}}`,
  ].join('');

  s = s.slice(0, start) + replacement + s.slice(end.index);

  // xterm's paste(): send any pending composition before the pasted text, then clear.
  const pasteSite = /(\w+)\.triggerDataEvent\((\w+),!0\),(\w+)\.value=""\}/g;
  const pasteMatches = [...s.matchAll(pasteSite)];
  if (pasteMatches.length !== 1) fail(`${name}: paste() not found exactly once (${pasteMatches.length})`);
  s = s.replace(pasteSite, '$3._bgCompositionHelper?._bgFlush(),$1.triggerDataEvent($2,!0),$3.value=""}');

  // The textarea's blur handler clears it too.
  const blurOld = '_handleTextAreaBlur(){this.textarea.value=""';
  if (s.split(blurOld).length !== 2) fail(`${name}: _handleTextAreaBlur not found exactly once`);
  s = s.replace(blurOld, '_handleTextAreaBlur(){this._compositionHelper?._bgFlush(),this.textarea.value=""');

  // keypress: send a pending composition first, and then keep the character out of the textarea.
  const keyPressSite = /(_keyPress\((\w)\)\{let \w;[^}]*?if\(this\.cancel\(\2)\)/g;
  const keyPressMatches = [...s.matchAll(keyPressSite)];
  if (keyPressMatches.length !== 1) fail(`${name}: _keyPress not found exactly once (${keyPressMatches.length})`);
  s = s.replace(keyPressSite, '$1,this._compositionHelper?._bgTyped(0))');

  // insertText input: the character is already in the textarea when xterm sends it.
  const inputSite = /(_inputEvent\((\w)\)\{if\(\2\.data&&[^}]*?(?:let|const) (\w)=\2\.data;return )(this\.coreService\.triggerDataEvent\(\3,!0\))/g;
  const inputMatches = [...s.matchAll(inputSite)];
  if (inputMatches.length !== 1) fail(`${name}: _inputEvent not found exactly once (${inputMatches.length})`);
  s = s.replace(inputSite, '$1this._compositionHelper?._bgTyped($3.length),$4');

  // Every keydown starts without the end of a composition. The helper's keydown sets it again, but
  // a key the page keeps from xterm (an iOS Hangul jamo) never reaches the helper.
  const keyDownSite = /_keyDown\((\w)\)\{if\(this\._keyDownHandled=!1,this\._keyDownSeen=!0,/g;
  const keyDownMatches = [...s.matchAll(keyDownSite)];
  if (keyDownMatches.length !== 1) fail(`${name}: _keyDown not found exactly once (${keyDownMatches.length})`);
  s = s.replace(keyDownSite, '_keyDown($1){if(this._keyDownHandled=!1,this._keyDownSeen=!0,this._compositionHelper&&(this._compositionHelper._bgEndKey=!1),');

  // The insertText xterm does not send itself: a keypress already sent it, or the helper must.
  const inputTail = /(_inputEvent\((\w)\)\{[^]{0,400}?,this\.cancel\(\2\),!0\})return!1\}/g;
  const tailMatches = [...s.matchAll(inputTail)];
  if (tailMatches.length !== 1) fail(`${name}: the end of _inputEvent not found exactly once (${tailMatches.length})`);
  s = s.replace(inputTail, '$1return this._keyPressHandled||this.optionsService.rawOptions.screenReaderMode||this._compositionHelper?._bgInserted($2),!1}');
  return s;
}

function main() {
  const pkg = JSON.parse(readFileSync(`${XTERM_DIR}package.json`, 'utf8'));
  if (pkg.version !== PATCHED_XTERM_VERSION) {
    fail(`installed @xterm/xterm is ${pkg.version}; this patch is for ${PATCHED_XTERM_VERSION}. `
      + 'Check whether upstream fixed #6089, then update or remove patches/xterm-composition.mjs.');
  }
  for (const bundle of BUNDLES) {
    const path = `${XTERM_DIR}${bundle}`;
    const source = readFileSync(path, 'utf8');
    const patched = patchBundle(source, bundle);
    if (patched === source) {
      console.log(`[xterm-composition] ${bundle}: already patched`);
      continue;
    }
    writeFileSync(path, patched, 'utf8');
    console.log(`[xterm-composition] ${bundle}: patched`);
  }
}

// Compare real paths: under a junction, subst drive or symlink the two spellings differ, and a
// plain comparison would skip the patch without a word.
function isRunDirectly() {
  return Boolean(process.argv[1]) && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
}

if (isRunDirectly()) main();

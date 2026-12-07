// FR-MSG-033 AC-10 AC-11, FR-MSG-035 AC-9 AC-10, FR-MSG-031 AC-8: what a file card and a photo grid show, as plain data.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cardState, failureLine, fetchedState, formatFileSize, photoSource, splitAttachments, typeMark } from '../../src/components/Messenger/attachmentView.ts';
import type { RoomAttachment } from '../../src/components/Messenger/messengerTypes.ts';

const ID = 'a'.repeat(64);
const photo = (state?: RoomAttachment['state'], thumb: string | undefined = '/9j/AAAA'): RoomAttachment =>
  ({ id: ID, name: 'p.jpg', size: 2048, mime: 'image/jpeg', kind: 'image', width: 4, height: 3, ...(thumb === undefined ? {} : { thumb }), ...(state === undefined ? {} : { state }) });
const doc = (state?: RoomAttachment['state']): RoomAttachment =>
  ({ id: 'b'.repeat(64), name: 'report.final.pdf', size: 5 * 1024 * 1024, mime: 'application/octet-stream', kind: 'file', ...(state === undefined ? {} : { state }) });

test('FR-MSG-033 AC-11 FR-MSG-035 AC-9 AC-10: the card state follows the server view, and a row without one is uploading', () => {
  assert.equal(cardState(doc()), 'uploading');
  assert.equal(cardState(doc('here')), 'available');
  assert.equal(cardState(doc('not-here')), 'not-here');
  assert.equal(cardState(doc('removed')), 'removed');
  assert.equal(cardState(doc('unavailable')), 'unavailable');
});

test('FR-MSG-033 AC-10: a preview is only ever a data:image/jpeg source made from base64', () => {
  assert.equal(photoSource('/9j/AA+b=='), 'data:image/jpeg;base64,/9j/AA+b==');
  assert.equal(photoSource(undefined), null);
  assert.equal(photoSource(''), null);
  assert.equal(photoSource('x" onerror="alert(1)'), null);
  assert.equal(photoSource('javascript:alert(1)'), null);
});

test('FR-MSG-033 AC-10 AC-11: images with a preview go to the grid in order; the rest are file cards', () => {
  const { thumb: _thumb, ...noThumb } = photo('here');
  const split = splitAttachments([photo('here'), doc('here'), noThumb]);
  assert.deepEqual(split.photos.map((file) => file.name), ['p.jpg']);
  assert.deepEqual(split.files.map((file) => file.kind), ['file', 'image']);
});

test('FR-MSG-033 AC-11: a card shows the size and a short type mark', () => {
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(2048), '2 KB');
  assert.equal(formatFileSize(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatFileSize(3 * 1024 ** 3), '3.0 GB');
  assert.equal(typeMark('report.final.pdf'), 'PDF');
  assert.equal(typeMark('archive.tar.gz'), 'GZ');
  assert.equal(typeMark('Makefile'), 'FILE');
  assert.equal(typeMark('weird.longextension'), 'FILE');
});

test('FR-MSG-031 AC-8: FILE_TOO_LARGE_FOR_ROOM names the limit of the keeping PC in MB; other codes use their catalog line', () => {
  assert.deepEqual(failureLine({ code: 'FILE_TOO_LARGE_FOR_ROOM', limitBytes: 50 * 1024 * 1024 }), { key: 'messenger.attachment.tooLargeForRoom', params: { size: '50 MB' } });
  assert.deepEqual(failureLine({ code: 'FILE_NOT_FOUND' }), { key: 'messenger.error.FILE_NOT_FOUND', params: {} });
  assert.deepEqual(failureLine({ code: 'SOMETHING_NEW' }), { key: 'messenger.delivery.failed', params: {} });
});

test("FR-MSG-036 AC-5 AC-8: a file on another PC is remote and can be saved; one above this PC's limit is too-large", () => {
  assert.equal(cardState(doc('remote')), 'remote');
  assert.equal(cardState(doc('too-large')), 'too-large');
  assert.equal(cardState(photo('remote')), 'remote');
});

test('FR-MSG-036 AC-6 AC-7 AC-8: the answer of a fetch decides what the card shows next', () => {
  assert.equal(fetchedState('FILE_UNAVAILABLE'), 'off');
  assert.equal(fetchedState('FILE_TOO_LARGE'), 'too-large');
  assert.equal(fetchedState('FILE_NOT_ON_THIS_PC'), 'not-here');
  assert.equal(fetchedState('FILE_REMOVED'), 'removed');
  assert.equal(fetchedState('STORAGE_UNAVAILABLE'), 'unavailable');
  assert.equal(fetchedState('INTERNAL_ERROR'), null, 'any other failure keeps the card and shows the error line');
  assert.equal(fetchedState(undefined), null);
});

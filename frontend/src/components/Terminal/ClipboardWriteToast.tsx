import './InputDiscardedToast.css';
import { t } from '../../i18n/i18n.ts';

const PREVIEW_CHARS = 60;

// One line: line breaks, control characters and direction overrides become spaces.
function previewOf(text: string): string {
  const line = text.replace(/[\p{C}\s]+/gu, ' ').trim();
  const chars = Array.from(line.slice(0, PREVIEW_CHARS * 2 + 2));
  return chars.length > PREVIEW_CHARS ? `${chars.slice(0, PREVIEW_CHARS).join('')}…` : line;
}

interface Props {
  tabName: string;
  text: string;
}

/**
 * Terminal output changed the clipboard through OSC 52: says which tab did it and shows the
 * beginning of the text. A copy the user makes never shows this.
 */
// @req SEC-BGSTAB-015 AC-1
export function ClipboardWriteToast({ tabName, text }: Props) {
  return (
    <div className="input-discarded-toast clipboard-write-toast" role="status" data-testid="clipboard-write-toast">
      <span className="clipboard-write-toast__tab">{t('terminal.clipboardWritten', { tab: tabName })}</span>
      <span className="input-discarded-toast__count clipboard-write-toast__preview">{previewOf(text)}</span>
    </div>
  );
}

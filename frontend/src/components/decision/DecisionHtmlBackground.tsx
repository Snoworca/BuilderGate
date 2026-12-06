// SEC-DEC-004 AC-1 AC-9, FR-DEC-011 AC-14: the frame an agent HTML background shows in, as tall as the document it holds.
import { useContext, useEffect, useRef, useState } from 'react';
import { t } from '../../i18n/i18n.ts';
import { DECISION_HTML_FRAME_SANDBOX, readDecisionHtmlHeight } from './decisionHtmlFrame.ts';
import { DecisionThemeContext } from './useDecisionTheme.ts';

// @req SEC-DEC-004 AC-1 AC-9
// @req FR-DEC-011 AC-14
/** src is the frame route address of a document the server built; the frame name carries the theme the height script starts in. */
export function DecisionHtmlBackground({ src }: { src: string }) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const theme = useContext(DecisionThemeContext) ?? 'light';
  const [height, setHeight] = useState<number | null>(null);

  useEffect(() => {
    const frame = frameRef.current;
    const host = frame?.ownerDocument.defaultView;
    if (!frame || !host) return undefined;
    const onMessage = (event: MessageEvent) => {
      const next = readDecisionHtmlHeight(event, frame.contentWindow);
      if (next !== null) setHeight(next);
    };
    host.addEventListener('message', onMessage);
    return () => host.removeEventListener('message', onMessage);
  }, []);

  const shownTheme = useRef(theme);
  useEffect(() => {
    if (shownTheme.current === theme) return;
    shownTheme.current = theme;
    frameRef.current?.contentWindow?.postMessage({ type: 'bgdr-theme', theme }, '*');
  }, [theme]);

  return (
    <iframe
      ref={frameRef}
      className="decision-background-html"
      sandbox={DECISION_HTML_FRAME_SANDBOX}
      src={src}
      name={theme}
      title={t('decision.background.htmlFrameTitle')}
      style={height === null ? undefined : { height: height + 'px' }}
    />
  );
}

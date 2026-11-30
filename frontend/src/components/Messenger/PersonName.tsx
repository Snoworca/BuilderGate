// FR-MSG-021 AC-2: a person's saved name with the node name faint beside it, or the node name alone.
// @req FR-MSG-021 AC-2
import { personLabel } from './messengerNames.ts';
import { useMessengerNames } from './messengerNamesContext.ts';

export function PersonName({ node, bold = false, className }: { node: string; bold?: boolean; className?: string }) {
  const { labels } = useMessengerNames();
  const label = personLabel(labels, node);
  const Name = bold ? 'b' : 'span';
  return (
    <span className={className}>
      <Name>{label ?? node}</Name>
      {label !== null && <span className="msgr-faint msgr-name-hint">{node}</span>}
    </span>
  );
}

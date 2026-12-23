type StringRecord = Record<string, unknown>;

export function buildMcpGatewayDeliveryResponse(result: unknown): StringRecord {
  const record = asRecord(result);
  const accepted = record.accepted === true;
  return {
    ok: accepted,
    accepted,
    status: accepted ? 'delivered' : 'failed',
    code: accepted ? undefined : record.code ?? 'DELIVERY_FAILED',
    auditId: record.auditId,
    ...pickMcpGatewayFailureFields(record),
  };
}

/** typed; held: the server types it itself once the main conversation is shown again; unentered: the text is typed but its Enter was refused; refused: nothing is typed. */
export type InputOutcome = 'typed' | 'held' | 'unentered' | 'refused';

// @req FR-SBOARD-008 AC-8
export function inputOutcomeOf(result: StringRecord): InputOutcome {
  if (result.ok === true) return result.status === 'held' ? 'held' : 'typed';
  return result.textWritten === true ? 'unentered' : 'refused';
}

function pickMcpGatewayFailureFields(result: StringRecord): StringRecord {
  if (result.accepted === true && result.ok !== false && result.status !== 'failed') {
    return {};
  }
  const fields: StringRecord = {};
  for (const key of ['message', 'details', 'fieldErrors', 'textWritten']) {
    if (result[key] !== undefined) {
      fields[key] = result[key];
    }
  }
  return fields;
}

function asRecord(value: unknown): StringRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as StringRecord : {};
}

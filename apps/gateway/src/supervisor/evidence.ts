import { createPublicKey, verify } from 'node:crypto';

export type SupervisorEvidenceType = 'resource_prepared' | 'launch_gate_closed' | 'resource_group_closed' | 'process_started' | 'process_stopped';

export interface SignedSupervisorEvidence {
  version: 1;
  executionId: string;
  evidenceType: SupervisorEvidenceType;
  createdAt: number;
  payload: Record<string, unknown>;
  signature: string;
}

export interface SignedSupervisorProbeReport {
  version: 1;
  probeId: string;
  createdAt: number;
  checks: Record<string, boolean>;
  signature: string;
}

export function canonicalJson(value: unknown): string {
  if (typeof value === 'number') {
    // JSON.stringify turns NaN/Infinity into null, which would let distinct payloads
    // share one signed digest.
    if (!Number.isFinite(value)) throw new TypeError('Signed payload numbers must be finite.');
    return JSON.stringify(value);
  }
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
}

export function supervisorEvidenceSigningBytes(
  executionId: string,
  evidenceType: SupervisorEvidenceType,
  createdAt: number,
  payload: Record<string, unknown>,
): Buffer {
  return Buffer.from(canonicalJson({ version: 1, executionId, evidenceType, createdAt, payload }));
}

export function supervisorProbeSigningBytes(report: Omit<SignedSupervisorProbeReport, 'signature'>): Buffer {
  return Buffer.from(canonicalJson(report));
}

export function verifySignedSupervisorProbeReport(report: SignedSupervisorProbeReport, publicKeyBase64: string): boolean {
  if (!report || report.version !== 1 || typeof report.probeId !== 'string' || !report.probeId.trim()
    || !Number.isSafeInteger(report.createdAt) || report.createdAt < 0 || !report.checks
    || typeof report.checks !== 'object' || Array.isArray(report.checks)
    || Object.values(report.checks).some((value) => typeof value !== 'boolean')) return false;
  const key = parseSupervisorPublicKey(publicKeyBase64);
  if (!key) return false;
  const signature = Buffer.from(report.signature, 'base64');
  if (!signature.length || signature.toString('base64') !== report.signature) return false;
  const unsigned = { version: report.version, probeId: report.probeId, createdAt: report.createdAt, checks: report.checks };
  try { return verify(null, supervisorProbeSigningBytes(unsigned), key, signature); }
  catch { return false; }
}

export function parseSupervisorPublicKey(encoded: string): ReturnType<typeof createPublicKey> | undefined {
  try {
    const der = Buffer.from(encoded, 'base64');
    if (!der.length || der.toString('base64') !== encoded) return undefined;
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? key : undefined;
  } catch { return undefined; }
}

export function verifySignedSupervisorEvidence(evidence: SignedSupervisorEvidence, publicKeyBase64: string): boolean {
  if (!evidence || evidence.version !== 1 || typeof evidence.executionId !== 'string' || !evidence.executionId.trim()
    || !['resource_prepared', 'launch_gate_closed', 'resource_group_closed', 'process_started', 'process_stopped'].includes(evidence.evidenceType)
    || !Number.isSafeInteger(evidence.createdAt) || evidence.createdAt < 0
    || !evidence.payload || typeof evidence.payload !== 'object' || Array.isArray(evidence.payload)
    || typeof evidence.signature !== 'string') return false;
  const key = parseSupervisorPublicKey(publicKeyBase64);
  if (!key) return false;
  const signature = Buffer.from(evidence.signature, 'base64');
  if (!signature.length || signature.toString('base64') !== evidence.signature) return false;
  try {
    return verify(null, supervisorEvidenceSigningBytes(evidence.executionId, evidence.evidenceType,
      evidence.createdAt, evidence.payload), key, signature);
  } catch { return false; }
}

export function verifySignedSupervisorReceipt(receipt: Record<string, unknown>, publicKeyBase64: string): boolean {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)
    || typeof receipt.signature !== 'string' || !receipt.signature) return false;
  const key = parseSupervisorPublicKey(publicKeyBase64);
  if (!key) return false;
  const unsigned = { ...receipt };
  delete unsigned.signature;
  const signature = Buffer.from(receipt.signature, 'base64');
  if (!signature.length || signature.toString('base64') !== receipt.signature) return false;
  try { return verify(null, Buffer.from(canonicalJson(unsigned)), key, signature); }
  catch { return false; }
}


import type { DatabaseSync } from 'node:sqlite';
import type { GatewayStore } from './sqlite-store.js';
import {
  encodeStorageWriteResult,
  parseStorageWriteRequest,
  parseStorageWriteResult,
  type StorageWriteRequest,
} from './async-writer-protocol.js';

type StoredCommand = {
  operation: string;
  payloadSha256: string;
  resultJson: string;
  dataEpoch: string | null;
  eventId: number | null;
};

export class StorageWriteCommandProcessor {
  readonly #handlers = new Map<string, {
    parsePayload(value: unknown): unknown;
    execute(database: DatabaseSync, payload: unknown): unknown;
  }>();

  constructor(private readonly store: GatewayStore) {}

  register<Payload>(
    operation: string,
    parsePayload: (value: unknown) => Payload,
    execute: (database: DatabaseSync, payload: Payload) => unknown,
  ): void {
    if (!/^[a-z][a-z0-9._-]{0,127}$/.test(operation)) throw new TypeError('Storage command name is invalid.');
    if (this.#handlers.has(operation)) throw new Error('Storage command is already registered.');
    this.#handlers.set(operation, {
      parsePayload,
      execute: (database, payload) => execute(database, payload as Payload),
    });
  }

  validateFrame(frame: string): StorageWriteRequest {
    const request = parseStorageWriteRequest(frame);
    const handler = this.#handlers.get(request.operation);
    if (!handler) throw new Error('storage_operation_not_allowed');
    handler.parsePayload(request.payload);
    return request;
  }

  executeFrame(frame: string): string {
    const request = parseStorageWriteRequest(frame);
    const handler = this.#handlers.get(request.operation);
    if (!handler) throw new Error('storage_operation_not_allowed');
    const payload = handler.parsePayload(request.payload);
    let committed = false;
    const resultFrame = this.store.transaction((database) => {
      const prior = database.prepare('SELECT operation,payload_sha256 AS payloadSha256,result_json AS resultJson,data_epoch AS dataEpoch,event_id AS eventId FROM storage_commit_ledger WHERE operation_id=?')
        .get(request.operationId) as StoredCommand | undefined;
      if (prior) {
        if (prior.operation !== request.operation || prior.payloadSha256 !== request.payloadSha256) {
          throw new Error('operation_id_payload_mismatch');
        }
        let result: unknown;
        try { result = JSON.parse(prior.resultJson) as unknown; }
        catch (error) { throw new Error('storage_commit_ledger_result_invalid', { cause: error }); }
        const eventCursor = prior.eventId === null ? undefined : {
          dataEpoch: String(prior.dataEpoch),
          eventId: Number(prior.eventId),
        };
        return encodeStorageWriteResult({
          protocolVersion: 1, operationId: request.operationId, outcome: 'committed', result,
          ...(eventCursor ? { eventCursor } : {}),
        });
      }

      const previousEventId = Number(database.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get()?.id ?? 0);
      const result = handler.execute(database, payload);
      const eventId = Number(database.prepare('SELECT COALESCE(MAX(id),0) AS id FROM events').get()?.id ?? 0);
      let eventCursor: { dataEpoch: string; eventId: number } | undefined;
      if (eventId > previousEventId) {
        const epochRaw = database.prepare("SELECT value FROM system_state WHERE state_key='data_epoch'").get()?.value;
        if (typeof epochRaw !== 'string') throw new Error('storage_data_epoch_missing');
        let dataEpoch: unknown;
        try { dataEpoch = JSON.parse(epochRaw) as unknown; }
        catch (error) { throw new Error('storage_data_epoch_invalid', { cause: error }); }
        if (typeof dataEpoch !== 'string') throw new Error('storage_data_epoch_invalid');
        eventCursor = { dataEpoch, eventId };
      }

      // Validate and normalize the exact response before COMMIT so a bounded-result
      // failure rolls the domain mutation back instead of leaving an unacknowledgeable commit.
      const responseFrame = encodeStorageWriteResult({
        protocolVersion: 1, operationId: request.operationId, outcome: 'committed', result,
        ...(eventCursor ? { eventCursor } : {}),
      });
      const response = parseStorageWriteResult(responseFrame);
      database.prepare('INSERT INTO storage_commit_ledger (operation_id,operation,payload_sha256,result_json,data_epoch,event_id,committed_at) VALUES (?,?,?,?,?,?,?)')
        .run(
          request.operationId, request.operation, request.payloadSha256, JSON.stringify(response.result),
          eventCursor?.dataEpoch ?? null, eventCursor?.eventId ?? null, Date.now(),
        );
      this.beforeCommit(request);
      committed = true;
      return responseFrame;
    });
    if (committed) this.afterCommit(request, resultFrame);
    return resultFrame;
  }

  protected beforeCommit(_request: StorageWriteRequest): void {}

  protected afterCommit(_request: StorageWriteRequest, _responseFrame: string): void {
    // The transport sends the ACK only after executeFrame returns.
  }
}

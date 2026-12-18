import { randomUUID } from 'node:crypto';
import { GatewayError } from '../api/errors';
import type { CreateSecretRequest, SecretRef, UpdateSecretRequest } from '../api/schemas';
import type { SecretRow, StateStore } from '../state/StateStore';

export interface SecretServiceDeps {
  store: StateStore;
  clock: () => Date;
}

// Explicit mapping keeps the stored value out of every response.
export function toSecretRef(row: SecretRow): SecretRef {
  return { id: row.id, name: row.name };
}

export class SecretService {
  constructor(private readonly deps: SecretServiceDeps) {}

  create(request: CreateSecretRequest): SecretRef {
    const { store, clock } = this.deps;
    if (store.getSecretByName({ tenant: request.tenant, name: request.name }) !== undefined) {
      throw new GatewayError('conflict', 'A secret with this name already exists for the tenant');
    }
    const row: SecretRow = {
      id: `${request.tenant}.${randomUUID()}`,
      tenant: request.tenant,
      name: request.name,
      value: request.value,
      hosts_json: request.hosts,
      created_at: clock().toISOString(),
    };
    store.insertSecret(row);
    return toSecretRef(row);
  }

  update({ id, request }: { id: string; request: UpdateSecretRequest }): SecretRef {
    const row = this.require(id);
    const updated: SecretRow = { ...row, hosts_json: request.hosts, value: request.value ?? row.value };
    this.deps.store.updateSecret(updated);
    return toSecretRef(updated);
  }

  delete(id: string): void {
    this.require(id);
    this.deps.store.deleteSecret(id);
  }

  private require(id: string): SecretRow {
    const row = this.deps.store.getSecret(id);
    if (row === undefined) {
      throw new GatewayError('not_found', 'Secret not found');
    }
    return row;
  }
}

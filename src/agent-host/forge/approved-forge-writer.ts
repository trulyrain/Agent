import { AgentHostError } from "../errors";
import {
  DurableForgeJournalV8,
  type ForgeActionRecord,
  type ReserveForgeActionInput,
} from "./durable-forge-journal-v8";
import {
  isExecutableForgeAction,
  type ForgeWriteAction,
  type ForgeWriteAdapter,
} from "./forge-write-contract";

export class ApprovedForgeWriter {
  constructor(
    private readonly journal: DurableForgeJournalV8,
    private readonly adapter: ForgeWriteAdapter,
  ) {}

  async execute(
    input: ReserveForgeActionInput,
  ): Promise<ForgeActionRecord> {
    if (
      input.connectionId !== this.adapter.connection.connectionId ||
      input.connectionRevision !== this.adapter.connection.revision ||
      input.forgeKind !== this.adapter.connection.kind
    ) {
      throw new AgentHostError(
        "forge_connection_mismatch",
        "The selected Forge adapter does not match the approved action.",
        409,
      );
    }
    const action = input.action;
    if (!isExecutableForgeAction(action)) {
      throw new AgentHostError(
        "forge_protected_action_disabled",
        "Merge, deploy, and delete are disabled in AC-04C.",
        403,
      );
    }
    let record = this.journal.reserve(input);
    if (record.state === "applied") return record;
    if (
      record.state === "executing" ||
      record.state === "reconcile-required"
    ) {
      return this.reconcile(record, action, input.timestamp);
    }
    record = this.journal.begin(
      record.actionId,
      record.version,
      input.timestamp,
    );
    try {
      const receipt = await this.adapter.execute(
        action,
        record.correlationKey,
      );
      return this.journal.applied(
        record.actionId,
        record.version,
        receipt,
        input.timestamp,
      );
    } catch (error) {
      this.journal.requireReconciliation(
        record.actionId,
        record.version,
        "remote_result_unknown",
        input.timestamp,
      );
      throw error;
    }
  }

  async reconcile(
    record: ForgeActionRecord,
    action: ForgeWriteAction,
    timestamp: string,
  ): Promise<ForgeActionRecord> {
    if (!isExecutableForgeAction(action)) {
      throw new AgentHostError(
        "forge_protected_action_disabled",
        "This protected action cannot be reconciled.",
        403,
      );
    }
    const receipt = await this.adapter.reconcile(
      action,
      record.correlationKey,
    );
    if (!receipt) return record;
    return this.journal.applied(
      record.actionId,
      record.version,
      receipt,
      timestamp,
    );
  }
}

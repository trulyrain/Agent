import { AgentHostDatabase } from "../database";
import { AgentHostIntegrityError } from "../errors";
import type { OrchestrationHostCommand } from "./orchestration-host-protocol";

export class OrchestrationHostRuntime {
  constructor(private readonly database: AgentHostDatabase) {}

  command(
    command: OrchestrationHostCommand,
    idempotencyKey: string,
  ): unknown {
    return this.database.executeIdempotentHostCommand(
      "orchestration.command",
      idempotencyKey,
      command,
      () => this.apply(command),
    );
  }

  snapshot(runId: string) {
    return this.database.orchestrationJournalV8().snapshot(runId);
  }

  threadHistory(threadId: string) {
    return this.database
      .orchestrationJournalV8()
      .threadHistory(threadId);
  }

  recover(timestamp: string) {
    return this.database
      .orchestrationJournalV8()
      .interruptActiveOnRestart(timestamp);
  }

  private apply(command: OrchestrationHostCommand): unknown {
    const journal = this.database.orchestrationJournalV8();
    switch (command.kind) {
      case "run.create":
        journal.createRun(command);
        return journal.snapshot(command.runId);
      case "plan.propose":
        return journal.proposePlan(command.plan, command.timestamp);
      case "plan.approve":
        journal.approvePlan(
          command.runId,
          command.planRevision,
          command.timestamp,
        );
        return journal.snapshot(command.runId);
      case "attempt.reserve":
        return journal.reserveAttempt(command);
      case "attempt.dispatched":
        return journal.markDispatched(
          command.attemptId,
          command.dispatchId,
          command.schedulerEpoch,
          command.timestamp,
        );
      case "attempt.running":
        return journal.markRunning(
          command.attemptId,
          command.dispatchId,
          command.schedulerEpoch,
          command.timestamp,
        );
      case "attempt.complete":
        return journal.completeAttempt(command);
      case "attempt.fail":
        return journal.failAttempt(command);
      case "task.authorize":
        journal.authorizeTaskCompletion(command);
        return journal.snapshot(command.runId);
      case "gate.open":
        journal.openGate(command);
        return journal.snapshot(command.runId);
      case "gate.resolve":
        return { resolved: journal.resolveGate(command) };
      case "usage.settle":
        journal.settleUsage(command);
        return { settled: true };
      case "run.complete":
        return { completed: journal.completeRun(command) };
      case "run.fail":
        return journal.failRun(command);
      case "run.cancel":
        return journal.cancelRun(command);
      case "run.pause":
        return { paused: journal.pauseRun(command.runId, command.timestamp) };
      case "run.resume":
        return {
          resumed: journal.resumeRun(command.runId, command.timestamp),
        };
      default:
        throw new AgentHostIntegrityError(
          "Unknown orchestration Host command.",
        );
    }
  }
}

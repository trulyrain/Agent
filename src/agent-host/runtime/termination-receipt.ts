import { randomUUID } from "node:crypto";

export interface RuntimeTerminationReceipt {
  readonly sessionId: string;
  readonly generation: number;
  readonly schedulerLeaseName: string;
  readonly ownerId: string;
  readonly schedulerEpoch: number;
  readonly treeControllerIdentity: string;
}

/**
 * Process-local proof authority. A receipt is valid only while the exact Host
 * process that observed the tree-empty boundary remains alive. After a Host
 * crash no JavaScript object can recreate the capability, so takeover stays
 * fail-closed until the native Job Object recovery controller supplies a
 * durable proof.
 */
export class RuntimeTerminationReceiptAuthority {
  readonly #issued = new WeakSet<object>();
  readonly #controllerIdentities = new WeakMap<object, string>();

  issue(
    input: Omit<
      RuntimeTerminationReceipt,
      "treeControllerIdentity"
    >,
    treeController: object,
  ): RuntimeTerminationReceipt {
    let treeControllerIdentity =
      this.#controllerIdentities.get(treeController);
    if (!treeControllerIdentity) {
      treeControllerIdentity = `tree:${randomUUID()}`;
      this.#controllerIdentities.set(
        treeController,
        treeControllerIdentity,
      );
    }
    const receipt = Object.freeze({
      ...input,
      treeControllerIdentity,
    });
    this.#issued.add(receipt);
    return receipt;
  }

  verify(value: unknown): value is RuntimeTerminationReceipt {
    return (
      typeof value === "object" &&
      value !== null &&
      this.#issued.has(value)
    );
  }
}

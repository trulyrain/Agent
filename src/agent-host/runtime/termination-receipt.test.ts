import { describe, expect, it } from "vitest";

import { RuntimeTerminationReceiptAuthority } from "./termination-receipt";

describe("RuntimeTerminationReceiptAuthority", () => {
  it("accepts only the exact process-local capability object", () => {
    const authority = new RuntimeTerminationReceiptAuthority();
    const otherAuthority =
      new RuntimeTerminationReceiptAuthority();
    const controller = {};
    const receipt = authority.issue(
      {
        sessionId: "runtime-receipt-1",
        generation: 1,
        schedulerLeaseName: "scheduler",
        ownerId: "host-receipt-1",
        schedulerEpoch: 7,
      },
      controller,
    );

    expect(authority.verify(receipt)).toBe(true);
    expect(authority.verify({ ...receipt })).toBe(false);
    expect(otherAuthority.verify(receipt)).toBe(false);
    expect(
      authority.issue(
        {
          sessionId: "runtime-receipt-2",
          generation: 1,
          schedulerLeaseName: "scheduler",
          ownerId: "host-receipt-1",
          schedulerEpoch: 7,
        },
        controller,
      ).treeControllerIdentity,
    ).toBe(receipt.treeControllerIdentity);
  });
});

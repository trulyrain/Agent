import type { Metadata } from "next";

import { RemotePwaApp } from "./RemotePwaApp";

export const metadata: Metadata = {
  title: "Ari Remote",
  description: "Ari Agent 업무를 안전하게 확인하고 승인합니다.",
};

export default function RemotePage() {
  return <RemotePwaApp />;
}

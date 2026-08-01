import type { MetadataRoute } from "next";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "Ari Remote",
    short_name: "Ari",
    description: "Ari Agent 업무를 안전하게 확인하고 승인합니다.",
    start_url: "/remote",
    scope: "/remote",
    display: "standalone",
    background_color: "#f5f5f2",
    theme_color: "#202123",
    orientation: "portrait-primary",
    icons: [
      { src: "/ari-icon.svg", sizes: "any", type: "image/svg+xml", purpose: "maskable" },
    ],
  };
}

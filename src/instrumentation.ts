export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { ariRuntime } = await import("@/server/runtime");
  await ariRuntime.initialize();
}

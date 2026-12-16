// Run only against an isolated project. Each invocation sends one event.
export function eventFor(scenario) {
  if (!["failure", "critical", "noise"].includes(scenario)) throw new Error("Choose failure, critical or noise");
  const noise = scenario === "noise";
  try {
    if (noise) throw new Error("Optional preview cancelled by operator before submission");
    throw new Error("Checkout failed after payment approval: order was not saved");
  } catch (error) {
    return {
      environment: "production", release: "demo-a", service: "api",
      component: noise ? "preview" : "checkout", type: "error",
      severity: scenario === "critical" ? "critical" : "error",
      message: error.message, stack: error.stack,
    };
  }
}

if (import.meta.main) {
  const event = eventFor(process.argv[2]);
  const { VIGIA_DEMO_URL, VIGIA_DEMO_TOKEN } = process.env;
  const hub = new URL(VIGIA_DEMO_URL);
  if (hub.protocol !== "https:" || !VIGIA_DEMO_TOKEN?.startsWith("vgi_")) {
    throw new Error("Set an HTTPS demo hub and its dedicated ingest token");
  }
  const response = await fetch(new URL("/api/v1/events", hub), {
    method: "POST", redirect: "error",
    headers: { authorization: "Bearer " + VIGIA_DEMO_TOKEN, "content-type": "application/json" },
    body: JSON.stringify(event),
  });
  if (response.status !== 202) throw new Error("Ingest returned " + response.status);
  console.log(new Date().toISOString(), "Ingest accepted. Check list_events, delivery history and the inbox.");
}
